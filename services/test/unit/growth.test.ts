// A pass reads what is open, not every order there ever was. What it decides must be the same as if it read everything.
import { randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { orderIdInMemo } from '../../src/core/quote.ts';
import type { DeskDb } from '../../src/desk/db.ts';
import { judge } from '../../src/desk/matching.ts';
import { bench } from '../support/bench.ts';

/** The class of every note as a look at the whole database gives it. */
function judgedInFull(db: DeskDb): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  const all = db.payments();
  const key = (p: { txid: string; index: number }) => `${p.txid}/${p.index}`;
  const orders = new Map(db.orders().map((o) => [o.orderId, o]));
  for (const p of all) if (!orders.has(orderIdInMemo(p.memo)!)) out[key(p)] = p.orphaned ? 'ORPHANED' : 'UNMATCHED';
  for (const o of orders.values()) {
    const s = db.settlement(o.orderId);
    for (const [p, c] of judge(o, all.filter((x) => orderIdInMemo(x.memo) === o.orderId), s !== null, s?.note ?? null).classes) out[key(p)] = c;
  }
  return out;
}
const stored = (db: DeskDb) => Object.fromEntries(db.payments().map((p) => [`${p.txid}/${p.index}`, p.class]));

/** Numbers that are the same in every run of the test. */
function dice(seed: number) {
  let x = seed * 2654435761;
  return (n: number) => {
    x = (Math.imul(x ^ (x >>> 15), 2246822519) + 1013904223) >>> 0;
    return x % n;
  };
}

