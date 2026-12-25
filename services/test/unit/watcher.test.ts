import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_GAS_PRICE } from '../../src/bsc/chain.ts';
import { MIN_LOCK_SECONDS } from '../../src/core/constants.ts';
import { nullifierOf, paymentKey } from '../../src/core/nullifier.ts';
import { DeskDb } from '../../src/desk/db.ts';
import { Watcher } from '../../src/desk/watcher.ts';
import { bench } from '../support/bench.ts';
import { DESK, DESK_KEY, OWNER, RESERVER, SETTLER, txid } from '../support/fakes.ts';

const settledFor = (b: Awaited<ReturnType<typeof bench>>, id: string) => b.db.settlements().find((s) => s.note?.txid === id);

describe('matching and settling (DESIGN 9.3)', () => {
  it('T-W1 settles an exact payment once', async () => {
    const b = await bench();
    const q = await b.reserved();
    const t = b.zcash.add([{ memo: q.memo }], null);
    await b.ticks(2);
    expect(b.state(q)).toBe('PAYMENT_SEEN');
    b.zcash.set(t.txid, 'confirmed', b.zcash.tip + 1);
    await b.ticks(3);
    expect(b.state(q)).toBe('PAYMENT_SEEN');
    await b.blocks(1);
    expect(b.chain.settles()).toHaveLength(0); // two confirmations
    await b.blocks(1);
    await b.ticks();
    expect(b.state(q)).toBe('SETTLED');
    const note = { txid: t.txid, pool: 'ironwood' as const, index: 0 };
    const opening = { ...note, payKey: paymentKey(DESK_KEY, note) };
    expect(b.chain.settles()).toEqual([{ fn: 'settle', orderId: q.orderId, ok: true, nullifier: nullifierOf(DESK, opening) }]);
    expect(Watcher.opening(b.db, q.orderId)).toEqual(opening);
    await b.blocks(5);
    await b.restart();
    await b.blocks(5);
    expect(b.chain.settles()).toHaveLength(1);
    expect(b.chain.broadcasts).toHaveLength(2); // reserve and settle
  });

  it('T-W2 does not settle a short payment; a full one afterwards settles', async () => {
    const b = await bench();
    const q = await b.reserved();
    b.zcash.add([{ memo: q.memo, zat: q.zatoshi - 1n }], b.zcash.tip + 1);
    await b.blocks(4);
    expect(b.classes()).toEqual(['SHORT']);
    expect(b.state(q)).toBe('RESERVED');
    const full = b.zcash.add([{ memo: q.memo }], b.zcash.tip + 1);
    await b.blocks(3);
    await b.ticks();
    expect(b.state(q)).toBe('SETTLED');
    expect(settledFor(b, full.txid)).toBeDefined();
    expect(b.chain.settles()).toHaveLength(1);
    expect(b.classes().sort()).toEqual(['EXACT', 'SHORT']); // it does not turn into a duplicate
  });

  it('T-W2 never adds up two short notes', async () => {
    const b = await bench();
    const q = await b.reserved();
    b.zcash.add([{ memo: q.memo, zat: 10_000 }, { memo: q.memo, zat: 10_000 }], b.zcash.tip + 1);
    await b.blocks(6);
    expect(b.chain.settles()).toHaveLength(0);
    expect(b.classes()).toEqual(['SHORT', 'SHORT']);
  });

  it('T-W3 settles an overpayment and records the surplus', async () => {
    const b = await bench();
    const q = await b.reserved();
    b.zcash.add([{ memo: q.memo, zat: q.zatoshi + 77n }], b.zcash.tip + 1);
    await b.blocks(3);
    await b.ticks();
    expect(b.state(q)).toBe('SETTLED');
    expect(b.db.payments()[0]).toMatchObject({ class: 'OVERPAID', surplus: 77n });
  });

  it('T-W4 leaves notes that name no known order alone', async () => {
    const b = await bench();
    const q = await b.reserved();
    for (const memo of [null, 'hello', `CR1:${'0'.repeat(63)}`, `CR1:${'9'.repeat(64)}`, `x${q.memo}`]) b.zcash.add([{ memo }], b.zcash.tip + 1);
    await b.blocks(6);
    expect(b.classes()).toEqual(Array(5).fill('UNMATCHED'));
    expect(b.chain.settles()).toHaveLength(0);
  });

  it('R-W2 accepts upper case hex and trailing NUL bytes or spaces in the memo', async () => {
    const b = await bench();
    const q = await b.reserved();
    b.zcash.add([{ memo: `CR1:${q.orderId.slice(2).toUpperCase()}\0\0 \n` }], b.zcash.tip + 1);
    await b.blocks(3);
    await b.ticks();
    expect(b.state(q)).toBe('SETTLED');
  });

  it('T-W5 takes a payment mined at payByHeight and refuses one block later', async () => {
    for (const [late, state, cls] of [[0, 'SETTLED', 'EXACT'], [1, 'RESERVED', 'LATE']] as const) {
      const b = await bench();
      const q = await b.reserved();
      b.zcash.add([{ memo: q.memo }], q.payByHeight + late);
      await b.blocks(4);
      await b.ticks();
      expect([b.state(q), b.classes()]).toEqual([state, [cls]]);
    }
  });

  it('T-W6 of two payments the lower height wins, then the smaller (txid, pool, index)', async () => {
    const b = await bench();
    const q = await b.reserved();
    const h = b.zcash.tip + 1;
    b.zcash.add([{ memo: q.memo }], h + 1, txid(1));
    b.zcash.add([{ memo: q.memo }], h, txid(9));
    b.zcash.add([{ memo: q.memo }], h, txid(5));
    await b.blocks(5);
    await b.ticks();
    expect(b.chain.settles()).toHaveLength(1);
    expect(settledFor(b, txid(5))).toBeDefined();
    expect(Object.fromEntries(b.db.payments().map((p) => [Number(p.txid), p.class]))).toEqual({ 1: 'DUPLICATE', 5: 'EXACT', 9: 'DUPLICATE' });
  });

  it('T-W7 marks the second note of one transaction as MULTI', async () => {
    const b = await bench();
    const q = await b.reserved();
    b.zcash.add([{ memo: q.memo, index: 3 }, { memo: q.memo, index: 2 }, { memo: q.memo, index: 1, zat: 5 }], b.zcash.tip + 1);
    await b.blocks(4);
    await b.ticks();
    expect(b.chain.settles()).toHaveLength(1);
    expect(b.db.payments().map((p) => [p.index, p.class]).sort()).toEqual([[1, 'MULTI'], [2, 'EXACT'], [3, 'MULTI']]);
  });

  it('T-W8 waits for a complete scan, whatever the height says', async () => {
    const b = await bench();
    const q = await b.reserved();
    b.zcash.add([{ memo: q.memo }], b.zcash.tip + 1);
    await b.ticks(2);
    b.zcash.complete = false;
    await b.blocks(20);
    expect(b.chain.settles()).toHaveLength(0);
    b.zcash.complete = true;
    await b.ticks();
    expect(b.state(q)).toBe('SETTLED');
  });

  it('T-W9 ignores change, transparent receipts and scopes it does not know', async () => {
    const b = await bench();
    const q = await b.reserved();
    b.zcash.add([{ memo: q.memo, scope: 'internal' }, { memo: q.memo, pool: 'transparent' }, { memo: q.memo, scope: 'ephemeral' }], b.zcash.tip + 1);
    await b.blocks(5);
    expect(b.db.payments()).toEqual([]);
    expect(b.state(q)).toBe('RESERVED');
  });

  it('T-W15 never settles an order without inventory; a payment for it is UNFILLABLE', async () => {
    const b = await bench();
    b.chain.free = 10n;
    const q = await b.quoted();
    expect(await b.quotes.reserve(q.orderId)).toBe('NO_INVENTORY');
    b.zcash.add([{ memo: q.memo }], b.zcash.tip + 1);
    await b.blocks(6);
    expect(b.classes()).toEqual(['UNFILLABLE']);
    expect(b.chain.settles()).toHaveLength(0);
  });

  it('R-W9 does not settle when the lock was not seen to equal the quote', async () => {
    const b = await bench();
    const q = await b.reserved();
    b.db.write('test', () => b.db.setLocked(q.orderId, q.payout - 1n));
    b.zcash.add([{ memo: q.memo }], b.zcash.tip + 1);
    await b.blocks(6);
    expect(b.chain.settles()).toHaveLength(0);
  });

  it('settles several orders one after another', async () => {
    const b = await bench();
    const qs = [await b.reserved(), await b.reserved({ wantsGas: false }), await b.reserved()];
    for (const q of qs) b.zcash.add([{ memo: q.memo }], b.zcash.tip + 1);
    await b.blocks(4);
    await b.ticks(20);
    expect(qs.map(b.state)).toEqual(['SETTLED', 'SETTLED', 'SETTLED']);
    expect(b.chain.settles()).toHaveLength(3);
  });

  it('raises an alarm when the token moved less than the lock', async () => {
    const b = await bench();
    const q = await b.reserved();
    b.chain.tokenShort = true;
    b.zcash.add([{ memo: q.memo }], b.zcash.tip + 1);
    await b.blocks(3);
    await b.ticks();
    expect(b.state(q)).toBe('UNDERPAID');
    expect(b.db.alarms()).toHaveLength(1);
  });
});

