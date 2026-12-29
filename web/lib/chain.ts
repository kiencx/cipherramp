// Chain 97, read by the browser itself through public RPCs. Never through this site's API.
import { type Address, BaseError, BlockNotFoundError, createPublicClient, decodeEventLog, ExecutionRevertedError, fallback, type Hex, http, isAddressEqual, parseEventLogs, type PublicClient, TransactionReceiptNotFoundError } from 'viem';
import { bscTestnet } from 'viem/chains';
import { DESK, TOKEN } from './config';
import { RPC_URLS } from './endpoints';
import { deskAbi, tokenAbi } from '@cipherramp/protocol/abi';
import { TAKER_LIMITS } from '@cipherramp/protocol/constants';

export const STATUS = ['None', 'Reserved', 'Settled', 'Expired'] as const;
export interface OnchainOrder {
  status: (typeof STATUS)[number];
  recipient: Address;
  checker: Address;
  expiry: number;
  drip: bigint;
  quoteHash: Hex;
  locked: Hex;
  paid: Hex;
  /** With `final`: the block at which it was read. A server that lags gives an older one. */
  asOf?: bigint;
}
export interface Receipt {
  ok: boolean;
  block: bigint;
  /** Finalized, with at least 20 blocks on top (docs/DESIGN.md section 5). */
  final: boolean;
  reserved: { orderId: Hex; quoteHash: Hex } | null;
  settled: { orderId: Hex; nullifier: Hex } | null;
  dripFailed: boolean;
  /** What the sender paid for it, in wei. */
  cost: bigint;
  /** The token's own events in it. The amount is a ciphertext. */
  transfers: { from: Address; to: Address; amount: Hex }[];
}
export interface DeskReader {
  info(): Promise<{ token: Address; quoteSigner: Address; maxOrder: bigint; gasDrip: bigint }>;
  /** `final`: as of the newest final block. */
  order(id: Hex, final?: boolean): Promise<OnchainOrder>;
  /** Null only when every public server says that it does not know the transaction: one of them says so of receipts that exist. Throws when one that might have it did not answer. */
  receipt(tx: Hex): Promise<Receipt | null>;
  /** Is the transaction in this block? A no is certain, because a block names all its transactions. Throws when no server has the block. */
  includes(block: bigint, tx: Hex): Promise<boolean>;
  /** The chain's own clock, in seconds: neither the desk's nor the visitor's. */
  now(): Promise<number>;
  /** When that block was made, in milliseconds. */
  minedAt(block: bigint): Promise<number>;
  balanceHandle(account: Address): Promise<Hex>;
  gas(account: Address): Promise<bigint>;
}

export const publicClient = (): PublicClient =>
  createPublicClient({
    chain: bscTestnet,
    transport: fallback(RPC_URLS.map((u) => http(u, { timeout: 15_000, retryCount: 1 })), { retryCount: 1 }),
  }) as PublicClient;

/** Asks one server after the other until one has it. Null: all answered, and none has it. */
async function anyOf<T>(servers: readonly PublicClient[], ask: (c: PublicClient) => Promise<T>, none: (e: unknown) => boolean): Promise<T | null> {
  let silent: unknown;
  for (const c of servers) {
    try {
      return await ask(c);
    } catch (e) {
      if (!none(e)) silent = e;
    }
  }
  if (silent) throw silent;
  return null;
}

