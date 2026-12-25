import { describe, expect, it, vi } from 'vitest';
import { type Quote, quoteDigest, signQuote } from '../../src/core/quote.ts';
import { checkReservation, type Condition } from '../../src/desk/taker.ts';
import { TOKEN } from '../../src/core/constants.ts';
import { bench, CHECKER, RECIPIENT } from '../support/bench.ts';
import { account, OWNER, QUOTE_SIGNER, txid } from '../support/fakes.ts';

async function setup() {
  const b = await bench();
  const q = await b.reserved();
  const { signed, reserveTx } = b.db.order(q.orderId)!;
  const asked = { zatoshi: 20_000n, recipient: RECIPIENT, checker: CHECKER, wantsGas: true };
  const deps = { chain: b.chain, server: b.zcash, fhe: b.chain, now: () => b.chain.time, decryptTimeoutMs: 0 };
  return { b, q, signed, reserveTx: reserveTx!, asked, deps };
}
type S = Awaited<ReturnType<typeof setup>>;
const fails = async (s: S, over: Partial<Pick<S, 'signed' | 'reserveTx' | 'asked'>> = {}): Promise<Condition[]> => {
  const r = await checkReservation(s.deps, over.asked ?? s.asked, over.signed ?? s.signed, over.reserveTx ?? s.reserveTx);
  if (r.ok) return [];
  expect(r).not.toHaveProperty('request');
  return r.failed.map((f) => f.condition);
};