describe('path B (R-W6)', () => {
  it.each([
    ['the server does not know it', (b, id) => b.zcash.serverHeight.set(id, null)],
    ['the server has another height', (b, id) => b.zcash.serverHeight.set(id, b.zcash.tip - 1)],
    ['the server counts fewer confirmations', (b) => (b.zcash.serverLag = 1)],
    ['the server is down', (b) => (b.zcash.up = false)],
  ] as [string, (b: Awaited<ReturnType<typeof bench>>, id: string) => void][])('T-W10 does not settle while %s', async (_, spoil) => {
    const b = await bench();
    const q = await b.reserved();
    const t = b.zcash.add([{ memo: q.memo }], b.zcash.tip + 1);
    await b.ticks(1);
    spoil(b, t.txid);
    b.zcash.tip += 2;
    for (let i = 0; i < 5; i++) await b.watcher.tick().catch(() => {});
    expect(b.chain.settles()).toHaveLength(0);
    b.zcash.serverHeight.clear();
    b.zcash.serverLag = 0;
    b.zcash.up = true;
    await b.ticks();
    expect(b.state(q)).toBe('SETTLED');
  });

  it('T-W10 does not settle when the block at that height is not the one first seen', async () => {
    const b = await bench();
    const q = await b.reserved();
    b.zcash.add([{ memo: q.memo }], b.zcash.tip + 1);
    await b.ticks(1);
    b.zcash.fork(b.zcash.tip); // the server moved to another branch; the wallet has not noticed
    await b.blocks(6);
    expect(b.chain.settles()).toHaveLength(0);
  });

  it('T-W10 does not settle while the block of the payment was never recorded', async () => {
    const b = await bench();
    const q = await b.reserved();
    const t = b.zcash.add([{ memo: q.memo }], b.zcash.tip + 1);
    b.zcash.txs.set(t.txid, { ...t, block_hash: null });
    const blockHash = b.zcash.blockHash.bind(b.zcash);
    let calls = 0;
    // In every pass the first question, the one for the record, fails; the later one of R-W6 is answered.
    b.zcash.blockHash = async (h) => {
      if (calls++ === 0) throw new Error('server unavailable');
      return blockHash(h);
    };
    for (let i = 0; i < 6; i++) {
      calls = 0;
      await b.blocks(1);
    }
    expect([b.state(q), calls]).toEqual(['CONFIRMED', 2]);
    expect(b.db.outbox('settler')).toEqual([]);
    b.zcash.blockHash = blockHash;
    await b.ticks();
    expect(b.state(q)).toBe('SETTLED');
  });

  it('R-W8 does not settle an order that carries another quote on chain', async () => {
    const b = await bench();
    const q = await b.reserved();
    b.chain.patchOrder(q.orderId, { quoteHash: `0x${txid(3)}` });
    b.zcash.add([{ memo: q.memo }], b.zcash.tip + 1);
    await b.blocks(6);
    expect(b.db.outbox('settler')).toEqual([]);
    expect(b.events.filter((e) => e.event === 'not-settling')).toMatchObject([{ why: expect.stringContaining('another quote') }]);
  });
});

