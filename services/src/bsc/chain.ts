// Everything the services read from and send to chain 97. The interface is what the tests fake.
import {
  type Account, type Address, BaseError, ContractFunctionRevertedError, createPublicClient, encodeFunctionData, type Hex, http,
  isAddressEqual, keccak256, type LocalAccount, parseEventLogs, parseTransaction, type PublicClient, recoverTransactionAddress, TransactionReceiptNotFoundError,
  type TransactionSerializedLegacy,
} from 'viem';
import { bscTestnet } from 'viem/chains';
import { TAKER_LIMITS } from '../core/constants.ts';
import { errorText } from '../core/util.ts';
import { deskAbi, tokenAbi } from './abi.ts';

export const STATUS = ['None', 'Reserved', 'Settled', 'Expired'] as const;
export type OnchainStatus = (typeof STATUS)[number];
export interface OnchainOrder {
  status: OnchainStatus;
  recipient: Address;
  checker: Address;
  expiry: number;
  drip: bigint;
  quoteHash: Hex;
  locked: Hex;
  paid: Hex;
}
export interface DeskInfo {
  token: Address;
  owner: Address;
  reserver: Address;
  settler: Address;
  quoteSigner: Address;
  maxOrder: bigint;
  maxOpenOrders: number;
  openOrders: number;
  gasDrip: bigint;
  maxSettlesPerHour: number;
  paused: boolean;
}
export interface Receipt {
  ok: boolean;
  block: bigint;
  /** At or below the finalized block, with at least 20 blocks on top (DESIGN section 5). */
  final: boolean;
  gasUsed: bigint;
  /** A settlement whose gas for the recipient could not be sent. The dollars moved all the same. */
  dripFailed: boolean;
}
/** What the chain said at one final block. Read from two blocks, these three can contradict each other. */
export interface FinalView {
  order: OnchainOrder;
  /** How many transactions of the account were mined. */
  nonce: number;
  time: number;
}
export type Call =
  | { fn: 'reserve'; args: [Hex, Address, Address, number, bigint, Hex, Hex, Hex] }
  | { fn: 'settle'; args: [Hex, Hex] }
  | { fn: 'expire'; args: [Hex] };

export interface DeskChain {
  readonly desk: Address;
  info(): Promise<DeskInfo>;
  /** `final`: as of the newest final block instead of the newest block; or as of the block named. */
  order(id: Hex, final?: boolean | bigint): Promise<OnchainOrder>;
  finalView(id: Hex, account: Address): Promise<FinalView>;
  /** `final`: as of the newest final block. */
  paymentUsed(nullifier: Hex, final?: boolean): Promise<boolean>;
  /** Whether the token refuses transfers from or to this address. An unreadable answer counts as blocked. */
  isBlocked(account: Address): Promise<boolean>;
  latestTimestamp(): Promise<number>;
  finalTimestamp(): Promise<number>;
  /** null when the call would succeed, else the contract error's name or selector. Throws when the chain cannot be asked. */
  dryRun(from: Address, call: Call): Promise<string | null>;
  minedNonce(address: Address): Promise<number>;
  /** What to pay per gas now, in wei. */
  gasPrice(): Promise<bigint>;
  sign(account: LocalAccount, call: Call, nonce: number): Promise<{ raw: Hex; hash: Hex }>;
  /** Throws with the node's own words when it does not accept the bytes. */
  broadcast(raw: Hex): Promise<void>;
  receipt(hash: Hex): Promise<Receipt | null>;
}

export const MIN_GAS_PRICE = 100_000_000n; // 0.1 gwei, the floor on chain 97
/** The most a transaction pays, the first version and every replacement. A `reserve` of 1.1 million gas then costs 0.0011 tBNB. */
export const MAX_GAS_PRICE = 1_000_000_000n;
/** One question takes at most about 45 s, retries included: half of what a pass of a hosted process may take (H6). */
export const makePublicClient = (rpcUrl: string): PublicClient =>
  createPublicClient({ chain: bscTestnet, transport: http(rpcUrl, { timeout: 10_000, retryCount: 3, retryDelay: 400 }) }) as PublicClient;

/** The error a contract reverted with, or null when `e` is something else, such as an RPC that is down. */
export function revertName(e: unknown): string | null {
  if (e instanceof BaseError) {
    const r = e.walk((x) => x instanceof ContractFunctionRevertedError);
    if (r instanceof ContractFunctionRevertedError) return r.data?.errorName ?? r.signature ?? r.reason ?? 'reverted';
  }
  return null;
}

export async function finalBlock(client: PublicClient): Promise<bigint> {
  const [finalized, latest] = await Promise.all([client.getBlock({ blockTag: 'finalized' }), client.getBlockNumber({ cacheTime: 0 })]);
  const deep = latest - TAKER_LIMITS.blocksOnTop;
  return finalized.number < deep ? finalized.number : deep;
}

export async function gasPrice(client: PublicClient): Promise<bigint> {
  const p = await client.getGasPrice();
  return p > MIN_GAS_PRICE ? p : MIN_GAS_PRICE;
}