describe('T-W21 the taker pays only when all six conditions hold', () => {
  it('gives the payment request when they do', async () => {
    const s = await setup();
    expect(await checkReservation(s.deps, s.asked, s.signed, s.reserveTx)).toEqual({
      ok: true, locked: s.q.payout,
      request: { orderId: s.q.orderId, to: s.q.payTo, zat: 20_000n, memo: s.q.memo, payByHeight: s.q.payByHeight },
    });
  });

  it('1: the reservation must be on chain, successful and final', async () => {
    const s = await setup();
    expect(await fails(s, { reserveTx: `0x${txid(5)}` })).toEqual([1]);
    s.b.chain.finality = 1000n;
    expect(await fails(s)).toEqual([1, 2, 5]); // the order is read at a final block too, and is not there yet
    s.b.chain.finality = 0n;
    const receipt = s.b.chain.receipt.bind(s.b.chain);
    s.b.chain.receipt = async (h) => ({ ...(await receipt(h))!, ok: false });
    expect(await fails(s)).toEqual([1]);
  });

  it.each([
    ['status', { status: 'Expired' }], ['recipient', { recipient: OWNER.address }], ['checker', { checker: OWNER.address }],
    ['expiry', { expiry: 1 }], ['drip', { drip: 1n }], ['quoteHash', { quoteHash: `0x${txid(1)}` }],
  ] as const)('2: the order on chain must equal the quote (%s)', async (_, patch) => {
    const s = await setup();
    s.b.chain.patchOrder(s.q.orderId, patch as never);
    expect(await fails(s)).toEqual([2]);
  });

  it('2: the memo must name this order, even if the desk signed another one', async () => {
    const s = await setup();
    const quote = { ...s.q, memo: `CR1:${'0'.repeat(64)}` };
    const signed = await signQuote(QUOTE_SIGNER, s.b.chain.desk, quote);
    s.b.chain.patchOrder(s.q.orderId, { quoteHash: quoteDigest(s.b.chain.desk, quote) });
    expect(await fails(s, { signed })).toEqual([2]);
  });

  it('3: the quote must be signed by the key the desk publishes, for the token the desk pays', async () => {
    const s = await setup();
    expect(await fails(s, { signed: await signQuote(account(9), s.b.chain.desk, s.q) })).toEqual([3]);
    s.b.chain.over = { token: OWNER.address };
    expect(await fails(s)).toEqual([3]);
    s.b.chain.over = {};
    expect(await fails(s, { signed: { ...s.signed, desk: OWNER.address } })).toEqual([3]);
  });

  it('3: a quote that the same key signed for another desk is not one of this desk', async () => {
    const s = await setup();
    expect(await fails(s, { signed: await signQuote(QUOTE_SIGNER, OWNER.address, s.q) })).toEqual([3]);
  });

  it('4: the later of the two clocks counts', async () => {
    const s = await setup();
    const at = s.b.chain.time;
    s.deps.now = () => s.q.expiry - 20 * 60 + 1; // the chain's clock is behind, or its RPC is
    expect([await fails(s), s.b.chain.time]).toEqual([[4], at]);
    s.deps.now = () => 0;
    expect(await fails(s)).toEqual([]);
  });

  it('4: there must be time left on both chains', async () => {
    const s = await setup();
    s.b.chain.time = s.q.expiry - 20 * 60;
    expect(await fails(s)).toEqual([]);
    s.b.chain.time++;
    expect(await fails(s)).toEqual([4]);
    s.b.chain.time -= 100;
    s.b.zcash.tip = s.q.payByHeight - 12;
    expect(await fails(s)).toEqual([]);
    s.b.zcash.tip++;
    expect(await fails(s)).toEqual([4]);
    s.b.zcash.tip = 1000;
    s.b.zcash.up = false;
    expect(await fails(s)).toEqual([4, 6]); // neither can be checked without the tip
  });

  it('5: the lock must decrypt to exactly the payout; no decryption means no payment', async () => {
    const s = await setup();
    for (const wrong of [0n, s.q.payout - 1n, s.q.payout + 1n]) {
      s.b.chain.patchOrder(s.q.orderId, { locked: (await s.b.chain.encrypt(wrong)).handle });
      expect(await fails(s)).toEqual([5]);
    }
    const t = await setup();
    t.b.chain.decryptable = false;
    expect(await fails(t)).toEqual([5]);
  });

  // Everything on chain and in the signature fits together here; only the taker knows that it asked for something else.
  it.each([
    ['recipient', { recipient: OWNER.address }], ['checker', { checker: OWNER.address }], ['zatoshi', { zatoshi: 20_001n }],
    ['payByHeight far away', { payByHeight: 1000 + 36 + 3 }], ['no gas', { drip: 0n }],
  ] as [string, Partial<Quote>][])('6: the quote must be the one that was asked for (%s)', async (_, change) => {
    const s = await setup();
    const quote = { ...s.q, ...change };
    s.b.chain.patchOrder(s.q.orderId, { recipient: quote.recipient, checker: quote.checker, drip: quote.drip, quoteHash: quoteDigest(s.b.chain.desk, quote) });
    const signed = await signQuote(QUOTE_SIGNER, s.b.chain.desk, quote);
    expect(await fails(s, { signed })).toEqual([6]);
  });

  it('6: a pay window of its own, and a server two blocks behind', async () => {
    const s = await setup();
    s.b.zcash.tip -= 2;
    expect(await fails(s)).toEqual([]);
    s.b.zcash.tip--;
    expect(await fails(s)).toEqual([6]);
    expect(await fails(s, { asked: { ...s.asked, payWindowBlocks: 37 } as never })).toEqual([]);
    expect(await fails(s, { asked: { ...s.asked, wantsGas: false } })).toEqual([6]);
  });

  it('refuses the order that found no inventory (E2 offline)', async () => {
    const b = await bench();
    b.chain.free = 1n;
    const q = await b.quoted();
    await b.quotes.reserve(q.orderId);
    const { signed, reserveTx } = b.db.order(q.orderId)!;
    const r = await checkReservation({ chain: b.chain, server: b.zcash, fhe: b.chain, now: () => b.chain.time }, { zatoshi: 20_000n, recipient: RECIPIENT, checker: CHECKER, wantsGas: true }, signed, reserveTx!);
    expect(r).toMatchObject({ ok: false, locked: 0n, failed: [{ condition: 5, why: expect.stringContaining('do not pay') }] });
  });
});

