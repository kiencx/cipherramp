// The shared package as this site gets it, against vectors made by the services' own code (scripts/make-vectors.mjs).
import { readdirSync, readFileSync } from 'node:fs';
import type { Address, Hex } from 'viem';
import { describe, expect, it } from 'vitest';
import e1 from '../../evidence/g1-2026-12-22T07-50-50-871Z-e1.json';
import { nullifierOf, type Pool } from '@cipherramp/protocol/nullifier';
import { isSignedBy, memoFor, payoutFor, quoteDigest, quoteToJson } from '@cipherramp/protocol/quote';
import { parseSignedQuote } from '../lib/taker';
import v from './vectors.json';

describe('the shared protocol package', () => {
  it('digests, signatures and memos equal the services’', async () => {
    expect(v.quotes.length).toBe(12);
    for (const x of v.quotes) {
      const p = parseSignedQuote({ desk: x.desk, quote: x.quote, signature: x.signature });
      if (!p.ok) throw new Error(p.failure.why);
      expect(quoteDigest(p.signed.desk, p.signed.quote)).toBe(x.digest);
      expect(await isSignedBy(p.signed, x.signer as Address)).toBe(true);
      expect(await isSignedBy(p.signed, x.desk as Address)).toBe(false);
      expect(memoFor(p.signed.quote.orderId)).toBe(x.quote.memo);
      expect(quoteToJson(p.signed.quote)).toEqual(x.quote);
    }
  });
  it('nullifiers and payouts equal the services’', () => {
    for (const x of v.nullifiers) expect(nullifierOf(x.desk as Address, { txid: x.txid, pool: x.pool as Pool, index: x.index, payKey: x.payKey as Hex })).toBe(x.nullifier);
    for (const x of v.payouts) expect(String(payoutFor(BigInt(x.zatoshi), 621_000_000n))).toBe(x.payout);
  });
  it('gives the digest and nullifier of a live run', () => {
    const p = parseSignedQuote(e1);
    if (!p.ok) throw new Error(p.failure.why);
    expect(quoteDigest(p.signed.desk, p.signed.quote)).toBe(e1.quoteDigest);
    expect(v.recorded).toEqual({ digest: e1.quoteDigest, nullifier: e1.settle.nullifier });
    const { txid, pool, index } = e1.payment;
    expect(nullifierOf(e1.desk as Address, { txid, pool: pool as Pool, index, payKey: e1.opening.payKey as Hex })).toBe(e1.settle.nullifier);
  });
  it('is the folder ../protocol as it is now', () => {
    const [ours, theirs] = ['../node_modules/@cipherramp/protocol/', '../../protocol/'].map((d) => new URL(d, import.meta.url));
    const files = readdirSync(theirs!).filter((f) => /\.(ts|json)$/.test(f));
    expect(files.length).toBeGreaterThan(6);
    // If this fails: run `pnpm install --ignore-workspace` in web/ again.
    for (const f of files) expect(readFileSync(new URL(f, ours), 'utf8'), f).toBe(readFileSync(new URL(f, theirs), 'utf8'));
  });
});
