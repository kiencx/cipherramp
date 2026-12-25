// A payment request any Zcash wallet can read: ZIP-321, docs/DESIGN-G2.md 4.1.
import { LIGHTWALLETD, OWN_ZAT, RATE } from './config';
import { usd, zec } from './format';
import { payoutFor } from '@cipherramp/protocol/quote';

export interface Request {
  payTo: string;
  zatoshi: bigint;
  memo: string;
}
export const base64url = (text: string): string =>
  btoa(String.fromCharCode(...new TextEncoder().encode(text))).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
export const paymentUri = (r: Request): string => `zcash:${r.payTo}?amount=${zec(r.zatoshi)}&memo=${base64url(r.memo)}`;
/** zingo-cli takes the amount in zatoshi and the memo as text (its help for `quicksend`, read on 22 Dec 2026). */
export const zingoCommand = (r: Request): string => `zingo-cli --chain testnet --server ${LIGHTWALLETD} --waitsync quicksend ${r.payTo} ${r.zatoshi} "${r.memo}"`;

/** "0.0005" as zatoshi, or null when it is not a plain decimal number with at most 8 decimals. */
export function parseZec(text: string): bigint | null {
  const m = /^(\d{1,8})(?:\.(\d{1,8}))?$/.exec(text.trim());
  return m ? BigInt(m[1]!) * 100_000_000n + BigInt((m[2] ?? '').padEnd(8, '0')) : null;
}
export const ownPayout = (zatoshi: bigint): string => usd(payoutFor(zatoshi, RATE));
export const ownAmountError = (text: string, zatoshi: bigint | null, max = BigInt(OWN_ZAT.max)): string | null => {
  if (!text.trim()) return 'Enter an amount.';
  if (zatoshi === null) return 'Write the amount as a number with a point, like 0.0005.';
  if (zatoshi < BigInt(OWN_ZAT.min)) return `The smallest amount is ${zec(BigInt(OWN_ZAT.min))} test ZEC.`;
  return zatoshi > max ? `The largest amount is ${zec(max)} test ZEC.` : null;
};