describe('several reservations at once', () => {
  it('concurrent calls take turns, each with its own nonce; a repeated call sends nothing more', async () => {
    const b = await bench();
    const qs = await Promise.all([b.quoted(), b.quoted(), b.quoted()]);
    const again = b.quotes.reserve(qs[0]!.orderId);
    expect(await Promise.all([...qs.map((q) => b.quotes.reserve(q.orderId)), again])).toEqual(Array(4).fill('RESERVED'));
    expect(b.db.outbox('reserver').map((r) => [r.nonce, r.state])).toEqual([[0, 'done'], [1, 'done'], [2, 'done']]);
    expect(b.chain.mined.map((t) => t.ok)).toEqual([true, true, true]);
  });

  it('a call that waits too long for its turn ends, and nothing was signed for it', async () => {
    const b = await bench(':memory:', { reserveTimeoutMs: 60_000, replaceAfterMs: Infinity });
    const [first, second] = [await b.quoted(), await b.quoted()];
    b.chain.network = 'hold';
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const both = Promise.allSettled([b.quotes.reserve(first.orderId), b.quotes.reserve(second.orderId)]);
      while (!b.chain.broadcasts.length) await new Promise((r) => setTimeout(r, 1));
      vi.setSystemTime(Date.now() + 61_000);
      expect((await both).map((r) => String((r as PromiseRejectedResult).reason))).toEqual([expect.stringContaining('not final yet'), expect.stringContaining('busy')]);
    } finally {
      vi.useRealTimers();
    }
    expect([b.state(first), b.state(second)]).toEqual(['RESERVE_SENT', 'QUOTED']);
    b.chain.network = 'ok';
    b.chain.mine();
    expect(await b.quotes.reserve(second.orderId)).toBe('RESERVED');
    expect(await b.quotes.reserve(first.orderId)).toBe('RESERVED');
    expect(b.chain.mined).toHaveLength(2);
  });

  it('an unreadable lock keeps no other order waiting, and is read later', async () => {
    const b = await bench();
    const [first, second] = [await b.quoted(), await b.quoted()];
    const decrypt = b.chain.decrypt.bind(b.chain);
    const { locked } = await (async () => {
      b.chain.decrypt = async () => new Promise(() => {}); // the relayer hangs
      void b.quotes.reserve(first.orderId).catch(() => {});
      while (b.db.outbox('reserver')[0]?.state !== 'done') await new Promise((r) => setTimeout(r, 1));
      return b.chain.order(first.orderId);
    })();
    b.chain.decrypt = async (h) => (h === locked ? new Promise(() => {}) : decrypt(h));
    expect(await b.quotes.reserve(second.orderId)).toBe('RESERVED');
    expect(b.state(first)).toBe('RESERVE_SENT');
    b.chain.decrypt = decrypt;
    await (await b.newQuotes()).resume(); // as after a restart
    expect(b.state(first)).toBe('RESERVED');
  });

  it('reads the lock at a final block, not at the newest one', async () => {
    const b = await bench();
    const q = await b.quoted();
    const order = b.chain.order.bind(b.chain);
    const zero = (await b.chain.encrypt(0n)).handle;
    // The newest block shows another lock; it can still go away.
    b.chain.order = async (id, final) => (final ? order(id, true) : { ...(await order(id)), locked: zero });
    expect(await b.quotes.reserve(q.orderId)).toBe('RESERVED');
  });
});

describe('quote service', () => {
  it('refuses what the desk cannot do', async () => {
    const b = await bench();
    await expect(b.quoted({ zatoshi: 0n })).rejects.toThrow('too small');
    await expect(b.quoted({ zatoshi: 1_610_307n })).rejects.toThrow('above the desk limit');
    await expect(b.quoted({ recipient: b.chain.desk })).rejects.toThrow('desk addresses');
    await expect(b.quoted({ checker: '0x0000000000000000000000000000000000000000' })).rejects.toThrow('real addresses');
    await expect(b.quoted({ recipient: TOKEN })).rejects.toThrow('desk addresses');
    await expect(b.quoted({ checker: TOKEN })).rejects.toThrow('checker is the token');
    for (const [address, why] of [[RECIPIENT, 'to this recipient'], [b.chain.desk, 'from the desk']] as const) {
      b.chain.blocked.add(address.toLowerCase());
      await expect(b.quoted()).rejects.toThrow(why);
      b.chain.blocked.clear();
    }
    b.chain.unreadable = true;
    await expect(b.quoted()).rejects.toThrow('to this recipient');
    b.chain.unreadable = false;
    expect(b.db.orders()).toEqual([]); // nothing was signed
    b.chain.over = { paused: true };
    await expect(b.quoted()).rejects.toThrow('paused');
    b.chain.over = { openOrders: 20 };
    await expect(b.quoted()).rejects.toThrow('too many');
  });
  it('makes every order id, salt and signature new', async () => {
    const b = await bench();
    const [x, y] = [await b.quoted(), await b.quoted()];
    expect(x.orderId).not.toBe(y.orderId);
    expect(x.salt).not.toBe(y.salt);
    expect(x).toMatchObject({ payByHeight: b.zcash.tip + 36, minConf: 3, expiry: b.chain.time + 1800, payout: 124_200n });
    expect((await b.quoted({ wantsGas: false })).drip).toBe(0n);
    expect(b.quotes.zatoshiFor(124_200n)).toBe(20_000n);
    expect(b.quotes.zatoshiFor(124_201n)).toBe(20_001n);
  });
  it('gives up a reservation that reverted', async () => {
    const b = await bench();
    const q = await b.quoted();
    b.chain.revertWith = 'BadParams';
    expect(await b.quotes.reserve(q.orderId)).toBe('RESERVE_FAILED');
    b.chain.revertWith = null;
    expect(await b.quotes.reserve((await b.quoted()).orderId)).toBe('RESERVED');
  });
});