describe('reorganisations (DESIGN 9.5, review item R6)', () => {
  it('T-W11 counts again from the new height', async () => {
    const b = await bench();
    const q = await b.reserved();
    const t = b.zcash.add([{ memo: q.memo }], b.zcash.tip + 1);
    await b.blocks(1);
    b.zcash.fork(b.zcash.tip);
    b.watcher.onTx(b.zcash.set(t.txid, 'confirmed', b.zcash.tip + 1));
    await b.ticks(2);
    expect(b.db.payments()[0]).toMatchObject({ height: b.zcash.tip, blockHash: b.zcash.hashAt(b.zcash.tip) });
    await b.blocks(1);
    expect(b.chain.settles()).toHaveLength(0);
    await b.blocks(1);
    await b.ticks();
    expect(b.state(q)).toBe('SETTLED');
  });

  it.each(['tx_gone', 'failed after confirmed', 'missing from the list'])('T-W11 %s: orphaned, then LATE if it returns too late', async (how) => {
    const b = await bench();
    const q = await b.reserved();
    const t = b.zcash.add([{ memo: q.memo }], b.zcash.tip + 1);
    await b.blocks(1);
    expect(b.state(q)).toBe('PAYMENT_SEEN');
    const saved = b.zcash.txs.get(t.txid)!;
    if (how === 'failed after confirmed') b.watcher.onTx(b.zcash.set(t.txid, 'failed'));
    else b.zcash.txs.delete(t.txid);
    if (how === 'tx_gone') b.watcher.onGone(t.txid);
    await b.blocks(1);
    expect(b.classes()).toEqual(['ORPHANED']);
    expect(b.state(q)).toBe('RESERVED');
    await b.blocks(5);
    expect(b.chain.settles()).toHaveLength(0);
    b.zcash.txs.set(t.txid, saved);
    b.watcher.onTx(b.zcash.set(t.txid, 'confirmed', q.payByHeight + 1));
    await b.blocks(5);
    expect(b.classes()).toEqual(['LATE']);
    expect(b.chain.settles()).toHaveLength(0);
  });

  it('a payment that fails without ever being mined is ORPHANED and does not hold the order', async () => {
    const b = await bench();
    const q = await b.reserved();
    const t = b.zcash.add([{ memo: q.memo }], null);
    await b.ticks(1);
    expect(b.state(q)).toBe('PAYMENT_SEEN');
    b.watcher.onTx(b.zcash.set(t.txid, 'failed'));
    await b.ticks(1);
    expect([b.classes(), b.state(q)]).toEqual([['ORPHANED'], 'RESERVED']);
    b.zcash.tip = q.payByHeight + 3;
    b.chain.time = q.expiry + 10;
    await b.ticks();
    expect(b.state(q)).toBe('EXPIRED');
  });

  it('settles an orphaned payment that is mined again in time', async () => {
    const b = await bench();
    const q = await b.reserved();
    const t = b.zcash.add([{ memo: q.memo }], b.zcash.tip + 1);
    await b.blocks(1);
    b.watcher.onTx(b.zcash.set(t.txid, 'failed'));
    await b.blocks(1);
    b.watcher.onTx(b.zcash.set(t.txid, 'confirmed', b.zcash.tip + 1));
    await b.blocks(2);
    await b.ticks();
    expect(b.state(q)).toBe('SETTLED');
  });

  it('drops a signed settlement whose payment was undone before it reached the chain', async () => {
    const b = await bench();
    const q = await b.reserved();
    const t = b.zcash.add([{ memo: q.memo }], b.zcash.tip + 1);
    await b.ticks(1);
    b.chain.network = 'drop';
    await b.blocks(2);
    await b.ticks(3);
    expect(b.state(q)).toBe('SETTLE_SENT');
    b.watcher.onTx(b.zcash.set(t.txid, 'failed'));
    b.chain.network = 'ok';
    await b.blocks(3);
    expect(b.state(q)).toBe('RESERVED');
    expect(b.db.outbox('settler').map((r) => r.state)).toEqual(['abandoned']);
    b.watcher.onTx(b.zcash.set(t.txid, 'confirmed', b.zcash.tip + 1));
    await b.blocks(3);
    await b.ticks();
    expect(b.state(q)).toBe('SETTLED');
    expect(b.chain.settles()).toHaveLength(1);
  });

  it.each([[false, 'final'], [true, 'reorged_after_settle']] as const)('checks once at 100 confirmations (undone: %s)', async (undone, result) => {
    const b = await bench();
    const q = await b.reserved();
    const t = b.zcash.add([{ memo: q.memo }], b.zcash.tip + 1);
    await b.blocks(3);
    await b.ticks();
    if (undone) b.watcher.onTx(b.zcash.set(t.txid, 'failed'));
    b.zcash.tip = t.height + 98;
    await b.ticks(2);
    expect(b.db.settlement(q.orderId)!.finalCheck).toBeNull();
    await b.blocks(1);
    expect(b.db.settlement(q.orderId)!.finalCheck).toBe(result);
    expect(b.state(q)).toBe('SETTLED');
    expect(b.db.alarms()).toHaveLength(undone ? 1 : 0);
  });
});

