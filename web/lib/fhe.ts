// User decryption and encryption in the browser through Zama's SDK. Everything heavy is loaded with import(), after the first paint;
// nothing here may be imported by a page statically except these small functions.
import type { Address, Hex, LocalAccount, PublicClient, Transport } from 'viem';
import { PERMIT_DAYS, TOKEN } from './config';
import { RPC_URLS } from './endpoints';
import { SIM } from './sim';
import { tokenAbi } from '@cipherramp/protocol/abi';
import { HOST } from '@cipherramp/protocol/constants';

export interface Reader {
  /** Throws when the network does not answer or this key has no right to the value. Never returns a guess. */
  decrypt(handle: Hex, contract: Address): Promise<bigint>;
}
export type OpenReader = (key: Hex) => Promise<Reader>;

const load = () =>
  Promise.all([
    import('@zama-fhe/sdk'), import('@zama-fhe/sdk/chains'), import('@zama-fhe/sdk/web'), import('@zama-fhe/sdk/viem'),
    import('viem'), import('viem/accounts'), import('viem/chains'),
  ]);
/** Downloads the code ahead of the first use. A failure shows up at that use. */
export const preload = (): void => void load().catch(() => {});

interface Wallet {
  sdk: InstanceType<Awaited<ReturnType<typeof load>>[0]['ZamaSDK']>;
  client: PublicClient;
  account: LocalAccount;
}
/** Zama's SDK takes one address of one server, so it gets the first that answers now. None does: the first, and its failure is told as such. */
export async function answering(urls: readonly [string, ...string[]], within = 4_000): Promise<string> {
  if (urls.length === 1) return urls[0];
  for (const u of urls) {
    try {
      const r = await fetch(u, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }), signal: AbortSignal.timeout(within),
      });
      if (r.ok && ((await r.json()) as { result?: unknown }).result === '0x61') return u;
    } catch {
      // the next one
    }
  }
  return urls[0];
}
const open = new Map<Hex, Promise<Wallet>>();
export function wallet(key: Hex): Promise<Wallet> {
  let w = open.get(key);
  if (!w) {
    w = build(key);
    w.catch(() => open.delete(key));
    open.set(key, w);
  }
  return w;
}
async function build(key: Hex): Promise<Wallet> {
  const code = await load();
  const account = code[5].privateKeyToAccount(key);
  return { ...(await assemble(code, account)), account };
}
/** `elsewhere`: the key is not here, and its signatures come through this transport. */
async function assemble(code: Awaited<ReturnType<typeof load>>, account: LocalAccount | Address, elsewhere?: Transport): Promise<Pick<Wallet, 'sdk' | 'client'>> {
  const [{ cleartext, MemoryStorage, ZamaSDK }, { bscTestnet: zamaChain }, { web }, { createConfig }, viem, , { bscTestnet }] = code;
  const network = await answering(RPC_URLS);
  const transport = viem.fallback([network, ...RPC_URLS.filter((u) => u !== network)].map((u) => viem.http(u, { timeout: 30_000 })));
  const chain = { ...zamaChain, network, ...(SIM ? { executorAddress: HOST.executor.address } : {}) };
  const client = viem.createPublicClient({ chain: bscTestnet, transport }) as PublicClient;
  const sdk = new ZamaSDK(
    createConfig({
      chains: [chain], publicClient: client, walletClient: viem.createWalletClient({ account, chain: bscTestnet, transport: elsewhere ?? transport }),
      storage: new MemoryStorage(), // permits and transport keys stay in memory
      ...(elsewhere ? { permitTTL: PERMIT_DAYS, transportKeyPairTTL: PERMIT_DAYS * 86_400 } : {}),
      // On the local fork there is no Zama network: the SDK then reads the fork's own store, after the same access checks.
      relayers: { [chain.id]: SIM ? cleartext() : web() },
    } as Parameters<typeof createConfig>[0]),
  );
  return { sdk, client };
}
export const openReader: OpenReader = async (key) => {
  const { sdk } = await wallet(key);
  return {
    async decrypt(encryptedValue, contractAddress) {
      const values = (await sdk.decryption.decryptValues([{ encryptedValue, contractAddress }]).catch((e: unknown) => {
        if (!isRefusal(e)) open.delete(key); // the next try opens anew, with a server that answers then
        throw e;
      })) as Record<string, unknown>;
      const v = values[encryptedValue];
      if (typeof v !== 'bigint') throw new Error('the decryption returned no value');
      return v;
    },
  };
};

export interface Sender {
  /** Encrypts the amount and signs the transfer. Sends nothing. */
  prepare(to: Address, amount: bigint): Promise<{ raw: Hex; tx: Hex }>;
  broadcast(raw: Hex): Promise<void>;
  /** Has this address sent a transaction that is final? There can be only one, from nonce 0. */
  spent(): Promise<boolean>;
}
export type OpenSender = (key: Hex) => Promise<Sender>;

