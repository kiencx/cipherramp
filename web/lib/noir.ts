// Paying an order of /pay with Noir Wallet, through the wallet's official adapter. docs/DESIGN-G2.md 4.2.
// One rule leads here: once the wallet has been handed a payment, only an answer that says nothing was sent may lead to
// a second one. Everything else is `unknown`, and the visitor is told to look into the wallet first.
import type { ZcashConnection, ZcashSendTransactionRequest } from '@rhea-finance/zcash-wallet-adapter/core';
import { errorText, zec } from './format';
import type { Request } from './zip321';

/** What the browser remembers of an order handed to the wallet. `asked`: no answer that settles it (yet).
 *  `back`: the visitor says nothing was sent; the wallet may still show that request. */
export interface Handed {
  state: 'asked' | 'sent' | 'back';
  /** Which click it was: the answer to one never undoes what another one did. */
  attempt: string;
  txid: string | null;
}
/** What is used of the adapter. */
export interface Noir {
  detect(): Promise<boolean>;
  connect(): Promise<ZcashConnection>;
  signAndSendTransaction(t: ZcashSendTransactionRequest): Promise<string>;
}
export type Outcome =
  | { kind: 'sent'; txid: string }
  /** Nothing was sent in any of these. */
  | { kind: 'declined' | 'mainnet' | 'closed' | 'pending' | 'already' }
  | { kind: 'failed'; why: string }
  /** The wallet had the payment and did not say what became of it. */
  | { kind: 'unknown'; why: string };

let found: Noir | null = null;
/** Null when there is no Noir Wallet in this browser. One adapter for the page: each adds listeners to the wallet. */
export async function findNoir(): Promise<Noir | null> {
  if (found) return found;
  const { NoirZcashWalletAdapter } = await import('@rhea-finance/zcash-wallet-adapter/noir-wallet');
  const adapter = new NoirZcashWalletAdapter({ network: 'testnet' });
  if (await adapter.detect()) found ??= adapter;
  return found;
}

const codeOf = (e: unknown): unknown => (e as { code?: unknown } | null)?.code;
/** Noir Wallet 2.3.0 and 2.3.1 give no code that says so. These two sentences come from its background script when a question was
 *  not approved, before it makes a transaction (github.com/NoirWallet/noir-wallet, background/dapp-handler.ts). */
const declined = (e: unknown): boolean => /^User rejected the (request|transaction)$/.test((e as Error | null)?.message ?? '');

/** What this tab says about a click, and which attempts it speaks of: its own, and the one that was there before it. */
export interface Said { text: string; attempt: string; before: string | null }
/** Another tab may have handed the order over since: then "Nothing was sent" would stand under its payment. */
export const saidAbout = (s: Said | null, handed: Handed | null): string | null =>
  s && (!handed || handed.attempt === s.attempt || (handed.state === 'back' && handed.attempt === s.before)) ? s.text : null;

/** `open`: may this very request still be paid, asked again after the visitor has taken their time in the wallet.
 *  `hand`: called right before the wallet gets the payment; when it says no, the wallet does not get it. */
export async function payWithNoir(noir: Noir, r: Request, open: () => boolean, hand: () => boolean): Promise<Outcome> {
  let shielded: string;
  try {
    ({ shielded } = await noir.connect());
  } catch (e) {
    const code = codeOf(e);
    if (declined(e) || code === 'USER_REJECTED') return { kind: 'declined' };
    if (code === 'REQUEST_PENDING') return { kind: 'pending' };
    return { kind: 'failed', why: errorText(e) };
  }
  // The adapter cannot say which network the wallet is on; its address can.
  if (!/^utest1/.test(shielded)) return shielded ? { kind: 'mainnet' } : { kind: 'failed', why: 'the wallet shared no shielded address' };
  if (!/^utest1/.test(r.payTo)) return { kind: 'failed', why: 'the request does not name a testnet address' };
  if (!open()) return { kind: 'closed' };
  if (!hand()) return { kind: 'already' };
  try {
    const txid = await noir.signAndSendTransaction({ to: r.payTo, amount: zec(r.zatoshi), memo: r.memo, fundingSource: 'shielded' });
    return typeof txid === 'string' && /^[0-9a-f]{64}$/i.test(txid) ? { kind: 'sent', txid: txid.toLowerCase() } : { kind: 'unknown', why: 'the wallet named no transaction' };
  } catch (e) {
    const code = codeOf(e);
    if (declined(e)) return { kind: 'declined' }; // a bare code does not say that nothing was sent
    if (code === 'INVALID_INPUT' || code === 'UNSUPPORTED_METHOD') return { kind: 'failed', why: errorText(e) };
    return { kind: 'unknown', why: errorText(e) };
  }
}
