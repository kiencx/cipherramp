// Computes test vectors with the services' own pure functions (no keys but throwaway ones, no network).
// Run: node scripts/make-vectors.mjs   (writes test/vectors.json)
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { nullifierOf, paymentKey } from '../../services/src/core/nullifier.ts';
import { memoFor, payoutFor, quoteDigest, quoteFromJson, quoteToJson, signQuote } from '../../services/src/core/quote.ts';
import { generatePrivateKey, privateKeyToAccount } from '../../node_modules/viem/_esm/accounts/index.js';

const hex = (n) => `0x${randomBytes(n).toString('hex')}`;
const address = () => privateKeyToAccount(generatePrivateKey()).address;
const quotes = [];
for (let i = 0; i < 12; i++) {
  const signer = privateKeyToAccount(generatePrivateKey());
  const desk = address();
  const orderId = hex(32);
  const zatoshi = BigInt(20_000 + Math.floor(Math.random() * 280_000));
  const quote = {
    orderId, recipient: address(), checker: address(), token: address(), payout: payoutFor(zatoshi, 621_000_000n), zatoshi,
    payTo: `utest1${randomBytes(40).toString('hex')}`, memo: memoFor(orderId), payByHeight: 4_772_000 + i, minConf: 3 + (i % 3),
    expiry: 1_797_927_686 + i, drip: i % 2 ? 500_000_000_000_000n : 0n, salt: hex(32),
  };
  const signed = await signQuote(signer, desk, quote);
  quotes.push({ desk, signer: signer.address, quote: quoteToJson(quote), digest: quoteDigest(desk, quote), signature: signed.signature });
}
const nullifiers = ['sapling', 'orchard', 'ironwood', 'ironwood'].map((pool, i) => {
  const desk = address();
  const note = { txid: randomBytes(32).toString('hex'), pool, index: i * 257 };
  const payKey = paymentKey(randomBytes(32), note);
  return { desk, ...note, payKey, nullifier: nullifierOf(desk, { ...note, payKey }) };
});
// The recorded live run, recomputed by the services' code from its evidence file.
const e1 = JSON.parse(readFileSync(new URL('../../evidence/g1-2026-12-22T07-50-50-871Z-e1.json', import.meta.url), 'utf8'));
const { txid, pool, index } = e1.payment;
const recorded = {
  digest: quoteDigest(e1.desk, quoteFromJson(e1.quote)),
  nullifier: nullifierOf(e1.desk, { txid, pool, index, payKey: e1.opening.payKey }),
};
const payouts = [1n, 20_000n, 43_700n, 59_999n, 300_000n].map((z) => ({ zatoshi: String(z), payout: String(payoutFor(z, 621_000_000n)) }));
writeFileSync(new URL('../test/vectors.json', import.meta.url), `${JSON.stringify({ quotes, nullifiers, payouts, recorded }, null, 1)}\n`);