type Encrypt = (amount: bigint, contract: Address, from: Address) => Promise<{ handle: Hex; proof: Hex }>;
/** The call of a confidential transfer: the amount is encrypted for the token and bound to the sender's address. */
export async function transferCall(encrypt: Encrypt, from: Address, to: Address, amount: bigint): Promise<Hex> {
  const { encodeFunctionData } = await import('viem');
  const { handle, proof } = await encrypt(amount, TOKEN, from);
  return encodeFunctionData({ abi: tokenAbi, functionName: 'confidentialTransfer', args: [to, handle, proof] });
}
export const encryptWith = (sdk: Wallet['sdk']): Encrypt => async (value, contractAddress, userAddress) => {
  const r = await sdk.encrypt({ values: [{ value, type: 'euint64' }], contractAddress, userAddress });
  return { handle: r.encryptedValues[0] as Hex, proof: r.inputProof as Hex };
};
/** Another tab with a copy of this run was faster. */
export const ALREADY_SPENT = 'this address has already sent a transaction';
export const TOO_LITTLE_GAS = 'the gas that arrived does not cover this payment at the current gas price';
/** A fifth above the asked price where the balance covers it, so that a small rise does not hold the transaction up. */
export function priceFor(gas: bigint, asked: bigint, balance: bigint): bigint {
  const more = (asked * 12n) / 10n;
  if (gas * more <= balance) return more;
  if (gas * asked <= balance) return asked;
  throw new Error(TOO_LITTLE_GAS);
}
/** Spends from an address that has never sent anything: its nonce is 0, so a second transfer beside the first is
 *  impossible, whatever goes wrong on the way. Also used by scripts/record-run.ts, with Node's encryption. */
export async function senderOf(client: PublicClient, account: LocalAccount, encrypt: Encrypt): Promise<Sender> {
  const { keccak256 } = await import('viem');
  return {
    async prepare(to, amount) {
      const from = account.address;
      const nonce = await client.getTransactionCount({ address: from, blockTag: 'pending' });
      if (nonce !== 0) throw new Error(ALREADY_SPENT);
      const data = await transferCall(encrypt, from, to, amount);
      const [estimate, asked, balance] = await Promise.all([client.estimateGas({ account: from, to: TOKEN, data }), client.getGasPrice(), client.getBalance({ address: from })]);
      const gas = (estimate * 13n) / 10n;
      const raw = await account.signTransaction({ type: 'legacy', chainId: 97, nonce, to: TOKEN, data, gas, gasPrice: priceFor(gas, asked, balance), value: 0n });
      return { raw, tx: keccak256(raw) };
    },
    async broadcast(serializedTransaction) {
      await client.sendRawTransaction({ serializedTransaction });
    },
    spent: async () => (await client.getTransactionCount({ address: account.address, blockTag: 'finalized' })) > 0,
  };
}
export const openSender: OpenSender = async (key) => {
  const { sdk, client, account } = await wallet(key);
  return senderOf(client, account, encryptWith(sdk));
};

/** Reading and encrypting for an address whose key is in the visitor's own wallet (/balance). */
export interface Holder {
  /** Asks the wallet for the one signature that lets this tab read, unless it has it already. */
  permit(): Promise<void>;
  /** In the order asked. Throws like `Reader.decrypt`: never a guess. */
  decrypt(handles: readonly Hex[]): Promise<bigint[]>;
  encrypt: Encrypt;
}
export type AskWallet = (a: { method: string; params?: unknown }) => Promise<unknown>;
export type OpenHolder = (account: Address, wallet: AskWallet) => Promise<Holder>;
export const openHolder: OpenHolder = async (account, wallet) => {
  const code = await load();
  const { sdk } = await assemble(code, account, code[4].custom({ request: wallet }, { retryCount: 0 })); // a wallet is never asked again by itself
  return {
    permit: () => sdk.permits.grantPermit([TOKEN]),
    async decrypt(handles) {
      const values = (await sdk.decryption.decryptValues(handles.map((encryptedValue) => ({ encryptedValue, contractAddress: TOKEN })))) as Record<string, unknown>;
      return handles.map((h) => {
        const v = values[h];
        if (typeof v !== 'bigint') throw new Error('the decryption returned no value');
        return v;
      });
    },
    encrypt: encryptWith(sdk),
  };
};

/** The key has no right to the value, as against a server that is down. */
export function isRefusal(e: unknown): boolean {
  for (let x = e as { name?: string; cause?: unknown } | undefined; x; x = x.cause as typeof x) if (x.name === 'NotEntitledError') return true;
  return false;
}
export type StrangerResult = { kind: 'refused'; ms: number } | { kind: 'read' } | { kind: 'unavailable' };
/** A key made for this one question asks for a value it has no right to. */
export async function askAsStranger(openWith: OpenReader, handle: Hex, contract: Address): Promise<StrangerResult> {
  const { generatePrivateKey } = await import('viem/accounts');
  const reader = await openWith(generatePrivateKey()).catch(() => null);
  if (!reader) return { kind: 'unavailable' };
  const t = performance.now();
  try {
    await reader.decrypt(handle, contract);
    return { kind: 'read' };
  } catch (e) {
    return isRefusal(e) ? { kind: 'refused', ms: performance.now() - t } : { kind: 'unavailable' };
  }
}