describe('idempotence (DESIGN 9.4)', () => {
  it('T-W13 replaying every report after a restart writes nothing', async () => {
    const b = await bench();
    const q = await b.reserved();
    b.zcash.add([{ memo: q.memo }], b.zcash.tip + 1);
    b.zcash.add([{ memo: 'other' }], b.zcash.tip);
    await b.blocks(3);
    await b.ticks();
    expect(b.state(q)).toBe('SETTLED');
    const before = [b.db.changes(), b.db.payments(), b.db.settlements(), b.db.outbox()];
    await b.restart();
    for (const t of b.zcash.txs.values()) b.watcher.onTx(t);
    await b.ticks(5);
    expect([b.db.changes(), b.db.payments(), b.db.settlements(), b.db.outbox()]).toEqual(before);
  });

  it('T-W14 takes an order that is already settled on chain as done', async () => {
    const b = await bench();
    const q = await b.reserved();
    const note = { txid: txid(1), pool: 'ironwood' as const, index: 0 };
    b.chain.patchOrder(q.orderId, { status: 'Settled', paid: (await b.chain.encrypt(q.payout)).handle });
    b.chain.useNullifier(nullifierOf(DESK, { ...note, payKey: paymentKey(DESK_KEY, note) }));
    b.zcash.add([{ memo: q.memo }], b.zcash.tip + 1, note.txid);
    await b.blocks(10);
    expect(b.state(q)).toBe('SETTLED');
    expect(b.db.settlement(q.orderId)!.note).toEqual(note);
    expect(b.db.outbox('settler')).toEqual([]);
  });

  it('T-W14 takes a note the contract has already seen as used, without trying again', async () => {
    const b = await bench();
    const q = await b.reserved();
    const note = { txid: txid(1), pool: 'ironwood' as const, index: 0 };
    b.chain.useNullifier(nullifierOf(DESK, { ...note, payKey: paymentKey(DESK_KEY, note) }));
    b.zcash.add([{ memo: q.memo }], b.zcash.tip + 1, note.txid);
    await b.blocks(10);
    expect(b.classes()).toEqual(['DUPLICATE']);
    expect(b.db.outbox('settler')).toEqual([]);
    expect(b.events.filter((e) => e.event === 'payment-already-used')).toHaveLength(1);
  });

  it('a settlement that was given up but mined after all, between two reads, is still found', async () => {
    const b = await bench();
    const q = await b.reserved();
    const note = { txid: txid(1), pool: 'ironwood' as const, index: 0 };
    const nullifier = nullifierOf(DESK, { ...note, payKey: paymentKey(DESK_KEY, note) });
    const paymentUsed = b.chain.paymentUsed.bind(b.chain);
    b.chain.paymentUsed = async (n) => {
      const before = await paymentUsed(n);
      if (!before) await b.chain.broadcast((await b.chain.sign(SETTLER, { fn: 'settle', args: [q.orderId, nullifier] }, 0)).raw).catch(() => {});
      return before;
    };
    b.zcash.add([{ memo: q.memo }], b.zcash.tip + 1, note.txid);
    await b.blocks(4);
    await b.ticks();
    expect(b.state(q)).toBe('SETTLED');
    expect(b.db.settlement(q.orderId)!.note).toEqual(note);
    expect(b.chain.settles()).toHaveLength(1);
  });

  it('sends the same bytes again when the first broadcast was lost, or only its answer was', async () => {
    for (const network of ['drop', 'lose-reply'] as const) {
      const b = await bench();
      const q = await b.reserved();
      b.zcash.add([{ memo: q.memo }], b.zcash.tip + 1);
      b.chain.network = network;
      await b.blocks(3);
      b.chain.network = 'ok';
      await b.ticks();
      expect(b.state(q)).toBe('SETTLED');
      expect(new Set(b.chain.broadcasts).size).toBe(2); // one reserve, one settle
      expect(b.chain.settles()).toHaveLength(1);
    }
  });

  it('starts over when its nonce was used by another transaction', async () => {
    const b = await bench();
    const q = await b.reserved();
    const other = await b.reserved();
    b.zcash.add([{ memo: q.memo }], b.zcash.tip + 1);
    b.chain.network = 'drop';
    await b.blocks(3);
    b.chain.network = 'ok';
    const foreign = await b.chain.sign(SETTLER, { fn: 'settle', args: [other.orderId, `0x${'77'.repeat(32)}`] }, 0);
    await b.chain.broadcast(foreign.raw);
    await b.ticks(12);
    expect(b.db.outbox('settler').map((r) => r.state)).toEqual(['failed', 'done']);
    expect(b.state(q)).toBe('SETTLED');
    expect(b.chain.settles(q.orderId)).toHaveLength(1);
  });

  it('does not call a settlement done before its block is final', async () => {
    const b = await bench();
    const q = await b.reserved();
    b.zcash.add([{ memo: q.memo }], b.zcash.tip + 1);
    b.chain.finality = 1_000_000n;
    await b.blocks(3);
    await b.ticks();
    expect(b.chain.settles()).toHaveLength(1);
    expect([b.state(q), b.db.outbox('settler')[0]!.state]).toEqual(['SETTLE_SENT', 'signed']);
    expect(Watcher.opening(b.db, q.orderId)).toBeNull();
    b.chain.finality = 0n;
    await b.ticks();
    expect(b.state(q)).toBe('SETTLED');
    expect(b.chain.broadcasts).toHaveLength(2);
  });

  it('does not send while a dry run says the call would revert', async () => {
    const b = await bench();
    const q = await b.reserved();
    b.zcash.add([{ memo: q.memo }], b.zcash.tip + 1);
    b.chain.revertWith = '0xabcdef01';
    await b.blocks(6);
    expect(b.db.outbox('settler')).toEqual([]);
    b.chain.revertWith = null;
    await b.ticks();
    expect(b.state(q)).toBe('SETTLED');
  });
});

describe('a paid order that cannot be settled now', () => {
  const paidAndOverdue = async () => {
    const b = await bench();
    const q = await b.reserved();
    b.zcash.add([{ memo: q.memo }], b.zcash.tip + 1);
    return { b, q, overdue: async () => {
      b.chain.time = q.expiry + 7200;
      b.zcash.tip = q.payByHeight + 50;
      await b.ticks(10);
    } };
  };
  const expired = (b: Awaited<ReturnType<typeof bench>>) => b.chain.mined.filter((t) => t.fn === 'expire');

  it.each(['recipient', 'desk'])('the token blocks the %s: an alarm, no expiry, settled once it is unblocked', async (who) => {
    const { b, q, overdue } = await paidAndOverdue();
    const address = (who === 'recipient' ? q.recipient : DESK).toLowerCase();
    b.chain.blocked.add(address);
    await b.blocks(5);
    await overdue();
    expect(b.state(q)).toBe('CONFIRMED');
    expect(expired(b)).toEqual([]);
    expect(b.db.outbox('settler')).toEqual([]);
    expect(b.db.alarms()).toMatchObject([{ order_id: q.orderId, text: expect.stringContaining(`blocks the ${who}`) }]);
    await b.restart();
    await b.ticks(3);
    expect(b.db.alarms()).toHaveLength(1);
    b.chain.blocked.clear();
    await b.ticks();
    expect(b.state(q)).toBe('SETTLED');
  });

  it('a deny list that cannot be read counts as blocked', async () => {
    const { b, q, overdue } = await paidAndOverdue();
    b.chain.revertWith = '0x12345678';
    b.chain.unreadable = true;
    await b.blocks(5);
    await overdue();
    expect(b.state(q)).toBe('CONFIRMED');
    expect(b.db.alarms()[0]!.text).toContain('blocks the recipient');
    expect(expired(b)).toEqual([]);
  });

  it('a payment the contract already knows keeps its open order from expiring', async () => {
    const { b, q, overdue } = await paidAndOverdue();
    const note = { txid: txid(1), pool: 'ironwood' as const, index: 0 };
    b.chain.useNullifier(nullifierOf(DESK, { ...note, payKey: paymentKey(DESK_KEY, note) }));
    await b.blocks(4);
    await overdue();
    expect(b.state(q)).toBe('RESERVED');
    expect(expired(b)).toEqual([]);
    expect(b.db.alarms()).toHaveLength(1);
  });

  it('RateLimited: waits for the next clock hour, neither failed nor expired, no alarm', async () => {
    const b = await bench();
    b.chain.time = 1_800_000_000 - (1_800_000_000 % 3600) + 3000;
    b.chain.maxSettlesPerHour = 1;
    const [first, second] = [await b.reserved(), await b.reserved()];
    b.zcash.add([{ memo: first.memo }], b.zcash.tip + 1);
    await b.blocks(3);
    await b.ticks();
    b.zcash.add([{ memo: second.memo }], b.zcash.tip + 1);
    await b.blocks(4);
    let dryRuns = 0;
    const dryRun = b.chain.dryRun.bind(b.chain);
    b.chain.dryRun = async (...a) => (dryRuns++, dryRun(...a));
    b.zcash.tip = second.payByHeight + 50;
    await b.ticks(10);
    expect([b.state(first), b.state(second)]).toEqual(['SETTLED', 'CONFIRMED']);
    expect(dryRuns).toBe(0); // asked once before, then left alone for the rest of the hour
    expect(b.events.filter((e) => e.event === 'rate-limited')).toHaveLength(1);
    expect(b.db.outbox('settler').map((r) => r.state)).toEqual(['done']);

    b.chain.time = second.expiry + 7200; // the next hour, and long past the expiry
    await b.ticks();
    expect(b.state(second)).toBe('SETTLED');
    expect(expired(b)).toEqual([]);
    expect(b.db.alarms()).toEqual([]);
  });
});

