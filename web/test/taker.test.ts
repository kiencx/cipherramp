// H5: the browser refuses a quote that differs from its request or from the pinned values, one test per field, with a
// desk whose lie is signed by the right key and locked on chain just as it says.
import { generatePrivateKey } from 'viem/accounts';
import { describe, expect, it } from 'vitest';
import { LIMITS, RATE } from '../lib/config';
import { memoFor, payoutFor, type Quote, random32, type SignedQuote } from '@cipherramp/protocol/quote';
import { checkQuote, checkReservation, compareWithRequest, type Field, parseSignedQuote } from '../lib/taker';
import { NOW, someAddress, TIP, world } from './support/world';

const parsed = (json: unknown): SignedQuote => {
  const p = parseSignedQuote(json);
  if (!p.ok) throw new Error(p.failure.why);
  return p.signed;
};
type World = Awaited<ReturnType<typeof world>>;
const run = (w: World) => checkReservation(w.deps, w.asked, parsed(w.json), w.reserveTx);

describe('an honest desk', () => {
  it('passes, and the lock that was read is the payout', async () => {
    const w = await world();
    expect(await run(w)).toEqual({ ok: true, handle: w.lock, locked: w.quote.payout });
    expect(w.quote.payout).toBe(271_377n); // the design's example, 0.000437 ZEC
  });
  it('passes without gas when none was asked for', async () => {
    const w = await world({ quote: { drip: 0n } });
    w.asked.wantsGas = false;
    expect((await run(w)).ok).toBe(true);
  });
  it('passes at both ends of the two time windows', async () => {
    for (const quote of [{ payByHeight: TIP + 12 }, { payByHeight: TIP + 60 }, { expiry: NOW + 1200 }, { expiry: NOW + 7200 }]) {
      expect((await run(await world({ quote }))).ok, JSON.stringify(quote)).toBe(true);
    }
  });
});

describe('H5: a lying quote, one field at a time', () => {
  const lies: [string, Field, Partial<Quote>][] = [
    ['another recipient', 'recipient', { recipient: someAddress() }],
    ['another checker', 'checker', { checker: someAddress() }],
    ['more ZEC, at the right rate', 'zatoshi', { zatoshi: 50_000n, payout: payoutFor(50_000n, RATE) }],
    ['less ZEC, at the right rate', 'zatoshi', { zatoshi: 30_000n, payout: payoutFor(30_000n, RATE) }],
    ['another Zcash address', 'payTo', { payTo: `utest1${'q'.repeat(100)}` }],
    ['the right address with a space', 'payTo', { payTo: ' utest1' }],
    ['a memo of another order', 'memo', { memo: memoFor(random32()) }],
    ['an empty memo', 'memo', { memo: '' }],
    ['two confirmations', 'minConf', { minConf: 2 }],
    ['a payout one unit lower', 'payout', { payout: 271_376n }],
    ['a payout one unit higher', 'payout', { payout: 271_378n }],
    ['another token', 'token', { token: someAddress() }],
    ['no gas', 'drip', { drip: 0n }],
    ['less gas', 'drip', { drip: LIMITS.gasDrip - 1n }],
    ['too few blocks to pay in', 'payByHeight', { payByHeight: TIP + 11 }],
    ['too many blocks to pay in', 'payByHeight', { payByHeight: TIP + 61 }],
    ['a last height in the past', 'payByHeight', { payByHeight: TIP - 1 }],
    ['a lock that ends too soon', 'expiry', { expiry: NOW + 1199 }],
    ['a lock that lasts too long', 'expiry', { expiry: NOW + 7201 }],
  ];
  it.each(lies)('%s: refused, and the lock is not even read', async (_, field, quote) => {
    const w = await world({ quote });
    const r = await run(w);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.failed.map((f) => f.field)).toEqual([field]);
    if (!r.ok) expect(r.failed.some((f) => f.unavailable)).toBe(false);
    expect(w.calls.decrypt).toBe(0);
  });
  it('covers every field of the quote', () => {
    // orderId and salt are the desk's to choose; the memo and the digest tie them to the order.
    const free = ['orderId', 'salt'];
    expect(new Set([...lies.map((l) => l[1]), ...free]).size).toBe(13);
  });
  it('what differs from the request is refused before any chain read', async () => {
    const w = await world({ quote: { recipient: someAddress() } });
    expect(await checkQuote(w.deps, w.asked, parsed(w.json))).toHaveLength(1);
    expect(w.calls.chain).toBe(0);
  });
  it('a quote for another desk', async () => {
    const w = await world();
    expect(compareWithRequest({ ...parsed(w.json), desk: someAddress() }, w.asked).map((f) => f.field)).toEqual(['desk']);
  });
  it('gas that was not asked for', async () => {
    const w = await world();
    w.asked.wantsGas = false;
    const r = await run(w);
    expect(!r.ok && r.failed.map((f) => f.field)).toEqual(['drip']);
  });
  it('a payout over the desk’s limit', async () => {
    const w = await world();
    const { info } = w.deps.chain;
    w.deps.chain.info = async () => ({ ...(await info()), maxOrder: 271_376n });
    const r = await run(w);
    expect(!r.ok && r.failed.map((f) => f.field)).toEqual(['payout']);
  });
  it('a signature by another key', async () => {
    const r = await run(await world({ signer: generatePrivateKey() }));
    expect(!r.ok && r.failed.map((f) => f.field)).toEqual(['signature']);
  });
  it('a field changed after signing', async () => {
    const w = await world({ json: { salt: random32() } });
    const r = await run(w);
    expect(!r.ok && r.failed.map((f) => f.field).sort()).toEqual(['quoteHash', 'signature']);
  });
});