export function deskReader(only?: PublicClient): DeskReader {
  const client = only ?? publicClient();
  const servers = only ? [only] : RPC_URLS.map((u) => createPublicClient({ chain: bscTestnet, transport: http(u, { timeout: 15_000, retryCount: 1 }) }) as PublicClient);
  const base = { address: DESK, abi: deskAbi } as const;
  const finalBlock = async () => {
    const [finalized, latest] = await Promise.all([client.getBlock({ blockTag: 'finalized' }), client.getBlockNumber({ cacheTime: 0 })]);
    const deep = latest - TAKER_LIMITS.blocksOnTop;
    return finalized.number < deep ? finalized.number : deep;
  };
  return {
    async info() {
      const [token, quoteSigner, maxOrder, gasDrip] = await Promise.all([
        client.readContract({ ...base, functionName: 'token' }),
        client.readContract({ ...base, functionName: 'quoteSigner' }),
        client.readContract({ ...base, functionName: 'maxOrder' }),
        client.readContract({ ...base, functionName: 'gasDrip' }),
      ]);
      return { token, quoteSigner, maxOrder, gasDrip };
    },
    async order(id, final = false) {
      const asOf = final ? await finalBlock() : undefined;
      const at = asOf === undefined ? {} : { blockNumber: asOf };
      const o = await client.readContract({ ...base, functionName: 'getOrder', args: [id], ...at });
      return { ...o, status: STATUS[o.status]!, ...(asOf === undefined ? {} : { asOf }) };
    },
    async receipt(hash) {
      const [r, final] = await Promise.all([anyOf(servers, (c) => c.getTransactionReceipt({ hash }), (e) => e instanceof TransactionReceiptNotFoundError), finalBlock()]);
      if (!r) return null;
      const out: Receipt = { ok: r.status === 'success', block: r.blockNumber, final: r.blockNumber <= final, reserved: null, settled: null, dripFailed: false, cost: r.gasUsed * r.effectiveGasPrice, transfers: [] };
      out.transfers = parseEventLogs({ abi: tokenAbi, eventName: 'ConfidentialTransfer', logs: r.logs.filter((l) => isAddressEqual(l.address, TOKEN)) }).map((e) => e.args);
      for (const l of r.logs) {
        if (!isAddressEqual(l.address, DESK)) continue;
        const e = decodeEventLog({ abi: deskAbi, data: l.data, topics: l.topics });
        if (e.eventName === 'Reserved') out.reserved = { orderId: e.args.orderId, quoteHash: e.args.quoteHash };
        if (e.eventName === 'Settled') out.settled = { orderId: e.args.orderId, nullifier: e.args.nullifier };
        if (e.eventName === 'DripFailed') out.dripFailed = true;
      }
      return out;
    },
    async includes(blockNumber, tx) {
      const b = await anyOf(servers, (c) => c.getBlock({ blockNumber }), (e) => e instanceof BlockNotFoundError);
      if (!b) throw new Error('no public server of BNB Chain has that block');
      return b.transactions.some((t) => t.toLowerCase() === tx.toLowerCase());
    },
    async minedAt(blockNumber) {
      const b = await anyOf(servers, (c) => c.getBlock({ blockNumber }), (e) => e instanceof BlockNotFoundError);
      if (!b) throw new Error('no public server of BNB Chain has that block');
      return Number(b.timestamp) * 1000;
    },
    now: async () => Number((await client.getBlock({ blockTag: 'latest' })).timestamp),
    balanceHandle: (account) => client.readContract({ address: TOKEN, abi: tokenAbi, functionName: 'confidentialBalanceOf', args: [account] }),
    gas: (address) => client.getBalance({ address }),
  };
}

/** What /balance reads besides `DeskReader.receipt`, for an address whose key is in the visitor's own wallet. */
export interface HolderChain {
  /** The balance as a ciphertext, and the tBNB. `since`: as of a block that is not older than this one. Throws when no server can say. */
  holding(account: Address, since?: bigint): Promise<{ handle: Hex; wei: bigint }>;
  /** What a call of the token would cost its sender, and what they have. 'refused': the token would revert it. */
  cost(from: Address, data: Hex): Promise<{ gas: bigint; price: bigint; wei: bigint } | 'refused'>;
}
export function holderChain(client: PublicClient = publicClient()): HolderChain {
  return {
    async holding(account, since) {
      let at = {};
      if (since !== undefined) {
        // A few blocks below the newest, so that the server that answers next has it too.
        const settled = (await client.getBlockNumber({ cacheTime: 0 })) - 5n;
        if (settled < since) throw new Error('that server is behind');
        at = { blockNumber: settled };
      }
      const [handle, wei] = await Promise.all([
        client.readContract({ address: TOKEN, abi: tokenAbi, functionName: 'confidentialBalanceOf', args: [account], ...at }), client.getBalance({ address: account, ...at }),
      ]);
      return { handle, wei };
    },
    async cost(from, data) {
      const reverted = (e: unknown) => {
        if (e instanceof BaseError && e.walk((x) => x instanceof ExecutionRevertedError)) return null;
        throw e;
      };
      const [gas, price, wei] = await Promise.all([client.estimateGas({ account: from, to: TOKEN, data }).catch(reverted), client.getGasPrice(), client.getBalance({ address: from })]);
      return gas === null ? 'refused' : { gas, price, wei };
    },
  };
}
