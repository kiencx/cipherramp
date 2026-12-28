// The visitor's own browser wallet, for /balance: how it is found, and the few questions this site ever puts to it.
// docs/DESIGN-G2.md 4.3. Nothing here is asked before a click.
import { type Address, decodeFunctionData, getAddress, type Hex, isAddress, isAddressEqual } from 'viem';
import { bscTestnet } from 'viem/chains';
import { tokenAbi } from '@cipherramp/protocol/abi';
import { PERMIT_DAYS, TOKEN } from './config';
import { RPC_URLS } from './endpoints';

export const CHAIN = 97;
const CHAIN_HEX = '0x61';

type Listener = (value: unknown) => void;
/** EIP-1193, as far as it is used. */
export interface Provider {
  request(a: { method: string; params?: unknown }): Promise<unknown>;
  on?(event: string, listener: Listener): unknown;
  removeListener?(event: string, listener: Listener): unknown;
}
export interface FoundWallet {
  id: string;
  /** What the wallet calls itself. */
  name: string;
  provider: Provider;
}

/** A wallet of the tests (e2e/wallet.ts). */
export const isStandIn = (w: FoundWallet): boolean => (w.provider as { isStandIn?: unknown }).isStandIn === true;

const isProvider = (p: unknown): p is Provider => typeof (p as Provider | null)?.request === 'function';
const nameOf = (n: unknown): string => (typeof n === 'string' ? n.replace(/[^\p{L}\p{N} ._()-]/gu, '').trim().slice(0, 32) : '') || 'Browser wallet';

/** Tells of every wallet that announces itself (EIP-6963), and of `window.ethereum` when none does. Asks none of them anything.
 *  `tell([])` means: looked, and there is none. Gives back how to stop. */
export function findWallets(tell: (found: readonly FoundWallet[]) => void, win: Window = window, patience = 400): () => void {
  const announced = new Map<string, FoundWallet>();
  const hear = (e: Event) => {
    const d = (e as CustomEvent<{ info?: { uuid?: unknown; name?: unknown }; provider?: unknown } | null>).detail;
    if (typeof d?.info?.uuid !== 'string' || !isProvider(d.provider) || announced.has(d.info.uuid)) return;
    announced.set(d.info.uuid, { id: d.info.uuid, name: nameOf(d.info.name), provider: d.provider });
    tell([...announced.values()]);
  };
  const old = () => {
    if (announced.size) return;
    const p = (win as { ethereum?: unknown }).ethereum;
    tell(isProvider(p) ? [{ id: 'window.ethereum', name: 'Browser wallet', provider: p }] : []);
  };
  win.addEventListener('eip6963:announceProvider', hear);
  win.addEventListener('ethereum#initialized', old); // a wallet of the old kind that comes late
  win.dispatchEvent(new Event('eip6963:requestProvider'));
  const timer = setTimeout(old, patience);
  return () => {
    clearTimeout(timer);
    win.removeEventListener('eip6963:announceProvider', hear);
    win.removeEventListener('ethereum#initialized', old);
  };
}

/** A question that this site must not put to a wallet. It means a mistake in this site or in a library it uses. */
export class NotAllowedError extends Error {
  override name = 'NotAllowedError';
}

/** Is this the one message the page has signed: the right to read, for the token alone, for the shortest time? */
function isPermit(params: readonly unknown[], account: Address): boolean {
  const [who, json] = params;
  if (typeof who !== 'string' || !isAddress(who) || !isAddressEqual(who, account) || typeof json !== 'string') return false;
  const t = JSON.parse(json) as { primaryType?: unknown; domain?: { name?: unknown; chainId?: unknown }; message?: Record<string, unknown> };
  const contracts = t.message?.contractAddresses;
  return (
    t.primaryType === 'UserDecryptRequestVerification' && t.domain?.name === 'Decryption' && Number(t.domain.chainId) === CHAIN && Array.isArray(contracts) && contracts.length === 1 &&
    isAddress(contracts[0] as string) && isAddressEqual(contracts[0] as Address, TOKEN) && Number(t.message!.durationDays) === PERMIT_DAYS
  );
}
/** Is this the one transaction the page has sent: a confidential transfer, to the token, on chain 97, without tBNB? */
function isTransfer(params: readonly unknown[], account: Address): boolean {
  const t = params[0] as Record<string, unknown> | undefined;
  if (params.length !== 1 || !t || typeof t.from !== 'string' || !isAddress(t.from) || !isAddressEqual(t.from, account)) return false;
  if (typeof t.to !== 'string' || !isAddress(t.to) || !isAddressEqual(t.to, TOKEN) || t.value !== '0x0' || t.chainId !== CHAIN_HEX) return false;
  try {
    return decodeFunctionData({ abi: tokenAbi, data: t.data as Hex }).functionName === 'confidentialTransfer';
  } catch {
    return false;
  }
}