/** The same transaction, nonce and gas limit included, at another gas price. Nothing about its effect can differ. */
export async function reprice(account: LocalAccount, raw: Hex, gasPrice: bigint): Promise<{ raw: Hex; hash: Hex }> {
  const { to, data, nonce, gas, chainId, type } = parseTransaction(raw);
  if (type !== 'legacy' || !to || !data || gas === undefined || chainId !== bscTestnet.id) throw new Error('not a transaction of this desk');
  // The bytes come from a database that another process writes too. A key signs again only what it has signed before.
  if (!isAddressEqual(await recoverTransactionAddress({ serializedTransaction: raw as TransactionSerializedLegacy }), account.address)) throw new Error('not signed by this account before');
  const again = await account.signTransaction({ type, chainId, to, data, nonce: nonce ?? 0, gas, gasPrice });
  return { raw: again, hash: keccak256(again) };
}

export function deskChain(client: PublicClient, desk: Address): DeskChain {
  const base = { address: desk, abi: deskAbi } as const;
  const read = (functionName: 'token' | 'owner' | 'reserver' | 'settler' | 'quoteSigner' | 'maxOrder' | 'maxOpenOrders' | 'openOrders' | 'gasDrip' | 'maxSettlesPerHour' | 'paused') =>
    client.readContract({ ...base, functionName });
  return {
    desk,
    async info() {
      const [token, owner, reserver, settler, quoteSigner, maxOrder, maxOpenOrders, openOrders, gasDrip, maxSettlesPerHour, paused] = await Promise.all([
        read('token'), read('owner'), read('reserver'), read('settler'), read('quoteSigner'), read('maxOrder'),
        read('maxOpenOrders'), read('openOrders'), read('gasDrip'), read('maxSettlesPerHour'), read('paused'),
      ]);
      return { token, owner, reserver, settler, quoteSigner, maxOrder, maxOpenOrders, openOrders, gasDrip, maxSettlesPerHour, paused } as DeskInfo;
    },
    async order(id, final = false) {
      const at = final === false ? {} : { blockNumber: final === true ? await finalBlock(client) : final };
      const o = await client.readContract({ ...base, functionName: 'getOrder', args: [id], ...at });
      return { ...o, status: STATUS[o.status]! };
    },
    async finalView(id, address) {
      const blockNumber = await finalBlock(client);
      const [o, nonce, block] = await Promise.all([
        client.readContract({ ...base, functionName: 'getOrder', args: [id], blockNumber }),
        client.getTransactionCount({ address, blockNumber }), client.getBlock({ blockNumber }),
      ]);
      return { order: { ...o, status: STATUS[o.status]! }, nonce, time: Number(block.timestamp) };
    },
    paymentUsed: async (nullifier, final = false) =>
      client.readContract({ ...base, functionName: 'paymentUsed', args: [nullifier], ...(final && { blockNumber: await finalBlock(client) }) }),
    isBlocked: async (account) => {
      try {
        const address = await read('token');
        return await client.readContract({ address: address as Address, abi: tokenAbi, functionName: 'isBlocked', args: [account] });
      } catch {
        return true;
      }
    },
    latestTimestamp: async () => Number((await client.getBlock({ blockTag: 'latest' })).timestamp),
    finalTimestamp: async () => Number((await client.getBlock({ blockNumber: await finalBlock(client) })).timestamp),
    async dryRun(from, call) {
      try {
        await client.simulateContract({ ...base, functionName: call.fn, args: call.args, account: from } as never);
        return null;
      } catch (e) {
        const name = revertName(e);
        if (name === null) throw e;
        return name;
      }
    },
    minedNonce: (address) => client.getTransactionCount({ address, blockTag: 'latest' }),
    gasPrice: () => gasPrice(client),
    async sign(account, call, nonce) {
      const data = encodeFunctionData({ abi: deskAbi, functionName: call.fn, args: call.args } as never);
      const asked = await gasPrice(client);
      const price = asked < MAX_GAS_PRICE ? asked : MAX_GAS_PRICE; // one wrong answer of a node must not spend everything
      const estimate = await client.estimateGas({ account: account as Account, to: desk, data, type: 'legacy', gasPrice: price });
      // The estimate is the least gas that does not revert. A drip that runs out of gas does not revert, so leave room.
      const gas = (estimate * 13n) / 10n + 50_000n;
      const raw = await account.signTransaction({ type: 'legacy', chainId: bscTestnet.id, to: desk, data, nonce, gas, gasPrice: price });
      return { raw, hash: keccak256(raw) };
    },
    async broadcast(raw) {
      try {
        await client.sendRawTransaction({ serializedTransaction: raw });
      } catch (e) {
        // viem's short message is only "RPC Request failed"; the node's answer is in `details`.
        throw new Error((e instanceof BaseError && e.details) || errorText(e), { cause: e });
      }
    },
    async receipt(hash) {
      try {
        const r = await client.getTransactionReceipt({ hash });
        const dripFailed = parseEventLogs({ abi: deskAbi, eventName: 'DripFailed', logs: r.logs }).some((l) => isAddressEqual(l.address, desk));
        return { ok: r.status === 'success', block: r.blockNumber, gasUsed: r.gasUsed, dripFailed, final: r.blockNumber <= (await finalBlock(client)) };
      } catch (e) {
        if (e instanceof TransactionReceiptNotFoundError) return null;
        throw e;
      }
    },
  };
}