describe('a pass over what is open', () => {
  it.each(Array.from({ length: 24 }, (_, i) => i + 1))('judges every note as a pass over everything would: random story %i', async (seed) => {
    const b = await bench();
    const roll = dice(seed);
    const quotes: Awaited<ReturnType<typeof b.quoted>>[] = [];
    const pick = <T>(a: T[]): T | undefined => a[roll(a.length || 1)];
    for (let step = 0; step < 45; step++) {
      const q = pick(quotes);
      const t = pick([...b.zcash.txs.values()]);
      const note = () => {
        const memo = !q || roll(6) === 0 ? pick([null, 'hello', `CR1:${randomBytes(32).toString('hex')}`])! : roll(4) === 0 ? `cr1:${q.memo.slice(4).toUpperCase()}\0\0` : q.memo;
        return { memo, zat: pick([20_000, 20_000, 20_000, 19_999, 20_500])! };
      };
      const what = pick([
        () => void 0,
        async () => quotes.push(await b.reserved().catch(() => b.quoted())),
        async () => quotes.push(await b.quoted()),
        () => b.zcash.add([note()], roll(2) ? null : b.zcash.tip + 1),
        () => b.zcash.add([note(), note()], b.zcash.tip + 1),
        () => t && b.zcash.set(t.txid, 'confirmed', b.zcash.tip + 1),
        () => t && b.zcash.set(t.txid, pick(['mempool', 'failed'] as const)!),
        () => t && (b.zcash.txs.delete(t.txid), b.watcher.onGone(t.txid)),
        () => t && (b.zcash.txs.delete(t.txid), b.zcash.tip++), // only the list tells
        () => void (b.zcash.tip += 1 + roll(3)),
        () => {
          b.chain.time += 3 * 3600;
          b.zcash.tip += 150;
        },
        // What the quote process writes on its own.
        () => q && b.state(q) === 'QUOTED' && b.db.write('x', () => b.db.setState(q.orderId, 'RESERVE_FAILED')),
        () => q && b.state(q) === 'RESERVED' && b.db.write('x', () => b.db.setState(q.orderId, 'NO_INVENTORY')),
        () => b.restart(),
      ])!;
      await what();
      for (const x of b.zcash.txs.values()) b.watcher.onTx(structuredClone(x));
      await b.ticks(5);
      expect(stored(b.db), `step ${step}`).toEqual(judgedInFull(b.db));
    }
  });

  it('an order that closes by itself is judged once more', async () => {
    const b = await bench();
    const q = await b.reserved();
    b.zcash.add([{ memo: q.memo }], b.zcash.tip + 1);
    await b.tick();
    expect(b.classes()).toEqual(['EXACT']);
    b.chain.patchOrder(q.orderId, { status: 'Expired' });
    await b.blocks(2);
    await b.ticks(2);
    expect([b.state(q), ...b.classes()]).toEqual(['EXPIRED', 'UNFILLABLE']);
  });
  it('a note that was recorded, but not judged before the process died, is judged by the next one, also for a finished order', async () => {
    const b = await bench();
    const q = await b.reserved();
    b.zcash.add([{ memo: q.memo }], b.zcash.tip + 1);
    await b.blocks(2);
    await b.ticks();
    expect(b.state(q)).toBe('SETTLED');
    const second = b.zcash.add([{ memo: q.memo }], b.zcash.tip + 1);
    b.watcher.onTx(structuredClone(second)); // recorded at once
    expect(b.classes()).toEqual(['EXACT', null]);
    await b.restart();
    await b.tick();
    expect(b.classes()).toEqual(['EXACT', 'DUPLICATE']);
  });

  it('after the first pass of a process no table is read as a whole, however many orders are finished', async () => {
    const b = await bench();
    const done = await b.reserved();
    b.zcash.add([{ memo: done.memo }], b.zcash.tip + 1);
    await b.blocks(2);
    await b.ticks();
    expect(b.state(done)).toBe('SETTLED');
    const all = (['orders', 'payments', 'settlements', 'outbox', 'alarms'] as const).map((k) => vi.spyOn(b.db, k));
    const texts = new Set<string>();
    const prepare = b.db.sql.prepare.bind(b.db.sql);
    vi.spyOn(b.db.sql, 'prepare').mockImplementation((sql) => (texts.add(sql), prepare(sql)));
    // Another order from its reservation to its release, one that expires, and an alarm.
    const [q] = [await b.reserved(), await b.reserved()];
    b.zcash.add([{ memo: q.memo }], b.zcash.tip + 1);
    await b.blocks(2);
    await b.ticks();
    expect(b.state(q)).toBe('SETTLED');
    b.zcash.tip += 200;
    b.chain.time += 6 * 3600;
    await b.ticks();
    b.db.alarmOnce(q.orderId, 'x');
    for (const spy of all) expect(spy, spy.getMockName()).not.toHaveBeenCalled();
    const plans = [...texts].filter((t) => /^SELECT .*\bFROM (orders|payments|settlements|outbox|alarms)\b/.test(t)).map((t) => {
      const plan = prepare(`EXPLAIN QUERY PLAN ${t}`).all(...Array<string>((t.match(/\?/g) ?? []).length).fill('x')) as { detail: string }[];
      return [t, plan.map((p) => p.detail).filter((d) => /^SCAN (?!.*USING (COVERING )?INDEX (settlements_un|payments_no))/.test(d))] as const;
    });
    expect(plans.length).toBeGreaterThan(8);
    // Once per Zcash block the wallet hands over its whole list, and what is recorded is compared with it.
    expect(plans.filter(([, scans]) => scans.length).map(([t]) => t)).toEqual(["SELECT DISTINCT txid FROM payments WHERE status<>'gone'"]);
  });
});

it('alarmOnce says each thing once for each order: another trouble of the same order is a new alarm', async () => {
  const b = await bench();
  const [one, two] = [(await b.quoted()).orderId, (await b.quoted()).orderId];
  expect([b.db.alarmOnce(one, 'no gas'), b.db.alarmOnce(one, 'no gas'), b.db.alarmOnce(one, 'stuck'), b.db.alarmOnce(two, 'no gas')]).toEqual([true, false, true, true]);
  expect(b.db.alarms().map((a) => [a.order_id, a.text])).toEqual([[one, 'no gas'], [one, 'stuck'], [two, 'no gas']]);
});