describe('a public server that is behind the one with the receipt', () => {
  it('is no reason to refuse the order: asking again may help', async () => {
    const w = await world();
    const { order, receipt } = w.deps.chain;
    w.deps.chain.receipt = async (tx) => ({ ...(await receipt(tx))!, block: 100n });
    w.deps.chain.order = async (id) => ({ ...(await order(id)), status: 'None', asOf: 99n });
    const r = await run(w);
    expect(!r.ok && r.failed.map((f) => [f.field, f.unavailable])).toEqual([['status', true]]);
    w.deps.chain.order = async (id) => ({ ...(await order(id)), status: 'None', asOf: 100n });
    const late = await run(w);
    expect(!late.ok && late.failed.map((f) => [f.field, f.unavailable])).toEqual([['status', undefined]]);
    expect(w.calls.decrypt).toBe(0);
  });
});

describe('the form of the quote', () => {
  const wrong: [keyof Quote, unknown][] = [
    ['payByHeight', 'soon'], ['payByHeight', NaN], ['payByHeight', null], ['payByHeight', 4772036.5], ['minConf', '3'], ['expiry', '9'], ['expiry', -1], ['payout', 271377],
    ['payout', '0x42411'], ['payout', '-1'], ['zatoshi', '43700 '], ['zatoshi', ''], ['drip', '1e3'], ['drip', undefined], ['recipient', '0x12'], ['checker', 7], ['token', null],
    ['payTo', ['utest1']], ['memo', {}], ['orderId', '0xab'], ['salt', null],
  ];
  it.each(wrong)('%s = %s is refused', async (field, value) => {
    const w = await world({ json: { [field]: value } });
    const p = parseSignedQuote(w.json);
    expect(p.ok).toBe(false);
    if (!p.ok) expect(p.failure.why).toContain(field);
  });
  it('nothing, text, a list and a missing signature are refused', async () => {
    const w = await world();
    for (const x of [null, undefined, 'x', [], {}, { ...w.json, signature: '0x12' }, { ...w.json, desk: 'x' }, { ...w.json, quote: null }]) expect(parseSignedQuote(x).ok).toBe(false);
  });
});

describe('the order on chain', () => {
  it.each([
    ['status', { status: 'None' as const }], ['status', { status: 'Settled' as const }], ['recipient', { recipient: someAddress() }], ['checker', { checker: someAddress() }],
    ['expiry', { expiry: NOW + 1700 }], ['drip', { drip: 0n }], ['quoteHash', { quoteHash: random32() }],
  ])('another %s is refused', async (field, onchain) => {
    const w = await world({ onchain });
    const r = await run(w);
    expect(!r.ok && r.failed.map((f) => f.field)).toEqual([field]);
    expect(w.calls.decrypt).toBe(0);
  });
  it.each([[0n, 'the lock is 0'], [271_376n, 'the locked amount is not the quoted one']])('a lock of %s is refused', async (locked, why) => {
    const r = await run(await world({ locked }));
    expect(r).toMatchObject({ ok: false, locked, failed: [{ field: 'lock', why }] });
  });
  it('a reservation that is missing, failed or not final is refused', async () => {
    const w = await world();
    const base = { ok: true, block: 1n, final: true, reserved: null, settled: null, dripFailed: false, cost: 0n, transfers: [] };
    for (const [x, unavailable] of [[null, true], [{ ...base, ok: false }, undefined], [{ ...base, final: false }, true]] as const) {
      w.deps.chain.receipt = async () => x;
      const r = await run(w);
      expect(!r.ok && r.failed[0]).toMatchObject({ field: 'reserve', ...(unavailable ? { unavailable } : {}) });
    }
  });
});

describe('what cannot be checked is not a pass', () => {
  const down = async () => {
    throw new Error('no answer');
  };
  it.each(['info', 'order', 'receipt', 'now'] as const)('chain.%s is down', async (f) => {
    const w = await world();
    w.deps.chain[f] = down;
    const r = await run(w);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.failed.every((x) => x.unavailable)).toBe(true);
    expect(w.calls.decrypt).toBe(0);
  });
  it('the Zcash height or the decryption is down', async () => {
    for (const f of ['zcashTip', 'decrypt'] as const) {
      const w = await world();
      w.deps[f] = down;
      const r = await run(w);
      expect(!r.ok && r.failed.map((x) => x.unavailable)).toEqual([true]);
    }
  });
});