describe('a relayer that does not answer', () => {
  /** Two paid orders; the receipt of the first cannot be read, in the given way. */
  const setup = async (outage: (h: string) => Promise<bigint>) => {
    const b = await bench(':memory:', { decryptTimeoutMs: 60_000 });
    const [first, second] = [await b.reserved(), await b.reserved()];
    const decrypt = b.chain.decrypt.bind(b.chain);
    b.chain.decrypt = outage;
    return { b, first, second, repair: () => (b.chain.decrypt = decrypt) };
  };

  it.each([
    ['hangs', () => new Promise<bigint>(() => {})],
    ['refuses', () => Promise.reject(new Error('relayer: 503'))],
  ])('%s: orders go on settling and expiring, and no pass waits', async (_, outage) => {
    const { b, first, second } = await setup(outage);
    b.zcash.add([{ memo: first.memo }], b.zcash.tip + 1);
    const passes = async (n: number, blocks = 0) => {
      for (let i = 0; i < n; i++) {
        if (i < blocks) b.zcash.tip++;
        await b.watcher.tick(); // not b.tick(), which waits for the receipts
      }
    };
    const started = performance.now();
    await passes(12, 3);
    expect(b.db.settlement(first.orderId)).toMatchObject({ onChain: true, paid: null });
    b.zcash.add([{ memo: second.memo }], b.zcash.tip + 1);
    await passes(12, 3);
    expect(b.db.settlement(second.orderId)).toMatchObject({ onChain: true, paid: null });
    expect(b.chain.settles()).toHaveLength(2);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it('reads the receipts once it is back, and asks less and less often until then', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      let asked = 0;
      const { b, first, repair } = await setup(() => (asked++, Promise.reject(new Error('relayer: 503'))));
      const w = await b.newWatcher(b.db, { receiptRetryMs: 1000 });
      const pass = async () => (await w.tick(), await w.idle());
      b.zcash.add([{ memo: first.memo }], b.zcash.tip + 1);
      b.zcash.tip += 2;
      for (let i = 0; i < 1200; i++) {
        await pass();
        vi.setSystemTime(Date.now() + 1000);
      }
      expect(b.state(first)).toBe('SETTLE_SENT');
      expect(asked).toBeGreaterThan(20); // 20 minutes: at least once a minute
      expect(asked).toBeLessThan(30);
      expect(b.events.filter((e) => e.event === 'paid-not-readable')).toHaveLength(1);
      repair();
      vi.setSystemTime(Date.now() + 60_000);
      await pass();
      expect(b.state(first)).toBe('SETTLED');
      expect(b.db.settlement(first.orderId)!.paid).toBe(first.payout);
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives up a question that hangs and asks again', async () => {
    let asked = 0;
    const { b, first, repair } = await setup(() => (asked++, new Promise(() => {})));
    const w = await b.newWatcher(b.db, { decryptTimeoutMs: 5 });
    b.zcash.add([{ memo: first.memo }], b.zcash.tip + 1);
    b.zcash.tip += 2;
    for (let i = 0; i < 8; i++) {
      await w.tick();
      await w.idle();
    }
    expect(asked).toBeGreaterThan(1);
    repair();
    await w.tick();
    await w.idle();
    expect(b.state(first)).toBe('SETTLED');
  });

  it('an answer that arrives in the middle of a pass is recorded once', async () => {
    let answer = (_: bigint) => {};
    let asked = 0;
    const { b, first } = await setup(() => (asked++, new Promise((r) => (answer = r))));
    b.zcash.add([{ memo: first.memo }], b.zcash.tip + 1);
    b.zcash.tip += 2;
    for (let i = 0; i < 8; i++) await b.watcher.tick();
    await new Promise((r) => setTimeout(r, 0));
    const list = b.zcash.list.bind(b.zcash);
    b.zcash.list = async () => {
      b.zcash.list = list;
      answer(first.payout - 1n);
      await new Promise((r) => setTimeout(r, 0));
      return list();
    };
    b.zcash.tip++;
    await b.watcher.tick(); // the answer waits for the next pass, and this one asks again
    await new Promise((r) => setTimeout(r, 0));
    answer(first.payout - 1n);
    await b.watcher.idle();
    await b.watcher.tick();
    expect(asked).toBe(2);
    expect(b.state(first)).toBe('UNDERPAID');
    expect(b.db.alarms()).toHaveLength(1);
  });

  it('an answer that arrives after stop() is not written', async () => {
    let answer = (_: bigint) => {};
    const { b, first } = await setup(() => new Promise((r) => (answer = r)));
    b.zcash.add([{ memo: first.memo }], b.zcash.tip + 1);
    b.zcash.tip += 2;
    for (let i = 0; i < 8; i++) await b.watcher.tick();
    await new Promise((r) => setTimeout(r, 0));
    b.watcher.stop();
    answer(first.payout);
    await b.watcher.idle();
    expect(b.db.settlement(first.orderId)!.paid).toBeNull();
  });
});

describe('an order whose quote process stopped in RESERVE_SENT', () => {
  /** The reservation is mined; the process that sent it is gone before it saw that. */
  const orphan = async (over: { free?: bigint } = {}) => {
    const b = await bench();
    if (over.free !== undefined) b.chain.free = over.free;
    const q = await b.quoted();
    const receipt = b.chain.receipt.bind(b.chain);
    b.chain.receipt = async () => {
      throw new Error('the process is gone');
    };
    await expect(b.quotes.reserve(q.orderId)).rejects.toThrow('gone');
    b.chain.receipt = receipt;
    expect([b.state(q), (await b.chain.order(q.orderId)).status]).toEqual(['RESERVE_SENT', 'Reserved']);
    const overdue = () => {
      b.zcash.tip = Math.max(b.zcash.tip, q.payByHeight + 3);
      b.chain.time = q.expiry + 10;
    };
    return { b, q, overdue };
  };

  it('the watcher expires it when its time is over, not before', async () => {
    const { b, q, overdue } = await orphan();
    const free = b.chain.free;
    await b.blocks(3);
    expect(b.state(q)).toBe('RESERVE_SENT');
    overdue();
    await b.ticks();
    expect([b.state(q), b.chain.free]).toEqual(['EXPIRED', free + q.payout]);
    // The quote service comes back later: it must not bring the order back to life.
    await (await b.newQuotes()).resume();
    expect(b.state(q)).toBe('EXPIRED');
    expect(b.db.outbox('reserver').map((r) => r.state)).toEqual(['done']);
  });

  it('a lock that is read too late does not bring an expired order back', async () => {
    const { b, q, overdue } = await orphan();
    const decrypt = b.chain.decrypt.bind(b.chain);
    let release = () => {};
    b.chain.decrypt = async (...args) => {
      await new Promise<void>((r) => (release = r));
      return decrypt(...args);
    };
    const reading = b.quotes.resume();
    while (b.db.openOutbox('reserver')) await new Promise((r) => setTimeout(r, 1));
    await new Promise((r) => setTimeout(r, 5));
    overdue();
    await b.ticks();
    expect(b.state(q)).toBe('EXPIRED');
    release();
    await reading;
    expect(b.state(q)).toBe('EXPIRED');
  });

  it('a restarted quote service finishes it, and it settles', async () => {
    const { b, q } = await orphan();
    b.zcash.add([{ memo: q.memo }], b.zcash.tip + 1); // the taker can check the lock without the desk
    await b.blocks(5);
    expect(b.chain.settles()).toEqual([]);
    await (await b.newQuotes()).resume();
    expect(b.state(q)).toBe('RESERVED');
    await b.ticks();
    expect(b.state(q)).toBe('SETTLED');
  });

  it('is not expired once it was paid; a person is told', async () => {
    const { b, q, overdue } = await orphan();
    b.zcash.add([{ memo: q.memo }], b.zcash.tip + 1);
    await b.blocks(4);
    overdue();
    await b.ticks();
    expect(b.state(q)).toBe('RESERVE_SENT');
    expect(b.db.outbox('settler')).toEqual([]);
    expect(b.db.alarms()).toMatchObject([{ order_id: q.orderId, text: expect.stringContaining('quote service') }]);
    await (await b.newQuotes()).resume();
    await b.ticks();
    expect(b.state(q)).toBe('SETTLED');
  });

  it('a reservation that never reached the chain is left alone', async () => {
    const b = await bench();
    const q = await b.quoted();
    b.chain.network = 'drop';
    b.chain.receipt = async () => {
      throw new Error('the process is gone');
    };
    await expect(b.quotes.reserve(q.orderId)).rejects.toThrow('gone');
    b.zcash.tip = q.payByHeight + 3;
    b.chain.time = q.expiry + 10;
    await b.ticks();
    expect([b.state(q), b.db.outbox('settler')]).toEqual(['RESERVE_SENT', []]);
  });

  it('an expiry of it that fails leaves it where it was', async () => {
    const { b, q, overdue } = await orphan();
    overdue();
    b.chain.network = 'drop';
    await b.ticks(1);
    expect(b.state(q)).toBe('EXPIRE_SENT');
    b.chain.network = 'ok';
    b.chain.time = q.expiry - 100; // so that it is not sent again at once
    await b.chain.broadcast((await b.chain.sign(SETTLER, { fn: 'settle', args: [`0x${txid(8)}`, `0x${txid(9)}`] }, 0)).raw); // takes its nonce
    await b.ticks();
    expect(b.db.outbox('settler').map((r) => r.state)).toEqual(['failed']);
    expect(b.state(q)).toBe('RESERVE_SENT');
    await b.quotes.resume();
    expect(b.state(q)).toBe('RESERVED');
  });
});

describe('a reservation that was written off (H3)', () => {
  beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'] }));
  afterEach(() => void vi.useRealTimers());
  const pass = (seconds: number) => void vi.setSystemTime(Date.now() + seconds * 1000);
  /** Runs `f` while the clock moves on by itself, a millisecond at a time. */
  const running = async <T>(f: () => Promise<T>): Promise<T> => {
    const clock = setInterval(() => vi.setSystemTime(Date.now() + 1), 0);
    return f().finally(() => clearInterval(clock));
  };
  const release = async (b: Awaited<ReturnType<typeof bench>>, q: { expiry: number; payByHeight: number }) => {
    b.zcash.tip = Math.max(b.zcash.tip, q.payByHeight + 3);
    b.chain.time = q.expiry + 10;
    await b.ticks();
  };

  it('is never written off while it may be on chain: a lagging node costs time, not the lock', async () => {
    const b = await bench(':memory:', { lostAfterMs: 30_000, reserveTimeoutMs: 20 });
    const q = await b.quoted();
    b.chain.finality = 1_000_000n;
    const receipt = b.chain.receipt.bind(b.chain);
    b.chain.receipt = async () => null; // mined, but this node does not say so
    await expect(running(() => b.quotes.reserve(q.orderId))).rejects.toThrow('not final yet');
    for (let i = 0; i < 5; i++) {
      pass(60);
      await running(() => b.quotes.resume());
      expect(b.state(q)).toBe('RESERVE_SENT');
    }
    b.chain.receipt = receipt;
    b.chain.finality = 0n;
    await running(() => b.quotes.resume());
    expect(b.state(q)).toBe('RESERVED');
  });

  it('reverted: failed, and forgotten only once it could not be mined any more', async () => {
    const b = await bench();
    const q = await b.quoted();
    b.chain.revertWith = 'BadParams';
    expect(await b.quotes.reserve(q.orderId)).toBe('RESERVE_FAILED');
    b.chain.revertWith = null;
    b.chain.time = q.expiry - MIN_LOCK_SECONDS + 1; // the final block is two seconds older
    await b.ticks(2);
    expect(b.db.unsweptFailures()).toEqual([q.orderId]);
    b.chain.time++;
    await b.ticks(2);
    expect(b.db.unsweptFailures()).toEqual([]);
    expect(b.state(q)).toBe('RESERVE_FAILED');
  });

  /** A reservation the network neither mines nor refuses, until it is parked. */
  const parked = async () => {
    const b = await bench(':memory:', { reserveTimeoutMs: 20 });
    const q = await b.quoted();
    b.chain.minPrice = 10n * MAX_GAS_PRICE;
    await expect(running(() => b.quotes.reserve(q.orderId))).rejects.toThrow('not final yet');
    pass(598);
    await running(() => b.quotes.resume());
    expect([b.state(q), b.db.alarms().filter((a) => a.text.includes('given up'))]).toEqual(['RESERVE_SENT', []]);
    pass(2);
    await running(() => b.quotes.resume());
    expect(b.state(q)).toBe('RESERVE_FAILED');
    expect(b.db.outbox('reserver')).toMatchObject([{ state: 'abandoned' }]);
    expect(b.db.alarms().at(-1)).toMatchObject({ order_id: q.orderId, text: expect.stringContaining('given up') });
    return { b, q };
  };

  it('parked after ten minutes: the queue goes on with the same nonce at a price that takes its place', async () => {
    const { b, q } = await parked();
    const next = await b.quoted();
    b.chain.minPrice = b.chain.price; // the producers take everything again, and ours is dearer than what waits
    expect(await b.quotes.reserve(next.orderId)).toBe('RESERVED');
    const [old, now] = b.db.outbox('reserver');
    expect([old!.nonce, now!.nonce]).toEqual([0, 0]);
    expect(b.chain.broadcasts.filter((h) => h === now!.hash)).toHaveLength(1); // taken at once
    expect(b.chain.mined).toHaveLength(1);
    await release(b, q);
    expect([b.state(q), b.db.unsweptFailures()]).toEqual(['RESERVE_FAILED', []]);
    expect(b.state(next)).toBe('EXPIRED');
  });

  it('a parked one that is mined after all is found, and its lock released', async () => {
    const { b, q } = await parked();
    const free = b.chain.free;
    b.chain.minPrice = 0n;
    b.chain.mine();
    expect(b.chain.free).toBe(free - q.payout);
    await b.ticks(2);
    expect(b.state(q)).toBe('RESERVE_SENT');
    await running(() => b.quotes.resume());
    expect(b.state(q)).toBe('RESERVED');
    await release(b, q);
    expect([b.state(q), b.chain.free]).toEqual(['EXPIRED', free]);
  });

  it('is found by the watcher alone, and can still settle', async () => {
    const { b, q } = await parked();
    b.chain.minPrice = 0n;
    b.chain.mine();
    b.zcash.add([{ memo: q.memo }], b.zcash.tip + 1);
    await b.blocks(4);
    await running(() => b.quotes.resume());
    await b.ticks();
    expect(b.state(q)).toBe('SETTLED');
  });

  it('the older one is mined while a new one waits on the same nonce: each ends truthfully', async () => {
    const { b, q } = await parked();
    const next = await b.quoted();
    const broadcast = b.chain.broadcast.bind(b.chain);
    b.chain.broadcast = async () => {}; // taken, and lost on the way
    await expect(running(() => b.quotes.reserve(next.orderId))).rejects.toThrow('not final yet');
    b.chain.minPrice = 0n;
    b.chain.mine(); // the parked one
    b.chain.broadcast = broadcast;
    pass(1);
    await running(() => b.quotes.resume());
    expect([b.state(next), b.state(q)]).toEqual(['RESERVE_FAILED', 'RESERVE_FAILED']);
    await b.ticks(2);
    await running(() => b.quotes.resume());
    expect([b.state(next), b.state(q)]).toEqual(['RESERVE_FAILED', 'RESERVED']);
    const last = await b.quoted();
    expect(await b.quotes.reserve(last.orderId)).toBe('RESERVED');
    expect(b.db.outbox('reserver').map((r) => r.nonce)).toEqual([0, 0, 1]);
  });

  it('a settlement is never parked: it is owed', async () => {
    const b = await bench();
    const q = await b.reserved();
    b.zcash.add([{ memo: q.memo }], b.zcash.tip + 1);
    b.chain.minPrice = 10n * MAX_GAS_PRICE;
    await b.blocks(3);
    for (let i = 0; i < 30; i++) {
      pass(60);
      await b.ticks(1);
    }
    expect([b.state(q), b.db.outbox('settler').map((r) => r.state)]).toEqual(['SETTLE_SENT', ['signed']]);
  });

  it('a call that cannot have its turn in time says so, and its order stays as it was', async () => {
    const { b } = await parked();
    const [one, two] = [await b.quoted(), await b.quoted()];
    b.chain.network = 'hold';
    const [first, second] = await running(() => Promise.allSettled([b.quotes.reserve(one.orderId), b.quotes.reserve(two.orderId)]));
    expect(first).toMatchObject({ status: 'rejected', reason: { message: expect.stringContaining('not final yet') } });
    expect(second).toMatchObject({ status: 'rejected', reason: { message: expect.stringContaining('busy') } });
    expect([b.state(one), b.state(two)]).toEqual(['RESERVE_SENT', 'QUOTED']);
    // Its turn has come, but the transaction of the other order is still open.
    await expect(running(() => b.quotes.reserve(two.orderId))).rejects.toThrow('busy');
    expect(b.state(two)).toBe('QUOTED');
  });

  it('an old transaction found at start is followed for a minute before it is parked', async () => {
    const b = await bench(':memory:', { reserveTimeoutMs: 20 });
    const q = await b.quoted();
    b.chain.network = 'drop';
    await expect(running(() => b.quotes.reserve(q.orderId))).rejects.toThrow('not final yet');
    pass(3600);
    const later = await b.newQuotes();
    await running(() => later.resume());
    expect(b.state(q)).toBe('RESERVE_SENT');
    b.chain.network = 'ok';
    await running(() => later.resume());
    expect(b.state(q)).toBe('RESERVED');
  });

  it('a failure that comes late does not reopen an order that ended otherwise', async () => {
    const b = await bench(':memory:', { reserveTimeoutMs: 20 });
    const q = await b.quoted();
    b.chain.network = 'drop';
    await expect(running(() => b.quotes.reserve(q.orderId))).rejects.toThrow('not final yet');
    b.db.write('test', () => b.db.setState(q.orderId, 'EXPIRED'));
    b.chain.network = 'ok';
    b.chain.revertWith = 'BadParams';
    await running(() => b.quotes.resume());
    expect([b.state(q), b.db.outbox('reserver')[0]!.state]).toEqual(['EXPIRED', 'failed']);
  });

  it('a lock above the quote is not RESERVED either', async () => {
    const b = await bench();
    const q = await b.quoted();
    b.chain.decrypt = async () => q.payout + 1n;
    expect(await b.quotes.reserve(q.orderId)).toBe('NO_INVENTORY');
    expect(b.db.alarms()).toMatchObject([{ text: expect.stringContaining('neither zero nor') }]);
  });
});

describe('expiry (DESIGN 9.6)', () => {
  const late = async (b: Awaited<ReturnType<typeof bench>>, q: { expiry: number }) => void (b.chain.time = q.expiry + 10);

  it('goes by the time of a final block, not of the newest one', async () => {
    const b = await bench();
    const q = await b.reserved();
    b.zcash.tip = q.payByHeight + 3;
    b.chain.time = q.expiry + 2; // the final block is two seconds older
    await b.ticks(3);
    expect([b.state(q), b.db.outbox('settler')]).toEqual(['RESERVED', []]);
    b.chain.time++;
    await b.ticks();
    expect(b.state(q)).toBe('EXPIRED');
  });

  it('is not sent while a dry run says it would revert', async () => {
    const b = await bench();
    const q = await b.reserved();
    b.zcash.tip = q.payByHeight + 3;
    await late(b, q);
    b.chain.revertWith = '0xabcdef01';
    await b.ticks();
    expect([b.state(q), b.db.outbox('settler')]).toEqual(['RESERVED', []]);
    b.chain.revertWith = null;
    await b.ticks();
    expect(b.state(q)).toBe('EXPIRED');
  });

  it('T-W16 expires an unpaid order only after its time and a complete scan of the pay window', async () => {
    const b = await bench();
    const q = await b.reserved();
    b.zcash.tip = q.payByHeight + 2;
    await late(b, q);
    await b.ticks(3);
    expect(b.state(q)).toBe('RESERVED'); // one block short of payByHeight + minConf
    b.zcash.complete = false;
    await b.blocks(5);
    expect(b.state(q)).toBe('RESERVED');
    b.zcash.complete = true;
    b.chain.time = q.expiry;
    await b.ticks(3);
    expect(b.state(q)).toBe('RESERVED');
    const free = b.chain.free;
    await late(b, q);
    await b.ticks();
    expect(b.state(q)).toBe('EXPIRED');
    expect(b.chain.free).toBe(free + q.payout);
    expect(b.chain.mined.filter((t) => t.fn === 'expire')).toHaveLength(1);
  });

  it('T-W16 does not expire while a payment waits to be mined or confirmed', async () => {
    const b = await bench();
    const q = await b.reserved();
    const t = b.zcash.add([{ memo: q.memo }], null);
    b.zcash.tip = q.payByHeight + 3;
    await late(b, q);
    await b.ticks(5);
    expect(b.state(q)).toBe('PAYMENT_SEEN');
    b.zcash.txs.set(t.txid, { ...t, status: 'confirmed', height: q.payByHeight, block_hash: b.zcash.hashAt(q.payByHeight) });
    b.zcash.serverLag = 5; // confirmed for the wallet, not yet for the server
    await b.blocks(3);
    expect(b.state(q)).toBe('CONFIRMED');
    b.zcash.serverLag = 0;
    await b.ticks();
    expect(b.state(q)).toBe('SETTLED');
  });

  it('expires an order with only short or late payments, and one without inventory', async () => {
    const b = await bench();
    const q = await b.reserved();
    b.chain.free = 0n;
    const none = await b.quoted();
    await b.quotes.reserve(none.orderId);
    b.zcash.add([{ memo: q.memo, zat: 1 }], b.zcash.tip + 1);
    b.zcash.add([{ memo: q.memo }], q.payByHeight + 1);
    b.zcash.tip = q.payByHeight + 3;
    await late(b, q);
    await b.ticks(12);
    expect([b.state(q), b.state(none)]).toEqual(['EXPIRED', 'EXPIRED']);
  });

  it('a payment that arrives after the order expired on chain is UNFILLABLE', async () => {
    const b = await bench();
    const q = await b.reserved();
    b.chain.patchOrder(q.orderId, { status: 'Expired' });
    b.zcash.add([{ memo: q.memo }], b.zcash.tip + 1);
    await b.blocks(6);
    expect(b.state(q)).toBe('EXPIRED');
    expect(b.classes()).toEqual(['UNFILLABLE']);
  });
});

describe('start-up (T-W17)', () => {
  it('a watcher that has just started counts as working until its passes have had their time', async () => {
    const b = await bench();
    const began = Date.now();
    (await b.newWatcher()).publish();
    expect(b.db.watcherReport()!.passedAtMs).toBeGreaterThanOrEqual(began);
  });
  it('refuses a wallet that can spend', async () => {
    const b = await bench();
    b.zcash.info = { ...b.zcash.info, has_spend_key: true };
    await expect(b.newWatcher()).rejects.toThrow('spending key');
  });
  it('refuses two roles on one address, and a key that is not the settler', async () => {
    const b = await bench();
    b.chain.over = { settler: OWNER.address };
    await expect(b.newWatcher()).rejects.toThrow('share one address');
    b.chain.over = { settler: RESERVER.address, reserver: SETTLER.address };
    await expect(b.newWatcher()).rejects.toThrow('not the desk settler');
  });
  it('refuses a database of another desk', async () => {
    const b = await bench();
    const db = new DeskDb(':memory:');
    db.bindDesk('0x0000000000000000000000000000000000000001');
    await expect(b.newWatcher(db)).rejects.toThrow('belongs to desk');
  });
});
