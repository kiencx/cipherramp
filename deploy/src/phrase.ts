// Finds seed phrases in text: for scan.ts, before anything leaves the laptop, and for the journal in soak.ts.
import { createHash } from 'node:crypto';
import { english } from 'viem/accounts';

// A seed phrase is known by its form (BIP-39): 12 to 24 words in a row, all from the list of 2,048, and the last bits are a
// checksum of the others. Ours have 24. The wallet files that hold them are not read for this. Numbers, quotes and commas
// between the words do not hide one; other signs are code.
const place = new Map(english.map((w, i) => [w, i]));
function isPhrase(run: readonly number[]): boolean {
  const bits = run.map((i) => i.toString(2).padStart(11, '0')).join('');
  const sum = run.length / 3;
  const entropy = Buffer.from(bits.slice(0, -sum).match(/.{8}/g)!.map((b) => parseInt(b, 2)));
  return createHash('sha256').update(entropy).digest()[0]!.toString(2).padStart(8, '0').startsWith(bits.slice(-sum));
}
/** `text` in small letters. */
export function hasPhrase(text: string): boolean {
  let run: number[] = [];
  for (const [, between, w] of text.matchAll(/([^a-z]*)([a-z]+)/g)) {
    const i = place.get(w!);
    if (i === undefined) run = [];
    else run = /^[\s"'`,.\d)-]*$/.test(between!) ? [...run.slice(-23), i] : [i];
    if ([12, 15, 18, 21, 24].some((n) => run.length >= n && isPhrase(run.slice(-n)))) return true;
  }
  return false;
}