/** Every method this site uses. Whatever is not here cannot reach a wallet. */
export const METHODS = ['eth_requestAccounts', 'eth_accounts', 'eth_chainId', 'wallet_switchEthereumChain', 'wallet_addEthereumChain', 'eth_signTypedData_v4', 'eth_sendTransaction'] as const;
export type Method = (typeof METHODS)[number];

/** The one way from this site to a wallet. `account`: whose signature or transaction it is. */
export async function ask(provider: Provider, method: Method, params: readonly unknown[] = [], account?: Address): Promise<unknown> {
  if (!METHODS.includes(method)) throw new NotAllowedError(`${String(method)} is not used by this site`);
  if (method === 'eth_signTypedData_v4' && !(account && isPermit(params, account))) throw new NotAllowedError('this message is not the right to read this token for one day');
  if (method === 'eth_sendTransaction' && !(account && isTransfer(params, account))) throw new NotAllowedError('this transaction is not a confidential transfer of this token');
  return provider.request(params.length ? { method, params } : { method });
}

export const switchChain = (p: Provider) => ask(p, 'wallet_switchEthereumChain', [{ chainId: CHAIN_HEX }]);
export const addChain = (p: Provider) =>
  ask(p, 'wallet_addEthereumChain', [{
    chainId: CHAIN_HEX, chainName: 'BNB Smart Chain Testnet', nativeCurrency: bscTestnet.nativeCurrency, rpcUrls: [...RPC_URLS], blockExplorerUrls: ['https://testnet.bscscan.com'],
  }]);
const hex = (n: bigint): Hex => `0x${n.toString(16)}`;
export const sendTransfer = (p: Provider, from: Address, data: Hex, gas: bigint, gasPrice: bigint) =>
  ask(p, 'eth_sendTransaction', [{ from, to: TOKEN, data, value: '0x0', gas: hex(gas), gasPrice: hex(gasPrice), chainId: CHAIN_HEX }], from);

export const chainOf = (v: unknown): number | null => {
  const n = typeof v === 'string' || typeof v === 'number' ? Number(v) : NaN;
  return Number.isSafeInteger(n) && n > 0 ? n : null;
};
/** The account the wallet has selected: the first it names. */
export const accountOf = (v: unknown): Address | null => (Array.isArray(v) && typeof v[0] === 'string' && isAddress(v[0], { strict: false }) ? getAddress(v[0]) : null);

/** An error with everything it wraps: libraries and wallets put the wallet's own answer at different depths. */
function* layers(e: unknown): Generator<{ code?: unknown; name?: unknown; message?: unknown }> {
  const seen = new Set<unknown>();
  const todo = [e];
  while (todo.length) {
    const x = todo.shift() as { cause?: unknown; data?: { originalError?: unknown; cause?: unknown } } | null | undefined;
    if (typeof x !== 'object' || x === null || seen.has(x)) continue;
    seen.add(x);
    yield x as { code?: unknown };
    todo.push(x.cause, x.data?.originalError, x.data?.cause);
  }
}
const hasCode = (e: unknown, ...codes: number[]) => [...layers(e)].some((x) => codes.includes(x.code as number));
/** The visitor said no: EIP-1193's code for it, or the words of wallets that give another code. */
export const isDeclined = (e: unknown): boolean => hasCode(e, 4001) || [...layers(e)].some((x) => typeof x.message === 'string' && /\buser (rejected|denied|cancell?ed)\b/i.test(x.message));
export const isUnknownChain = (e: unknown): boolean => hasCode(e, 4902) || [...layers(e)].some((x) => typeof x.message === 'string' && /unrecognized chain/i.test(x.message));
/** The wallet still shows an earlier question of this site. */
export const isBusy = (e: unknown): boolean => hasCode(e, -32002);
/** Answers that come before a wallet makes a transaction: no permission, method not known, bad parameters, an earlier question
 *  still open. Only the wallet's own code counts, not one of a server that it passes on. After any other error the transfer may
 *  have been sent. */
export const isBeforeSending = (e: unknown): boolean => [4100, 4200, -32601, -32602, -32002].includes((e as { code?: unknown } | null)?.code as number);
