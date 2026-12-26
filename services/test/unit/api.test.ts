// cr-api over the fakes: DESIGN-G2 sections 6, 7 and 8. Tests H7 and T-A2; the endpoints over the simulated chain are in test/sim.
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Hex, sha256 } from 'viem';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { EVENT_CODES, type RunView } from '../../../protocol/api.ts';
import { PUBLISHED_CHECKER, PUBLISHED_CHECKERS } from '../../../protocol/constants.ts';
import { WatchedFhe } from '../../src/api/relayer.ts';
import { DeskDb } from '../../src/desk/db.ts';
import { apiBench, type ApiBench, START, visitor, type Visitor } from '../support/api.ts';
import { account } from '../support/fakes.ts';

afterEach(() => void vi.useRealTimers());
const real = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** `n` seconds of cr-api alone, whose work goes on beside the passes: go() waits for it. */
async function beside(t: ApiBench, n: number, each: (s: number) => void = () => {}) {
  for (let s = 1; s <= n; s++) {
    t.skip(1000);
    each(s);
    await t.api.pass();
    await real(3);
  }
}

/** From the click to the release, as the page does it. */
async function runThrough(t: ApiBench, v = visitor()) {
  const { id, status } = t.create(v);
  expect(status).toBe(201);
  await t.until(id, 'RESERVED');
  expect(t.api.pay(id, v.secret).status).toBe(202);
  await t.until(id, 'PAID');
  await t.go(2); // the watcher sees it in the mempool
  t.mine(id);
  await t.until(id, 'SETTLED');
  return { id, v };
}

describe('a run', () => {
  it('goes from the click to the release, with every step in order and once', async () => {
    const t = await apiBench();
    const { id, v } = await runThrough(t);
    expect(t.codes(id)).toEqual(['admitted', 'quoted', 'reserve_sent', 'reserve_final', 'pay_accepted', 'pay_broadcast', 'seen_mempool', 'mined', 'confirmation', 'confirmation', 'settle_sent', 'settle_final', 'done']);
    const mine = t.view(id, v);
    expect(mine.events.map((e) => e.seq)).toEqual(mine.events.map((_, i) => i + 1));
    const h = mine.payment!.height!;
    expect(mine.events.filter((e) => e.data).map((e) => e.data)).toEqual([{ height: h }, { height: h + 1, n: 2 }, { height: h + 2, n: 3 }]);
    expect(mine).toMatchObject({ state: 'SETTLED', reserve: { final: true }, settle: { final: true, dripFailed: false }, payment: { confirmations: 3 }, signedQuote: { quote: { zatoshi: '30000' } } });
    expect([Number(mine.reserve!.block), Number(mine.settle!.block)].every((n) => n > 0)).toBe(true);
    expect(mine.problem).toBeUndefined();
    expect(mine.opening!.payKey).toBe(t.db.settlement(mine.orderId!)!.payKey);
    expect([t.payer.requests.length, t.chain.settles().length]).toEqual([1, 1]);
    expect(t.view(id, v, 11).events.map((e) => e.seq)).toEqual([12, 13]);
    expect(t.view(id, v, 13)).toMatchObject({ seq: 13, events: [] });
    const s = t.status();
    expect(s.lastRun!.finishedAt).toBeGreaterThan(START);
    expect(s.recent).toMatchObject({ finished: 1, medianSeconds: s.lastRun!.seconds, runs: [{ runId: id, txid: mine.payment!.txid }] });
  });

  it('paid from the visitor\'s own wallet', async () => {
    const t = await apiBench();
    const v = visitor({ mode: 'own', zatoshi: '20000', wantsGas: false });
    const { id } = t.create(v);
    await t.until(id, 'RESERVED');
    expect(t.api.pay(id, v.secret).status).toBe(409);
    const { quote } = t.view(id, v).signedQuote!;
    t.zcash.add([{ memo: quote.memo, zat: 20_000 }], null, quote.orderId.slice(2));
    await t.until(id, 'PAID');
    t.mine(id);
    await t.until(id, 'SETTLED');
    expect([t.payer.requests.length, t.view(id, v).payment!.confirmations]).toEqual([0, 3]);
  });

  it('the same start again is the same run; with other terms it is refused', async () => {
    const t = await apiBench();
    const v = visitor();
    const first = t.create(v);
    expect(t.create(v)).toMatchObject({ status: 200, id: first.id });
    expect(t.create({ ...v, body: { ...v.body, recipient: v.body.recipient.toLowerCase() as never } })).toMatchObject({ status: 200, id: first.id });
    for (const over of [{ zatoshi: '30001' }, { runSecretHash: visitor().body.runSecretHash }, { mode: 'own' as const }, { wantsGas: false }, { checker: account(9).address }]) {
      expect(t.create({ ...v, body: { ...v.body, ...over } }).status).toBe(400);
    }
    await t.until(first.id, 'RESERVED');
    expect(t.create(v)).toMatchObject({ status: 200, id: first.id });
    expect(t.db.orders()).toHaveLength(1);
  });

  it('pay: only with the secret, only once the lock is there, and as often as the browser likes', async () => {
    const t = await apiBench();
    const v = visitor();
    const { id } = t.create(v);
    expect(t.api.pay(id, v.secret).status).toBe(409);
    await t.until(id, 'RESERVED');
    for (const s of [null, visitor().secret, v.body.runSecretHash, 'x']) expect(t.api.pay(id, s).status).toBe(404);
    expect(t.api.pay('0'.repeat(32), v.secret).status).toBe(404);
    expect([t.api.pay(id, v.secret).status, t.api.pay(id, v.secret).status]).toEqual([202, 200]);
    await t.go(5);
    expect(t.api.pay(id, v.secret).status).toBe(200);
    expect(t.payer.requests).toHaveLength(1);
  });
  it('pay is refused when the order itself is no longer reserved, whatever the run says', async () => {
    const t = await apiBench();
    const v = visitor();
    const { id } = t.create(v);
    await t.until(id, 'RESERVED');
    t.db.write('x', () => t.db.setState(t.view(id).orderId!, 'EXPIRE_SENT'));
    expect(t.api.pay(id, v.secret).status).toBe(409);
    await t.go(3);
    expect(t.payer.requests).toHaveLength(0);
  });

  it.each([
    ['not an object', null], ['a list', []], ['an unknown field', { extra: 1 }], ['a short id', { clientRunId: 'ab' }], ['no secret hash', { runSecretHash: '0x12' }], ['another mode', { mode: 'x' }],
    ['not an address', { recipient: '0x12' }], ['the zero address', { checker: `0x${'0'.repeat(40)}` }], ['a number as amount', { zatoshi: 30000 }], ['a fraction', { zatoshi: '3.5' }], ['no gas choice', { wantsGas: 'yes' }],
    ['the published demo checker', { checker: PUBLISHED_CHECKER }], ['the one of the recording before', { checker: PUBLISHED_CHECKERS[1] }], ['the same in small letters', { checker: PUBLISHED_CHECKER.toLowerCase() }], ['the same as recipient of an own order', { mode: 'own', recipient: PUBLISHED_CHECKER }],
    ['too little', { zatoshi: '29999' }], ['too much for a demo run', { zatoshi: '60001' }], ['too little of your own', { mode: 'own', zatoshi: '19999' }], ['too much of your own', { mode: 'own', zatoshi: '300001' }],
  ])('refuses a start with %s', async (_, over) => {
    const t = await apiBench();
    const v = visitor();
    const body = over === null || Array.isArray(over) ? over : { ...v.body, ...over };
    expect(t.api.create(body, v.ip).status).toBe(400);
  });
  it('the largest order follows the limit of the contract', async () => {
    const t = await apiBench();
    t.chain.over = { maxOrder: 1_000_000n };
    await t.go(11);
    const { maxZat } = t.status().limits;
    const payout = (zat: number) => (BigInt(zat) * 621_000_000n) / 100_000_000n;
    expect([payout(maxZat) <= 1_000_000n, payout(maxZat + 1) > 1_000_000n]).toEqual([true, true]);
    expect(t.create(visitor({ mode: 'own', zatoshi: String(maxZat + 1) })).status).toBe(400);
    expect(t.create(visitor({ mode: 'own', zatoshi: String(maxZat) })).status).toBe(201);
  });
});

describe('what goes wrong (section 8)', () => {
  it('a browser that does not ask for the payment within two minutes: abandoned, nothing paid, and never payable again', async () => {
    const t = await apiBench();
    const v = visitor();
    const { id } = t.create(v);
    await t.until(id, 'RESERVED');
    await t.go(119);
    expect(t.view(id).state).toBe('RESERVED');
    await t.go(3);
    expect(t.view(id)).toMatchObject({ state: 'ABANDONED', problem: { code: 'abandoned' } });
    expect(t.api.pay(id, v.secret).status).toBe(409);
  });
  it('a reservation that takes too long: failed, not counted, and never sent later', async () => {
    const t = await apiBench();
    t.chain.network = 'drop';
    const v = visitor();
    const { id } = t.create(v);
    vi.spyOn(t.quotes, 'reserve').mockRejectedValue(new Error('the desk is busy'));
    await t.go(119);
    expect(t.view(id).state).toBe('RESERVING');
    await t.go(3);
    expect(t.view(id)).toMatchObject({ state: 'FAILED', problem: { code: 'reserve_failed' } });
    vi.restoreAllMocks();
    t.chain.network = 'ok';
    await t.go(40);
    expect(t.chain.mined).toEqual([]);
    for (let i = 0; i < 3; i++) expect((await runThrough(t, visitor({}, v.ip))).id).toBeTruthy(); // three are still allowed
  });
  it('reservations go one after the other: whoever is behind others gets half a minute more for each', async () => {
    const t = await apiBench();
    vi.spyOn(t.quotes, 'reserve').mockRejectedValue(new Error('the desk is busy'));
    const ids = [visitor(), visitor(), visitor({ mode: 'own' })].map((v) => t.create(v).id);
    const failed = () => ids.map((id) => t.view(id).state === 'FAILED');
    await t.go(118);
    expect(failed()).toEqual([false, false, false]);
    await t.go(4);
    expect(failed()).toEqual([true, false, false]);
    await t.go(30);
    expect(failed()).toEqual([true, true, false]);
    await t.go(30);
    expect(failed()).toEqual([true, true, true]);
    vi.restoreAllMocks();
  });
  // The fault behind a simulation that failed once: the first of four was ready last, and had the time of the first turn.
  it.each([[4, 25, 0], [4, 25, 30], [4, 32, 0], [4, 32, 30], [5, 32, 30]])('%i at once, %i s for each reservation, the first one ready %i ms late: all are reserved', async (n, per, lateMs) => {
    const t = await apiBench({}, n === 4 ? 12 : 20);
    const recipient = account(0xc7).address;
    const isBlocked = t.chain.isBlocked.bind(t.chain);
    t.chain.isBlocked = async (a) => {
      if (lateMs && a.toLowerCase() === recipient.toLowerCase()) await real(lateMs);
      return isBlocked(a);
    };
    t.chain.network = 'hold';
    const kinds = [visitor({ mode: 'own', recipient }), visitor(), visitor(), visitor(), ...Array.from({ length: n - 4 }, () => visitor({ mode: 'own' }))];
    const ids = kinds.map((v) => t.create(v).id);
    const reserved = new Set<string>(); // the first demo runs are over before the last one is reserved: nobody asks for their payment
    const states = () => ids.map((id) => t.view(id).state);
    await beside(t, n * per + 5, (s) => {
      if (s % per === 0) t.chain.mine();
      states().forEach((x, i) => x === 'RESERVED' && reserved.add(ids[i]!));
    });
    expect([...reserved].sort(), states().join()).toEqual([...ids].sort());
    t.api.stop();
  }, 30_000);
  it('a run that is never ready holds up nobody', async () => {
    const t = await apiBench();
    const encrypt = t.chain.encrypt.bind(t.chain);
    let first = true;
    t.chain.encrypt = (x) => (first ? ((first = false), new Promise(() => {})) : encrypt(x));
    const ids = [visitor(), visitor(), visitor({ mode: 'own' })].map((v) => t.create(v).id);
    await beside(t, 125);
    expect(ids.map((id) => t.view(id).state)).toEqual(['FAILED', 'ABANDONED', 'RESERVED']);
    t.api.stop();
  });
  it('a run is not ended while its own reservation is under way, and then has the time to read its lock', async () => {
    const t = await apiBench();
    const decrypt = t.chain.decrypt.bind(t.chain);
    t.chain.network = 'hold';
    const { id } = t.create(visitor());
    await beside(t, 1);
    t.chain.encrypt = () => new Promise(() => {}); // another one is at work all the time, so resume() is not
    t.create(visitor());
    await beside(t, 200); // its limit was 120 s
    expect(t.view(id).state).toBe('RESERVING');
    let answer = () => {};
    const slow = new Promise<void>((r) => (answer = r));
    t.chain.decrypt = async (h) => (await slow, decrypt(h));
    t.chain.mine();
    await beside(t, 60);
    expect([t.view(id).state, t.db.openOutbox('reserver')]).toEqual(['RESERVING', null]);
    answer();
    await beside(t, 3);
    expect(t.view(id).state).toBe('RESERVED');
  });
  it('a reservation that went through is read in time, although the next one stays under way', async () => {
    const t = await apiBench();
    t.chain.network = 'hold';
    const [first, second] = [visitor({ mode: 'own', recipient: account(0xc1).address }), visitor()].map((v) => t.create(v).id) as [string, string];
    // Mined just after the first call for it has given up, so that a second call waits behind the next run, whose first
    // call ends at 150 s. Following that run's transaction as well would take until 215 s, one second after the limit.
    await beside(t, 165, (s) => void (s === 124 && t.chain.mine()));
    expect(t.db.openOutbox('reserver')?.orderId).toBe(t.view(second).orderId);
    expect(t.view(first).state).toBe('RESERVED');
    t.api.stop();
  });
  it('one whose lock cannot be read is given up some time after its transaction', async () => {
    const t = await apiBench();
    t.chain.decrypt = () => new Promise(() => {});
    const { id } = t.create(visitor());
    await beside(t, 119);
    expect(t.view(id).state).toBe('RESERVING');
    await beside(t, 3);
    expect(t.view(id)).toMatchObject({ state: 'FAILED', problem: { code: 'reserve_failed' } });
  });
  it('a reservation that is signed only after the run was given up is not sent', async () => {
    const t = await apiBench();
    const sign = t.chain.sign.bind(t.chain);
    let go = () => {};
    const late = new Promise<void>((r) => (go = r));
    t.chain.sign = async (...a: Parameters<typeof sign>) => (await late, sign(...a));
    const { id } = t.create(visitor());
    await real(5);
    t.skip(121_000);
    await t.api.pass();
    expect(t.view(id).state).toBe('FAILED');
    go();
    await t.api.idle();
    await t.go(5);
    expect([t.db.openOutbox('reserver'), t.chain.mined, t.db.order(t.view(id).orderId!)!.state]).toEqual([null, [], 'QUOTED']);
  });
  it.each(['the quote', 'the encryption'])('%s arrives after the run was given up: nothing is reserved', async (what) => {
    const t = await apiBench();
    let arrive = () => {};
    const late = new Promise<void>((r) => (arrive = r));
    const [info, encrypt] = [t.chain.info.bind(t.chain), t.chain.encrypt.bind(t.chain)];
    const { id } = t.create(visitor());
    await t.until(id, 'RESERVED');
    expect(t.db.orders()).toHaveLength(1);
    const v = visitor();
    if (what === 'the quote') t.chain.info = async () => (await late, info());
    else t.chain.encrypt = async (x) => (await late, encrypt(x));
    const slow = t.create(v).id;
    const settle = () => new Promise((r) => setTimeout(r, 5));
    await settle();
    t.skip(119_000);
    await t.api.pass();
    expect(t.view(slow).state).toBe('RESERVING');
    t.skip(2_000);
    await t.api.pass();
    expect(t.view(slow)).toMatchObject({ state: 'FAILED', problem: { code: 'reserve_failed' } });
    arrive();
    await t.api.idle();
    await t.go(5);
    expect(t.db.orders()).toHaveLength(what === 'the quote' ? 1 : 2);
    expect(t.chain.mined.map((m) => m.orderId)).toEqual([t.view(id).orderId]);
  });
  it('an empty desk: the visitor is told, it pauses, and starts again with a new figure', async () => {
    const t = await apiBench();
    t.chain.free = 0n;
    const { id } = t.create(visitor());
    await t.until(id, 'NO_INVENTORY');
    expect(t.view(id).problem!.code).toBe('no_inventory');
    expect(t.status()).toMatchObject({ mode: 'paused', reason: 'the desk is out of test dollars', own: { mode: 'paused' } });
  });
  it('a recipient the token refuses', async () => {
    const t = await apiBench();
    const recipient = account(0xc1).address;
    t.chain.blocked.add(recipient.toLowerCase());
    const { id } = t.create(visitor({ recipient }));
    await t.until(id, 'FAILED');
    expect(t.view(id).problem!.code).toBe('recipient_blocked');
    expect(t.db.orders()).toEqual([]);
  });
  it('blocked after the payment', async () => {
    const t = await apiBench();
    const v = visitor();
    const { id } = t.create(v);
    await t.until(id, 'RESERVED');
    t.api.pay(id, v.secret);
    await t.until(id, 'PAID');
    t.chain.blocked.add(v.body.recipient.toLowerCase());
    t.mine(id);
    await t.until(id, 'FAILED');
    expect(t.view(id).problem!.code).toBe('recipient_blocked');
  });
  it('a payment that could not be sent', async () => {
    const t = await apiBench();
    t.payer.holds = true;
    const v = visitor();
    const { id } = t.create(v);
    await t.until(id, 'RESERVED');
    t.api.pay(id, v.secret);
    await t.go(3);
    expect(t.view(id).state).toBe('PAYING');
    const order = t.view(id).orderId!;
    t.payer.jobs.set(order, { ...t.payer.jobs.get(order)!, state: 'not_paid' });
    await t.go(2);
    expect(t.view(id)).toMatchObject({ state: 'NOT_PAID', problem: { code: 'not_paid' } });
  });
  it('a payer that cannot say ends as not paid only when the last block is past', async () => {
    const t = await apiBench();
    t.payer.holds = true;
    const v = visitor();
    const { id } = t.create(v);
    await t.until(id, 'RESERVED');
    t.api.pay(id, v.secret);
    await t.go(2);
    const order = t.view(id).orderId!;
    t.payer.jobs.set(order, { ...t.payer.jobs.get(order)!, state: 'unknown' });
    t.zcash.tip = t.view(id, v).signedQuote!.quote.payByHeight + 2;
    await t.go(3);
    expect(t.view(id).state).toBe('PAYING');
    t.zcash.tip++;
    await t.go(3);
    expect(t.view(id).state).toBe('NOT_PAID');
  });
  it('an outage before the payment left: the page does not say that it is sent, and the run goes on when it is, in the last block too', async () => {
    const t = await apiBench();
    t.payer.holds = true;
    const v = visitor();
    const { id } = t.create(v);
    await t.until(id, 'RESERVED');
    t.api.pay(id, v.secret);
    await t.go(3);
    const order = t.view(id).orderId!;
    t.zcash.up = false;
    await t.go(40);
    expect(t.view(id)).toMatchObject({ state: 'PAYING', problem: { code: 'zcash_unreachable' } });
    // After a quarter of an hour the payer names what it signed, and does not know its fate.
    t.payer.jobs.set(order, { ...t.payer.jobs.get(order)!, state: 'unknown', txid: order.slice(2), why: 'the server has not answered for a long time' });
    await t.go(3);
    expect(t.view(id).state).toBe('PAYING');
    expect(t.codes(id)).not.toContain('pay_broadcast');
    t.zcash.up = true;
    t.zcash.tip = t.view(id, v).signedQuote!.quote.payByHeight - 1;
    await t.go(7);
    expect(t.view(id).state).toBe('PAYING');
    t.payer.send(t.payer.requests[0]!);
    await t.until(id, 'PAID');
    t.mine(id);
    expect(t.zcash.tip).toBeGreaterThanOrEqual(t.view(id, v).signedQuote!.quote.payByHeight);
    await t.until(id, 'SETTLED');
    expect(t.codes(id).filter((c) => ['pay_broadcast', 'zcash_unreachable', 'zcash_back'].includes(c))).toEqual(['zcash_unreachable', 'zcash_back', 'pay_broadcast']);
  });
  it('a payer that is down when the browser asks: the payment goes out when it is back', async () => {
    const t = await apiBench();
    const v = visitor();
    const { id } = t.create(v);
    await t.until(id, 'RESERVED');
    t.payer.up = false;
    expect(t.api.pay(id, v.secret).status).toBe(202);
    await t.go(30);
    expect(t.view(id).state).toBe('PAYING');
    t.payer.up = true;
    await t.until(id, 'PAID');
    expect(t.payer.requests).toHaveLength(1);
  });
  it('a payment order the payer refuses is an alarm and ends the run', async () => {
    const t = await apiBench();
    t.payer.refuses = { kind: 'refused', why: 'another address than the one of the desk' };
    const v = visitor();
    const { id } = t.create(v);
    await t.until(id, 'RESERVED');
    t.api.pay(id, v.secret);
    await t.until(id, 'NOT_PAID');
    expect(t.events.some((e) => e.event === 'ALARM')).toBe(true);
  });
  it('the hourly limit: queued with the time of the next hour, then released', async () => {
    const t = await apiBench();
    const v = visitor();
    const { id } = t.create(v);
    await t.until(id, 'RESERVED');
    t.api.pay(id, v.secret);
    await t.until(id, 'PAID');
    t.chain.maxSettlesPerHour = 0;
    t.mine(id);
    await t.until(id, 'RELEASE_QUEUED');
    const next = (Math.floor(Date.now() / 3_600_000) + 1) * 3_600_000;
    expect(t.view(id)).toMatchObject({ releaseAt: next });
    expect(t.view(id).problem).toBeUndefined();
    t.chain.maxSettlesPerHour = 20;
    await t.go(5);
    expect(t.view(id).state).toBe('RELEASE_QUEUED');
    t.skip(next - Date.now());
    await t.until(id, 'SETTLED');
    expect(t.codes(id).filter((c) => c === 'release_queued')).toHaveLength(1);
    // The full hour is past: an order that waits for another reason is not said to wait for it.
    t.chain.noGas.add((await t.chain.info()).settler);
    const other = visitor();
    const next2 = t.create(other).id;
    await t.until(next2, 'RESERVED');
    t.api.pay(next2, other.secret);
    await t.until(next2, 'PAID');
    t.mine(next2);
    await t.go(4);
    expect(t.view(next2)).toMatchObject({ state: 'SETTLING', problem: { code: 'release_delayed' } });
  });
  it('a release that is mined but not final yet is not called done, and its opening is not shown', async () => {
    const t = await apiBench();
    const v = visitor();
    const { id } = t.create(v);
    await t.until(id, 'RESERVED');
    t.api.pay(id, v.secret);
    await t.until(id, 'PAID');
    t.chain.finality = 1_000_000n;
    t.mine(id);
    await t.go(8);
    const now = t.view(id, v);
    expect(now).toMatchObject({ state: 'SETTLING', settle: { final: false } });
    expect([Number(now.settle!.block) > 0, now.opening, t.codes(id).includes('done')]).toEqual([true, undefined, false]);
    t.chain.finality = 2n;
    await t.until(id, 'SETTLED');
  });
  it('a settler without gas: the visitor is told, other work goes on, and it is released when there is gas', async () => {
    const t = await apiBench();
    const v = visitor();
    const { id } = t.create(v);
    await t.until(id, 'RESERVED');
    t.api.pay(id, v.secret);
    await t.until(id, 'PAID');
    const { settler } = await t.chain.info();
    t.chain.noGas.add(settler);
    t.mine(id);
    await t.go(5);
    expect(t.view(id)).toMatchObject({ state: 'SETTLING', problem: { code: 'release_delayed' } });
    expect(t.db.alarms().map((a) => a.text)).toEqual([expect.stringContaining('no gas')]);
    t.chain.noGas.clear();
    await t.until(id, 'SETTLED');
    expect(t.view(id).problem).toBeUndefined();
    expect(t.codes(id).filter((c) => c === 'release_delayed')).toHaveLength(1);
  });
  it('a desk without gas for the recipient: the dollars arrived, the gas did not', async () => {
    const t = await apiBench();
    t.chain.dripFails = true;
    const { id } = await runThrough(t);
    expect(t.view(id)).toMatchObject({ state: 'SETTLED', settle: { dripFailed: true }, problem: { code: 'drip_failed' } });
  });
  describe('the token moves less than was locked', () => {
    /** Paid and mined, with a token that will deliver less than the lock. */
    async function short(t: ApiBench, v: Visitor) {
      const { id } = t.create(v);
      await t.until(id, 'RESERVED');
      t.chain.tokenShort = true;
      if (v.body.mode === 'demo') t.api.pay(id, v.secret);
      else {
        const { quote } = t.view(id, v).signedQuote!;
        t.zcash.add([{ memo: quote.memo, zat: BigInt(quote.zatoshi) }], null, quote.orderId.slice(2));
      }
      await t.until(id, 'PAID');
      await t.go(2);
      t.mine(id);
      return id;
    }
    const nothingDone = (t: ApiBench) => expect(t.status()).toMatchObject({ lastRun: null, recent: { finished: 0, medianSeconds: null, runs: [] } });

    it('the run ends as failed, with a code of its own, and is no finished run', async () => {
      const t = await apiBench();
      const v = visitor();
      const id = await short(t, v);
      await t.until(id, 'FAILED', 'SETTLED');
      await t.go(3);
      expect(t.db.order(t.view(id).orderId!)!.state).toBe('UNDERPAID');
      for (const view of [t.view(id), t.view(id, v)]) expect(view).toMatchObject({ state: 'FAILED', problem: { code: 'underpaid' }, settle: { final: true } });
      expect(t.codes(id).filter((c) => c === 'underpaid')).toHaveLength(1);
      expect(t.view(id, v).opening).toBeDefined(); // the visitor needs it to show what they paid
      nothingDone(t);
    });
    it('it is never called done when the watcher knows first', async () => {
      const t = await apiBench();
      const v = visitor();
      const id = await short(t, v);
      await t.ticks(12); // the watcher alone
      expect(t.db.order(t.view(id).orderId!)!.state).toBe('UNDERPAID');
      await t.until(id, 'FAILED', 'SETTLED');
      expect(t.codes(id).slice(-2)).toEqual(['settle_final', 'underpaid']);
      expect(t.view(id).settle!.block).not.toBe('0');
    });
    it('also when it is found out only after the run was called done', async () => {
      const t = await apiBench();
      const v = visitor();
      const id = await short(t, v);
      t.chain.decryptable = false; // the relayer is away
      await t.until(id, 'SETTLED');
      expect(t.status().recent.finished).toBe(1);
      t.chain.decryptable = true;
      await t.go(90);
      expect(t.view(id)).toMatchObject({ state: 'FAILED', problem: { code: 'underpaid' } });
      expect(t.codes(id).slice(-2)).toEqual(['done', 'underpaid']);
      nothingDone(t);
      const { seq } = t.view(id);
      await t.go(5);
      expect(t.view(id).seq).toBe(seq); // once
    });
    it('of an own order a stranger learns that it failed, and nothing about the amount', async () => {
      const t = await apiBench();
      const v = visitor({ mode: 'own', zatoshi: '20000' });
      const id = await short(t, v);
      await t.until(id, 'FAILED', 'SETTLED');
      await t.go(3);
      expect(t.view(id, v).problem!.code).toBe('underpaid');
      expect(t.view(id)).toMatchObject({ state: 'FAILED' });
      expect(JSON.stringify(t.view(id))).not.toMatch(/underpaid|quoted amount|payKey/);
    });
  });

  describe('a payment the watcher has recorded but could not judge is not a missing one', () => {
    /** Locked, its payment asked for and mined in time while no pass of the watcher gets as far as judging. */
    async function unjudged() {
      const t = await apiBench();
      const a = visitor();
      const A = t.create(a).id;
      await t.until(A, 'RESERVED');
      t.api.pay(A, a.secret);
      await t.until(A, 'PAID');
      await t.go(2);
      const v = visitor();
      const { id } = t.create(v);
      await t.until(id, 'RESERVED');
      const { payByHeight } = t.view(id, v).signedQuote!.quote;
      t.chain.network = 'hold';
      t.mine(A);
      await t.until(A, 'SETTLING');
      const receipt = t.chain.receipt.bind(t.chain);
      t.chain.receipt = async () => { throw new Error('the RPC is down'); };
      expect(t.api.pay(id, v.secret).status).toBe(202);
      await t.go(3);
      t.mine(id, 0);
      expect(t.zcash.tip).toBeLessThanOrEqual(payByHeight);
      await t.go(5);
      t.zcash.tip = payByHeight + 3;
      return { t, id, v, back: () => ((t.chain.receipt = receipt), (t.chain.network = 'ok'), t.chain.mine()) };
    }
    it('the run goes on, and is released when the RPC is back', async () => {
      const { t, id, back } = await unjudged();
      await t.go(10);
      expect(t.view(id).state).toBe('CONFIRMING');
      back();
      await t.until(id, 'SETTLED', 'NOT_PAID');
      expect([t.view(id).state, t.db.order(t.view(id).orderId!)!.state]).toEqual(['SETTLED', 'SETTLED']);
    });
    it('the view shows it, whatever the last verdict of the watcher was', async () => {
      const { t, id } = await unjudged();
      const orderId = t.view(id).orderId!;
      const [p] = t.db.paymentsFor(orderId);
      expect(p).toMatchObject({ class: null, orphaned: false });
      for (const stale of [null, 'ORPHANED', 'LATE'] as const) {
        t.db.write('x', () => t.db.savePayment({ ...p!, class: stale }));
        expect(t.view(id).payment?.txid, `${stale}`).toBe(p!.txid);
      }
    });
    it('the watcher does not report blocks whose payments it has not judged', async () => {
      const { t } = await unjudged();
      const before = t.db.watcherReport()!;
      await t.go(20);
      expect(t.db.watcherReport()!.scan.height).toBe(before.scan.height);
      expect(t.db.watcherReport()!.scan.height).toBeLessThan(t.zcash.tip);
      expect(t.db.watcherReport()!.atMs).toBeGreaterThan(before.atMs); // it lives
    });
  });

  it('a Zcash server that goes away after the payment, and comes back', async () => {
    const t = await apiBench();
    const v = visitor();
    const { id } = t.create(v);
    await t.until(id, 'RESERVED');
    t.api.pay(id, v.secret);
    await t.until(id, 'PAID');
    t.zcash.up = false;
    await t.go(40);
    expect(t.view(id)).toMatchObject({ state: 'PAID', problem: { code: 'zcash_unreachable' } });
    expect(t.status()).toMatchObject({ mode: 'paused', reason: 'the public Zcash testnet server is not answering' });
    t.zcash.up = true;
    await t.go(7);
    expect(t.view(id).problem).toBeUndefined();
    t.mine(id);
    await t.until(id, 'SETTLED');
    expect(t.codes(id).filter((c) => c.startsWith('zcash'))).toEqual(['zcash_unreachable', 'zcash_back']);
  });
  it('a block that is replaced: struck out, and counted again from the new one', async () => {
    const t = await apiBench();
    const v = visitor();
    const { id } = t.create(v);
    await t.until(id, 'RESERVED');
    t.api.pay(id, v.secret);
    await t.until(id, 'PAID');
    t.mine(id, 1);
    await t.go(2);
    const h = t.view(id).payment!.height!;
    expect(t.view(id).payment!.confirmations).toBe(2);
    t.zcash.fork(h);
    t.zcash.set(t.view(id).orderId!.slice(2), 'mempool');
    await t.go(2);
    expect(t.view(id)).toMatchObject({ state: 'PAID', payment: { height: null, confirmations: 0 } });
    t.mine(id, 2, h + 1);
    await t.until(id, 'SETTLED');
    const tape = t.view(id).events.filter((e) => ['mined', 'orphaned', 'confirmation'].includes(e.code)).map((e) => [e.code, e.data!.height]);
    expect(tape).toEqual([['mined', h], ['confirmation', h + 1], ['orphaned', h], ['mined', h + 1], ['confirmation', h + 2], ['confirmation', h + 3]]);
  });
  it('a block that is replaced by one of the same height is struck out too', async () => {
    const t = await apiBench();
    const v = visitor();
    const { id } = t.create(v);
    await t.until(id, 'RESERVED');
    t.api.pay(id, v.secret);
    await t.until(id, 'PAID');
    t.mine(id, 0);
    await t.go(2);
    const h = t.view(id).payment!.height!;
    t.zcash.fork(h);
    t.mine(id, 0, h);
    await t.go(2);
    const tape = t.view(id).events.filter((e) => ['mined', 'orphaned'].includes(e.code)).map((e) => [e.code, e.data!.height]);
    expect(tape).toEqual([['mined', h], ['orphaned', h], ['mined', h]]);
  });
  it('after a short payment a second, exact one with the same memo releases the order, for the quoted payout; two short ones do not', async () => {
    const t = await apiBench();
    const v = visitor({ mode: 'own' });
    const { id } = t.create(v);
    await t.until(id, 'RESERVED');
    const { quote: q } = t.view(id, v).signedQuote!;
    t.zcash.add([{ memo: q.memo, zat: 20_000 }], t.zcash.tip + 1);
    t.zcash.add([{ memo: q.memo, zat: 20_000 }], t.zcash.tip + 1); // together more than was asked for
    t.zcash.tip += 5;
    await t.go(5);
    expect(t.view(id, v)).toMatchObject({ state: 'RESERVED', problem: { code: 'payment_short' } });
    expect(t.view(id, v).payment).toBeUndefined();
    expect(t.view(id, v).received).toEqual([1, 2].map(() => ({ zat: '20000', txid: expect.stringMatching(/^[0-9a-f]{64}$/), code: 'payment_short' })));
    expect(t.view(id).received).toBeUndefined(); // with the link alone
    const exact = t.zcash.add([{ memo: q.memo, zat: 30_000 }], q.payByHeight); // in the last block that counts
    t.zcash.tip += 2;
    await t.until(id, 'SETTLED');
    expect(t.view(id, v)).toMatchObject({ payment: { txid: exact.txid, confirmations: 3 } });
    expect(t.view(id, v).problem).toBeUndefined();
    expect(t.db.settlement(q.orderId)!.paid).toBe(BigInt(q.payout));
    expect([t.chain.settles().length, t.classes().sort()]).toEqual([1, ['EXACT', 'SHORT', 'SHORT']]);
  });
  it('an own order that is paid short, or too late, or not at all', async () => {
    for (const how of ['short', 'late', 'not'] as const) {
      const t = await apiBench();
      const v = visitor({ mode: 'own' });
      const { id } = t.create(v);
      await t.until(id, 'RESERVED');
      const { quote: q } = t.view(id, v).signedQuote!;
      if (how === 'short') t.zcash.add([{ memo: q.memo, zat: 29_999 }], t.zcash.tip + 1);
      if (how === 'late') t.zcash.add([{ memo: q.memo, zat: 30_000 }], q.payByHeight + 1);
      await t.go(3);
      if (how !== 'not') {
        expect(t.view(id, v).problem!.code).toBe(`payment_${how}`);
        expect([t.view(id).problem, t.codes(id).filter((c) => c.startsWith('payment'))]).toEqual([undefined, []]); // not for strangers
      }
      t.zcash.tip = q.payByHeight + 10;
      t.skip(31 * 60_000);
      await t.until(id, 'EXPIRED');
      expect(t.view(id).problem!.code).toBe('expired');
      vi.useRealTimers();
    }
  });
});

describe('admission (H7)', () => {
  const start = async (t: ApiBench, over = {}, ip?: string): Promise<{ v: Visitor; status: number; id: string; body: unknown }> => {
    const v = visitor(over, ip);
    return { v, ...t.create(v) };
  };
  /** Pays and mines whatever is running, so that the places are free again. */
  async function clear(t: ApiBench, runs: { id: string; v: Visitor }[]) {
    for (const { id, v } of runs) {
      await t.until(id, 'RESERVED');
      t.api.pay(id, v.secret);
      await t.until(id, 'PAID');
      t.mine(id);
      await t.until(id, 'SETTLED');
    }
  }

  it('fourteen at once: three begin, three wait in order, eight are told that it is full', async () => {
    const t = await apiBench();
    const all = [];
    for (let i = 0; i < 14; i++) all.push(await start(t));
    expect(all.map((a) => a.status)).toEqual([...Array(6).fill(201), ...Array(8).fill(409)]);
    expect(all.slice(0, 6).map((a) => t.view(a.id).state)).toEqual(['RESERVING', 'RESERVING', 'RESERVING', 'QUEUED', 'QUEUED', 'QUEUED']);
    expect(all.slice(3, 6).map((a) => t.view(a.id).queue)).toEqual([1, 2, 3].map((position) => ({ position, etaSeconds: 150 })));
    expect(all[13]!.body).toEqual({ queueFull: true, retryAt: expect.any(Number) });
    expect(t.status()).toMatchObject({ mode: 'full', queue: { running: 3, waiting: 3, cap: 3 }, nextSlotAt: expect.any(Number) });
    const [a, , , d, e] = all as [typeof all[0], unknown, unknown, typeof all[0], typeof all[0]];
    await t.until(a.id, 'RESERVED');
    t.api.pay(a.id, a.v.secret);
    await t.until(a.id, 'PAID');
    for (const x of all.slice(3, 6)) t.view(x.id, x.v);
    t.mine(a.id, 0);
    await t.go(2);
    expect([t.view(d.id).state === 'QUEUED', t.view(e.id).state]).toEqual([false, 'QUEUED']);
    expect(t.codes(d.id).slice(0, 2)).toEqual(['queued', 'admitted']);
  });

  it.each([[20, 7, 14], [12, 6, 20]])('S = %i: %i runs in a burst, then one every %i minutes', async (S, burst, minutes) => {
    const t = await apiBench({}, S);
    const began = Date.now();
    const s = t.status();
    expect([s.mode, s.budget]).toEqual(['live', { hourLeft: Math.floor(burst + 60 / minutes), dayLeft: Math.floor(burst + 1440 / minutes) }]);
    let n = 0;
    for (;;) {
      const r = await start(t);
      if (t.view(r.id).state === 'QUEUED') {
        // The refill goes on during the burst.
        const passed = Date.now() - began;
        expect(n).toBe(burst + Math.floor(passed / (minutes * 60_000)));
        const at = t.status();
        expect(at.mode).toBe('full');
        const { etaSeconds } = t.view(r.id).queue!;
        expect(etaSeconds % 30).toBe(0);
        expect(etaSeconds).toBeGreaterThan(0);
        for (let i = 0; i < etaSeconds + 2; i++) (t.view(r.id, r.v), await t.go());
        expect(t.view(r.id).state).not.toBe('QUEUED');
        break;
      }
      n++;
      await clear(t, [r]);
    }
  });

  it('own-wallet orders have a bucket of their own, and are refused rather than queued', async () => {
    const t = await apiBench();
    for (let i = 0; i < 4; i++) expect((await start(t, { mode: 'own' })).status).toBe(201);
    const third = await start(t, { mode: 'own' });
    expect(third).toMatchObject({ status: 429, body: { scope: 'global' } });
    expect((third.body as { retryAt: number }).retryAt - Date.now()).toBeGreaterThan(14 * 60_000);
    expect((third.body as { retryAt: number }).retryAt - Date.now()).toBeLessThan(17 * 60_000); // when the first unpaid one gives its place back
    expect(t.status()).toMatchObject({ mode: 'live', own: { mode: 'full' } });
    expect((await start(t)).status).toBe(201);
  });
  it('at most four own-wallet orders are open', async () => {
    const t = await apiBench({}, 20);
    for (let i = 0; i < 4; i++) {
      t.db.write('x', () => t.db.sql.exec('DELETE FROM buckets')); // so that the bucket never decides
      expect((await start(t, { mode: 'own' })).status).toBe(201);
    }
    t.db.write('x', () => t.db.sql.exec('DELETE FROM buckets'));
    expect(await start(t, { mode: 'own' })).toMatchObject({ status: 429, body: { scope: 'global' } });
  });

  it('own-wallet orders that nobody paid give back token and place when they can no longer be paid; a paid one does not', async () => {
    const t = await apiBench();
    const all = [];
    for (let i = 0; i < 4; i++) all.push(await start(t, { mode: 'own' }));
    for (const r of all) await t.until(r.id, 'RESERVED');
    // As the bucket was written down last; what it refills by itself since then is less than one.
    const tokens = () => Math.floor((t.db.sql.prepare("SELECT tokens FROM buckets WHERE name='own'").get() as { tokens: number }).tokens);
    const quote = t.db.order(t.view(all[0]!.id).orderId!)!.quote;
    t.zcash.add([{ memo: quote.memo, zat: quote.zatoshi }], t.zcash.tip + 1, quote.orderId.slice(2));
    t.zcash.tip += 1;
    await t.go(3);
    expect(t.state(all[0]!.id)).toBe('CONFIRMING');
    t.zcash.tip = Math.max(...all.map((r) => t.db.order(t.view(r.id).orderId!)!.quote.payByHeight)) + 2;
    await t.go(3);
    expect(tokens()).toBe(0); // a payment in the last block may still be reported
    expect((await start(t, { mode: 'own' })).status).toBe(429);
    t.zcash.tip += 1;
    await t.go(3);
    expect(tokens()).toBe(3);
    expect(all.slice(1).map((r) => t.view(r.id).state)).toEqual(['RESERVED', 'RESERVED', 'RESERVED']); // open until the lock is taken back
    await t.go(5);
    expect(tokens()).toBe(3); // once each
    for (let i = 0; i < 3; i++) expect((await start(t, { mode: 'own' })).status).toBe(201);
    expect((await start(t, { mode: 'own' })).status).toBe(429);
  });

  it('no token comes back for a payment in the last allowed block whose release has to wait', async () => {
    const t = await apiBench();
    const r = await start(t, { mode: 'own' });
    await t.until(r.id, 'RESERVED');
    const { quote } = t.db.order(t.view(r.id).orderId!)!;
    t.chain.maxSettlesPerHour = 0; // the contract is at its limit
    t.zcash.add([{ memo: quote.memo, zat: quote.zatoshi }], quote.payByHeight, quote.orderId.slice(2));
    t.zcash.tip = quote.payByHeight + 5;
    await t.until(r.id, 'RELEASE_QUEUED');
    t.chain.maxSettlesPerHour = 20;
    t.skip(11_000);
    await t.go(5);
    expect(t.state(r.id)).toBe('RELEASE_QUEUED');
    expect(t.db.sql.prepare('SELECT * FROM given_back').all()).toEqual([]);
  });
  it('a token that comes back leaves room for those of the orders that are still out', async () => {
    const t = await apiBench();
    const a = await start(t, { mode: 'own' });
    await t.until(a.id, 'RESERVED');
    t.zcash.tip += 10;
    const b = await start(t, { mode: 'own' });
    await t.until(b.id, 'RESERVED');
    t.db.write('x', () => t.db.sql.exec("UPDATE buckets SET tokens=3.5 WHERE name='own'")); // refilled behind them
    t.zcash.tip = t.db.order(t.view(a.id).orderId!)!.quote.payByHeight + 3;
    await t.go(3);
    expect(t.db.sql.prepare('SELECT run_id FROM given_back').all()).toEqual([{ run_id: a.id }]);
    expect((t.db.sql.prepare("SELECT tokens FROM buckets WHERE name='own'").get() as { tokens: number }).tokens).toBe(3);
  });
  it('an update from the release without give-backs hands out nothing for orders that had ended before it', async () => {
    const t = await apiBench();
    const a = await start(t, { mode: 'own' });
    const b = await start(t, { mode: 'own' });
    for (const r of [a, b]) await t.until(r.id, 'RESERVED');
    // As that release left it: one order ended unpaid, one still open, no table, the bucket just used up.
    t.db.sql.exec('DROP TABLE given_back');
    t.db.sql.prepare("UPDATE runs SET state='EXPIRED', finished_ms=? WHERE run_id=?").run(Date.now(), a.id);
    t.db.sql.prepare("UPDATE buckets SET tokens=0, at_ms=? WHERE name='own'").run(Date.now());
    t.zcash.tip = Math.max(...[a, b].map((r) => t.db.order(t.view(r.id).orderId!)!.quote.payByHeight)) + 3;
    await t.restart();
    await t.go(3);
    expect(t.db.sql.prepare('SELECT run_id FROM given_back ORDER BY rowid').all()).toEqual([{ run_id: a.id }, { run_id: b.id }]);
    const { tokens } = t.db.sql.prepare("SELECT tokens FROM buckets WHERE name='own'").get() as { tokens: number };
    expect(tokens).toBeGreaterThanOrEqual(1); // b's
    expect(tokens).toBeLessThan(1.1);
  });
  it('a one-button run that nobody paid gives nothing back to the orders of /pay', async () => {
    const t = await apiBench();
    const a = await start(t, { mode: 'demo' });
    await t.until(a.id, 'RESERVED');
    t.db.sql.prepare("UPDATE runs SET state='EXPIRED', finished_ms=? WHERE run_id=?").run(Date.now(), a.id);
    t.zcash.tip = t.db.order(t.view(a.id).orderId!)!.quote.payByHeight + 3;
    await t.go(3);
    expect(t.db.sql.prepare('SELECT * FROM given_back').all()).toEqual([]);
  });
  it('with four paid orders the next slot is the one that refills, not one of theirs; that is told once their release is public', async () => {
    const t = await apiBench();
    t.chain.maxSettlesPerHour = 20;
    const all = [];
    for (let i = 0; i < 4; i++) all.push(await start(t, { mode: 'own' }));
    for (const r of all) {
      await t.until(r.id, 'RESERVED');
      const { quote } = t.db.order(t.view(r.id).orderId!)!;
      t.zcash.add([{ memo: quote.memo, zat: quote.zatoshi }], null, quote.orderId.slice(2));
    }
    await t.go(2);
    expect(all.map((r) => t.state(r.id))).toEqual(['PAID', 'PAID', 'PAID', 'PAID']);
    const wait = async () => ((await start(t, { mode: 'own' })).body as { retryAt: number }).retryAt - Date.now();
    expect(await wait()).toBeLessThan(17 * 60_000); // as if nobody had paid: whoever asks could be anybody
    for (const r of all) t.mine(r.id);
    for (const r of all) await t.until(r.id, 'SETTLED');
    expect(await wait()).toBeGreaterThan(25 * 60_000);
  });
  it('no token comes back while the watcher has not read all blocks', async () => {
    const t = await apiBench();
    const r = await start(t, { mode: 'own' });
    await t.until(r.id, 'RESERVED');
    const real = t.db.watcherReport.bind(t.db);
    const spy = vi.spyOn(t.db, 'watcherReport').mockImplementation(() => ({ ...real()!, scan: { ...real()!.scan, complete: false } }));
    t.zcash.tip = t.db.order(t.view(r.id).orderId!)!.quote.payByHeight + 9;
    await t.go(4);
    expect(t.db.sql.prepare('SELECT * FROM given_back').all()).toEqual([]);
    spy.mockRestore();
    await t.go(2);
    expect(t.db.sql.prepare('SELECT * FROM given_back').all()).toHaveLength(1);
  });
  it('a failed run gives its token back at once only when its order can never be paid', async () => {
    const t = await apiBench();
    const back = () => t.db.sql.prepare('SELECT run_id FROM given_back').all().map((r) => r.run_id);
    const fail = (id: string, order: string) => t.db.write('x', () => {
      t.db.sql.prepare("UPDATE runs SET state='FAILED', problem='reserve_failed', finished_ms=? WHERE run_id=?").run(Date.now(), id);
      t.db.sql.prepare('UPDATE orders SET state=? WHERE order_id=?').run(order, t.db.sql.prepare('SELECT order_id AS o FROM runs WHERE run_id=?').get(id)!.o as string);
    });
    const [lost, empty, noOrder] = [await start(t, { mode: 'own' }), await start(t, { mode: 'own' }), await start(t, { mode: 'own' })];
    for (const r of [lost, empty, noOrder]) await t.until(r.id, 'RESERVED');
    const payBy = t.db.order(t.view(lost.id).orderId!)!.quote.payByHeight;
    fail(lost.id, 'RESERVE_FAILED'); // the transaction may still be mined, and the visitor has the quote
    fail(empty.id, 'NO_INVENTORY');
    t.db.write('x', () => t.db.sql.prepare("UPDATE runs SET state='FAILED', order_id=NULL, finished_ms=? WHERE run_id=?").run(Date.now(), noOrder.id));
    await t.api.pass(); // before the watcher finds the lost one on chain and takes it up again
    expect(t.db.order(t.view(lost.id).orderId!)!.state).toBe('RESERVE_FAILED');
    expect(back().sort()).toEqual([empty.id, noOrder.id].sort());
    t.zcash.tip = payBy + 3;
    await t.go(3);
    expect(back()).toContain(lost.id);
  });
  it('a restart before the chain was read takes no token away', async () => {
    const t = await apiBench();
    const r = await start(t, { mode: 'own' });
    await t.until(r.id, 'RESERVED');
    const info = vi.spyOn(t.chain, 'info').mockRejectedValue(new Error('no answer'));
    const { payByHeight } = t.db.order(t.view(r.id).orderId!)!.quote;
    t.zcash.tip = payByHeight + 5;
    await t.restart();
    expect(t.db.sql.prepare('SELECT * FROM given_back').all()).toEqual([]);
    info.mockRestore();
    t.skip(11_000);
    await t.go(3);
    expect(t.db.sql.prepare('SELECT count(*) AS n FROM given_back').get()).toEqual({ n: 1 });
    expect((t.db.sql.prepare("SELECT tokens FROM buckets WHERE name='own'").get() as { tokens: number }).tokens).toBe(4);
  });

  it('one run at a time and three a day per visitor; the next day three more', async () => {
    const t = await apiBench();
    const ip = '192.0.2.7';
    const first = await start(t, {}, ip);
    expect(await start(t, {}, ip)).toMatchObject({ status: 429, body: { scope: 'visitor', why: 'open' } });
    expect((await start(t, {}, '192.0.2.8')).status).toBe(201);
    await clear(t, [first]);
    for (let i = 0; i < 2; i++) await clear(t, [await start(t, {}, ip)]);
    const midnight = (Math.floor(Date.now() / 86_400_000) + 1) * 86_400_000;
    expect(await start(t, {}, ip)).toMatchObject({ status: 429, body: { scope: 'visitor', why: 'day', retryAt: midnight } });
    const own = await start(t, { mode: 'own' }, ip); // counted for itself
    await t.until(own.id, 'RESERVED');
    t.skip(midnight - Date.now());
    await t.go(2);
    expect(await start(t, {}, ip)).toMatchObject({ status: 429 }); // the own order of yesterday is still open
    const days = () => ['salts', "runs WHERE visitor<>''"].map((x) => t.db.sql.prepare(`SELECT DISTINCT day FROM ${x} ORDER BY day`).all().map((r) => Date.parse(r.day as string)));
    const DAY = 86_400_000;
    expect(days()).toEqual([[midnight - DAY, midnight], [midnight - DAY]]);
    t.zcash.tip += 100;
    await t.go(5);
    expect((await start(t, {}, ip)).status).toBe(201);
    expect(days()).toEqual([[midnight], [midnight]]); // who asked yesterday is forgotten
    expect(JSON.stringify([t.db.sql.prepare('SELECT * FROM runs').all(), t.events])).not.toContain('192.0.2');
  });
  it('who asked is forgotten after midnight, also when nobody comes any more; the runs stay', async () => {
    const t = await apiBench();
    await clear(t, [await start(t, {}, '192.0.2.7')]);
    const count = (what: string) => (t.db.sql.prepare(`SELECT count(*) AS n FROM ${what}`).get() as { n: number }).n;
    const midnight = (Math.floor(Date.now() / 86_400_000) + 1) * 86_400_000;
    t.skip(midnight - Date.now() - 2000);
    await t.go(1);
    expect([count('salts'), count("runs WHERE visitor<>''")]).toEqual([1, 1]);
    await t.go(1);
    expect([count('salts'), count("runs WHERE visitor<>''"), count('runs')]).toEqual([0, 0, 1]);
  });

  describe('on a disk', () => {
    const dirs: string[] = [];
    afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
    /** A desk with one run of today, two seconds before midnight. */
    async function evening() {
      dirs.push(mkdtempSync(join(tmpdir(), 'cr-forget-')));
      const path = join(dirs.at(-1)!, 'desk.db');
      const t = await apiBench({}, 20, path);
      await clear(t, [await start(t, {}, '192.0.2.77')]);
      const one = (sql: string) => Object.values(t.db.sql.prepare(sql).get()!)[0];
      const secrets = [Buffer.from(one('SELECT salt FROM salts') as Uint8Array), Buffer.from(one("SELECT visitor FROM runs WHERE visitor<>''") as string)];
      t.skip((Math.floor(Date.now() / 86_400_000) + 1) * 86_400_000 - Date.now() - 2000);
      /** Which of salt and name are in the database file, and which in its log. */
      const found = () => ['', '-wal'].map((s) => existsSync(path + s) && secrets.map((x) => readFileSync(path + s).includes(x)));
      return { t, path, found };
    }
    const GONE = [[false, false], [false, false]];

    it('neither salt nor name is left in the database file or in its log', async () => {
      const { t, found } = await evening();
      expect(found()[1]).toEqual([true, true]);
      await t.go(3);
      expect(found()).toEqual(GONE);
    });
    it('not when they had reached the database file either', async () => {
      const { t, found } = await evening();
      expect(t.db.emptyLog()).toBe(true);
      expect(found()).toEqual([[true, true], [false, false]]);
      await t.go(3);
      expect(found()).toEqual(GONE);
    });
    it('while the watcher reads, the log is left for the next pass, and neither waits for the other', async () => {
      const { t, path, found } = await evening();
      const watcher = new DeskDb(path);
      watcher.sql.exec('BEGIN');
      watcher.sql.prepare('SELECT count(*) FROM orders').get(); // from here on it needs the log as it is
      const at = performance.now();
      await t.go(3);
      expect(performance.now() - at).toBeLessThan(2_000); // of the 10 s for which other statements wait
      expect(found()[1]).toEqual([true, true]);
      watcher.sql.exec('COMMIT');
      watcher.write('x', () => {}); // it can write at once
      expect(performance.now() - at).toBeLessThan(2_000);
      expect(t.db.sql.prepare('PRAGMA busy_timeout').get()).toEqual({ timeout: 10_000 });
      await t.go(1);
      expect(found()).toEqual(GONE);
      watcher.close();
    });
    it('nor while it writes', async () => {
      const { t, path } = await evening();
      const watcher = new DeskDb(path);
      watcher.sql.exec('BEGIN IMMEDIATE');
      const at = performance.now();
      expect(t.db.emptyLog()).toBe(false);
      expect(performance.now() - at).toBeLessThan(1_000);
      watcher.sql.exec('COMMIT');
      expect(t.db.emptyLog()).toBe(true);
      watcher.close();
    });
    it('a process that ended between the deletion and this is made up for by the next', async () => {
      const { t, found } = await evening();
      vi.spyOn(t.db, 'emptyLog').mockReturnValue(false);
      await t.go(3);
      expect(found()[1]).toEqual([true, true]);
      vi.restoreAllMocks();
      await t.restart();
      expect(found()).toEqual(GONE);
    });
  });
  it('120 requests a minute per visitor', async () => {
    const t = await apiBench();
    for (let i = 0; i < 120; i++) expect(t.api.tooMany('1.1.1.1')).toBeNull();
    expect(t.api.tooMany('1.1.1.1')).toBe(Date.now() + 500);
    expect(t.api.tooMany('1.1.1.2')).toBeNull();
    t.skip(500);
    expect(t.api.tooMany('1.1.1.1')).toBeNull();
    expect(t.api.tooMany('1.1.1.1')).not.toBeNull();
  });

  it('a place in the queue: kept by polling with the secret, lost after 30 s without, given back by leaving', async () => {
    const t = await apiBench();
    for (let i = 0; i < 3; i++) await start(t);
    const [a, b, c] = [await start(t), await start(t), await start(t)];
    for (let i = 0; i < 40; i++) {
      t.view(a.id, a.v);
      t.view(b.id); // a stranger who looks does not keep the place
      if (i < 10) t.view(c.id, c.v);
      await t.go();
    }
    expect([a, b, c].map((x) => t.view(x.id).state)).toEqual(['QUEUED', 'ABANDONED', 'ABANDONED']);
    expect(t.view(b.id).problem!.code).toBe('left');
    expect(t.api.leave(a.id, visitor().secret).status).toBe(404);
    expect([t.api.leave(a.id, a.v.secret).status, t.api.leave(a.id, a.v.secret).status]).toEqual([200, 200]);
    expect(t.view(a.id).state).toBe('ABANDONED');
    expect(t.status().queue.waiting).toBe(0);
    const again = await start(t, {}, a.v.ip); // none of this counted as a run of the day
    expect(again.status).toBe(201);
  });
  it('a place that has just become free goes to the first in line, not to the one who asks at that moment', async () => {
    const t = await apiBench();
    const running: Awaited<ReturnType<typeof start>>[] = [];
    for (let i = 0; i < 3; i++) running.push(await start(t));
    const first = await start(t);
    for (const { id, v } of running) {
      t.view(first.id, first.v);
      await t.until(id, 'RESERVED');
      t.api.pay(id, v.secret);
      await t.until(id, 'PAID');
    }
    // The place becomes free in the database; the pass that gives it away has not come yet.
    t.db.write('x', () => t.db.sql.prepare("UPDATE runs SET state='ABANDONED', finished_ms=1 WHERE run_id=?").run(running[0]!.id));
    expect(t.status()).toMatchObject({ mode: 'full', queue: { running: 2, waiting: 1 } });
    const second = await start(t);
    expect([t.view(second.id).state, t.view(second.id).queue!.position]).toEqual(['QUEUED', 2]);
    t.view(first.id, first.v);
    await t.go();
    expect([t.view(first.id).state === 'QUEUED', t.view(second.id).state]).toEqual([false, 'QUEUED']);
  });
  it('leave is refused once the run has begun', async () => {
    const t = await apiBench();
    const r = await start(t);
    expect(t.api.leave(r.id, r.v.secret).status).toBe(409);
  });
  it('the places and the queue survive a restart', async () => {
    const t = await apiBench();
    const all = [];
    for (let i = 0; i < 5; i++) all.push(await start(t));
    await t.restart();
    expect(t.status().queue).toEqual({ running: 3, waiting: 2, cap: 3 });
    expect((await start(t)).status).toBe(201);
    expect((await start(t)).status).toBe(409);
    expect(t.db.sql.prepare("SELECT tokens < 7.1 AS spent FROM buckets WHERE name='demo'").get()).toEqual({ spent: 1 });
  });

  const G = 100_000_000n;
  it.each([
    ['the reserver has gas for fewer than ten reservations', (t: ApiBench): unknown => (t.balances.reserver = 7_000_000n * G - 1n), 'gas', 'both'],
    ['the settler for fewer than twenty releases', (t: ApiBench): unknown => (t.balances.settler = 12_000_000n * G - 1n), 'gas', 'both'],
    ['the desk for fewer than ten drips', (t: ApiBench): unknown => (t.balances.desk = 5_000_000_000_000_000n - 1n), 'gas', 'both'],
    ['the desk is paused', (t: ApiBench): unknown => (t.chain.over = { paused: true }), 'paused by its owner', 'both'],
    ['the relayer is down', (t: ApiBench): unknown => (t.relayer.works = false), 'relayer', 'both'],
    ['new values cannot be decrypted', (t: ApiBench): unknown => (t.relayer.reads = false), 'not decrypting new values', 'both'],
    ['the watcher has no complete scan', (t: ApiBench): unknown => (t.zcash.complete = false), 'cannot see new Zcash blocks', 'both'],
    ['the chain does not answer', (t: ApiBench): unknown => (t.chain.info = async () => Promise.reject(new Error('down'))), 'BNB Chain', 'both'],
    ['the limits are zero', (t: ApiBench): unknown => (t.chain.maxSettlesPerHour = 0), 'no room', 'both'],
    ['the payer is empty', (t: ApiBench): unknown => (t.payer.over = { spendable: 499_999 }), 'out of test ZEC', 'demo'],
    ['the payer has no usable note', (t: ApiBench): unknown => (t.payer.over = { notes: 0 }), 'out of test ZEC', 'demo'],
    ['the payer is down', (t: ApiBench): unknown => (t.payer.up = false), 'not answering', 'demo'],
    ['the payer is still scanning', (t: ApiBench): unknown => (t.payer.over = { scan: { height: 1, complete: false } }), 'reading the Zcash chain', 'demo'],
  ] as const)('%s: paused, with the reason', async (_, change, words, what) => {
    const t = await apiBench();
    expect(t.status()).toMatchObject({ mode: 'live', reason: null, own: { mode: 'live' } });
    change(t);
    await t.go(75);
    const s = t.status();
    expect([s.mode, s.reason, s.nextSlotAt]).toEqual(['paused', expect.stringContaining(words), null]);
    expect(s.own.mode).toBe(what === 'both' ? 'paused' : 'live');
    expect(await start(t)).toMatchObject({ status: 503, body: { error: s.reason } });
    expect((await start(t, { mode: 'own' })).status).toBe(what === 'both' ? 503 : 201);
  });
  it('while nobody knows whether new locks can be read, one run at a time makes one', async () => {
    const relayer = { works: true, reads: true, trial: true, probe: async () => {} };
    const t = await apiBench({ relayer });
    const reserving = () => (t.db.sql.prepare("SELECT count(*) AS n FROM runs WHERE state='RESERVING'").get() as { n: number }).n;
    expect((await start(t)).status).toBe(201);
    expect((await start(t)).status).toBe(201); // waits in the queue
    expect(await start(t, { mode: 'own' })).toMatchObject({ status: 429, body: { scope: 'global' } });
    expect([t.status().mode, t.status().own.mode, reserving()]).toEqual(['full', 'full', 1]);
    relayer.trial = false;
    await t.go(1);
    expect(t.db.sql.prepare("SELECT count(*) AS n FROM runs WHERE state='QUEUED'").get()).toEqual({ n: 0 });
    expect((await start(t, { mode: 'own' })).status).toBe(201);
  });
  describe('a watcher that lives but does not get to the end of a pass', () => {
    /** A run that is paid and mined, whose release is on its way or about to be. */
    async function paid(t: ApiBench, hold: boolean) {
      const { id, v } = await start(t);
      await t.until(id, 'RESERVED');
      t.api.pay(id, v.secret);
      await t.until(id, 'PAID');
      await t.go(2);
      if (hold) t.chain.network = 'hold';
      return id;
    }
    const down = async () => Promise.reject(new Error('down'));
    /** What stops it, how it is started again, and what the visitor reads. The rest of the desk works in all of them. */
    const CASES: [string, (t: ApiBench) => Promise<() => void>, string][] = [
      ['the BNB RPC does not answer it while a release is on its way', async (t) => {
        const id = await paid(t, true);
        t.mine(id);
        await t.until(id, 'SETTLING');
        const receipt = t.chain.receipt;
        t.chain.receipt = down;
        return () => (t.chain.receipt = receipt);
      }, 'BNB Chain testnet is not answering the desk'],
      ['the BNB RPC does not answer it when it is to release, after it has judged', async (t) => {
        const id = await paid(t, false);
        const used = t.chain.paymentUsed;
        t.chain.paymentUsed = down;
        t.mine(id);
        return () => (t.chain.paymentUsed = used);
      }, 'BNB Chain testnet is not answering the desk'],
      ['the BNB RPC does not tell it the time, by which it returns what nobody paid', async (t) => {
        await t.until((await start(t)).id, 'RESERVED');
        const time = t.chain.finalTimestamp;
        t.chain.finalTimestamp = down;
        return () => (t.chain.finalTimestamp = time);
      }, 'BNB Chain testnet is not answering the desk'],
      ['the Zcash server does not say where a payment is', async (t) => {
        const id = await paid(t, false);
        const at = t.zcash.txHeight;
        t.zcash.txHeight = down;
        t.mine(id);
        return () => (t.zcash.txHeight = at);
      }, 'the public Zcash testnet server is not answering the desk'],
      ['its wallet does not answer', async (t) => {
        const list = t.zcash.list;
        t.zcash.list = down;
        t.zcash.tip++;
        return () => (t.zcash.list = list);
      }, 'the wallet with which the desk sees payments is not answering'],
    ];
    it.each(CASES)('%s: nobody else begins, for the reason that is true, until it does', async (_, stop, reason) => {
      const t = await apiBench();
      const again = await stop(t);
      await t.go(50);
      expect(t.status().mode).toBe('live'); // a minute is no outage
      await t.go(15);
      expect(t.db.watcherReport()!.atMs).toBeGreaterThan(Date.now() - 11_000); // it reports all the while, and a whole scan
      expect(t.db.watcherReport()!.scan.complete).toBe(true);
      expect(t.status()).toMatchObject({ mode: 'paused', reason, own: { mode: 'paused', reason } });
      expect(await start(t)).toMatchObject({ status: 503, body: { error: reason } });
      again();
      t.chain.network = 'ok';
      await t.go(2);
      expect(t.status()).toMatchObject({ mode: 'live', reason: null });
      expect(t.db.watcherReport()).toMatchObject({ failing: null });
    });
    it('one that is gone is not called a trouble of Zcash', async () => {
      const t = await apiBench();
      vi.spyOn(t.watcher, 'publish').mockReturnValue();
      await t.go(65);
      expect(t.status()).toMatchObject({ mode: 'paused', reason: 'the part of the desk that watches for payments is not answering' });
    });
  });
  it('exactly at the floors it runs', async () => {
    const t = await apiBench();
    Object.assign(t.balances, { reserver: 7_000_000n * G, settler: 12_000_000n * G, desk: 5_000_000_000_000_000n });
    t.payer.over = { spendable: 500_000, notes: 1 };
    await t.go(12);
    expect(t.status().mode).toBe('live');
  });
  it('the inventory estimate: the figure of the owner, less what orders took, plus what came back', async () => {
    const t = await apiBench({ inventory: { free: 4_186_300n, at: 0 } });
    const a = await start(t); // 0.1863
    await t.until(a.id, 'RESERVED');
    expect(t.status().mode).toBe('live');
    const b = await start(t);
    await t.until(b.id, 'RESERVED');
    expect(t.status()).toMatchObject({ mode: 'paused', reason: 'the desk is out of test dollars' });
    t.zcash.tip += 100;
    t.skip(31 * 60_000);
    await t.go(6);
    expect(t.status().mode).toBe('live');
  });

  it('new notes are made only when nothing runs, and nobody begins until they are there', async () => {
    const t = await apiBench();
    const r = await start(t);
    t.payer.over = { needsSplit: true, notes: 4 };
    await t.go(5);
    expect(t.payer.splits).toBe(0);
    await clear(t, [r]);
    await t.go(2);
    expect(t.payer.splits).toBe(1);
    t.payer.over = { splitting: true, notes: 0, spendable: 0 };
    await t.go(2);
    expect(t.status()).toMatchObject({ mode: 'full', reason: null, own: { mode: 'live' } });
    const w = await start(t);
    expect([w.status, t.view(w.id).state]).toEqual([201, 'QUEUED']);
    t.payer.over = {};
    await t.go(2);
    expect(t.view(w.id).state).not.toBe('QUEUED');
  });
  it('too many open orders on the contract: wait', async () => {
    const t = await apiBench();
    t.chain.over = { openOrders: 20 };
    await t.go(11);
    expect([t.status().mode, t.view((await start(t)).id).state]).toEqual(['full', 'QUEUED']);
  });
});

it('a relayer that is down is tried again by the passes', async () => {
  let tries = 0;
  const t = await apiBench({ relayer: { works: false, reads: true, trial: false, probe: async () => void tries++ } });
  const before = tries;
  await t.go(3);
  expect(tries).toBe(before + 3);
});
it('the relayer counts as down from a failed encryption until one works, and is tried every half minute', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: START });
  let up = true;
  let tries = 0;
  const encrypt = async () => {
    tries++;
    if (!up) throw new Error('HTTP 503');
    return { handle: '0x', proof: '0x' } as const;
  };
  const f = new WatchedFhe({ encrypt, decrypt: async () => 0n, close: () => {} }, '0x1');
  expect(f.works).toBe(false); // nothing is known yet
  await f.probe();
  await f.probe();
  expect([f.works, tries]).toEqual([true, 1]);
  up = false;
  await expect(f.encrypt(1n, '0x1')).rejects.toThrow('503');
  await f.probe();
  expect([f.works, tries]).toEqual([false, 2]);
  vi.setSystemTime(START + 30_000);
  await f.probe();
  expect([f.works, tries]).toEqual([false, 3]);
  up = true;
  vi.setSystemTime(START + 60_000);
  await f.probe();
  expect(f.works).toBe(true);
});

describe('decryptions as cr-api sees them', () => {
  /** Values become readable at the second given; a call takes `takes` seconds. */
  function zama(readable: Record<string, number>, takes = 0) {
    vi.useFakeTimers({ toFake: ['Date'], now: START });
    const asked: string[] = [];
    const sec = () => (Date.now() - START) / 1000;
    const decrypt = async (handle: string) => {
      asked.push(handle);
      if (sec() >= (readable[handle] ?? Infinity)) return 7n;
      if (takes) vi.setSystemTime(Date.now() + takes * 1000);
      throw new Error('not ready');
    };
    const f = new WatchedFhe({ encrypt: async () => ({ handle: '0x', proof: '0x' }) as const, decrypt, close: () => {} }, '0x1');
    return {
      f, asked,
      at: (s: number) => void vi.setSystemTime(START + s * 1000),
      read: (h: Hex) => f.decrypt(h, '0x1').then(() => true, () => false),
      seen: () => [f.reads, f.trial],
    };
  }
  const [OPEN, SHUT, TRIAL] = [[true, false], [false, false], [true, true]];

  it('a value that takes a moment changes nothing', async () => {
    const z = zama({ '0xa': 20 });
    expect(z.seen()).toEqual(OPEN);
    expect(await z.read('0xa')).toBe(false);
    expect(z.seen()).toEqual(OPEN);
    z.at(20);
    expect(await z.read('0xa')).toBe(true);
    z.at(500);
    expect(z.seen()).toEqual(OPEN);
  });
  it('one that hangs for a minute closes the desk at once', async () => {
    const z = zama({}, 60);
    await z.read('0xa');
    expect(z.seen()).toEqual(SHUT);
  });
  it('while closed it is tried every half minute, one at a time; read late, it opens for one try only', async () => {
    const z = zama({ '0xa': 720, '0xb': 1000 });
    await z.read('0xa');
    z.at(45);
    await z.read('0xa');
    expect(z.seen()).toEqual(SHUT);
    z.asked.length = 0;
    z.at(74);
    await z.f.probe();
    expect(z.asked).toEqual([]);
    z.at(75);
    await Promise.all([z.f.probe(), z.f.probe()]);
    expect([z.asked, z.seen()]).toEqual([['0xa'], SHUT]);
    z.at(720);
    await z.f.probe();
    expect(z.seen()).toEqual(TRIAL);
    z.at(900); // the run that tries fails too
    await z.read('0xb');
    expect(z.seen()).toEqual(TRIAL);
    z.at(945);
    expect(z.f.reads).toBe(false);
  });
  it('a new value that is read in time opens the desk', async () => {
    const z = zama({ '0xa': 720, '0xb': 0 });
    await z.read('0xa');
    z.at(720);
    await z.read('0xa');
    expect(z.seen()).toEqual(TRIAL);
    await z.read('0xb');
    expect(z.seen()).toEqual(OPEN);
  });
  it('an older value says nothing: neither read late, nor never read', async () => {
    const z = zama({ '0xa': 70, '0xb': 200, '0xc': 0 });
    await z.read('0xa');
    z.at(20);
    await z.read('0xb');
    z.at(70);
    expect(await z.read('0xa')).toBe(true);
    expect(z.f.reads).toBe(false);
    z.at(80);
    await z.read('0xc');
    expect(z.seen()).toEqual(OPEN);
    await z.read('0xb');
    z.at(150);
    expect(z.seen()).toEqual(OPEN);
  });
  it('a value that is never read is given up after half an hour', async () => {
    const z = zama({});
    await z.read('0xa');
    z.at(1799);
    await z.f.probe();
    expect(z.f.reads).toBe(false);
    z.at(1830);
    await z.f.probe();
    expect(z.seen()).toEqual(TRIAL);
  });
});
describe('T-A2: what a stranger sees', () => {
  /** Every text and number in a view, with the way to it. */
  const leaves = (v: unknown, path = ''): [string, string][] =>
    v !== null && typeof v === 'object' ? Object.entries(v).flatMap(([k, x]) => leaves(x, `${path}.${k}`)) : [[path, String(v)]];

  it('never an amount, the quote, its salt or the memo; of an own order neither payment nor opening', async () => {
    let seed = 7;
    const pick = (n: number): number => {
      seed = (seed * 48271) % 2147483647;
      return seed % n;
    };
    const states = new Set<string>();
    for (let round = 0; round < 24; round++) {
      const t = await apiBench();
      t.zcash.tip = 4_123_456; // no number of the other chain looks like it
      await t.go(6);
      const own = round % 2 === 1;
      const zatoshi = String(30_011 + pick(29_000));
      const v = visitor({ mode: own ? 'own' : 'demo', zatoshi, wantsGas: pick(2) === 0 });
      const { id } = t.create(v);
      const trouble = pick(6);
      const look = () => {
        const open: RunView = t.view(id);
        const mine = t.view(id, v);
        states.add(`${own}${mine.state}`);
        expect([open.signedQuote, open.received]).toEqual([undefined, undefined]);
        const secrets = new Set([zatoshi]);
        const q = mine.signedQuote?.quote;
        if (q) for (const s of [q.zatoshi, q.payout, q.salt, q.memo, mine.signedQuote!.signature, String(q.payByHeight), String(q.expiry)]) secrets.add(s);
        if (own) {
          expect([open.payment, open.opening]).toEqual([undefined, undefined]);
          for (const s of [mine.payment?.txid, mine.payment?.blockHash, mine.opening?.payKey, ...(mine.received ?? []).flatMap((r) => [r.zat, r.txid])]) if (s) secrets.add(s);
          for (const r of mine.received ?? []) states.add(r.code);
          if (mine.payment?.height && mine.payment.height !== open.zcashTip) secrets.add(String(mine.payment.height));
        }
        for (const [path, text] of leaves(open)) {
          if (path === '.orderId' || path === '.zcashTip') continue; // the memo is CR1: and this public id
          const hash = /^(0x)?[0-9a-f]{32,}$/.test(text); // a few digits are in it by chance
          for (const s of secrets) if (!hash || s.length > 12) expect(`${path}=${text}`).not.toContain(s);
        }
        if (own) {
          expect(['RESERVING', 'RESERVED', 'NO_INVENTORY', 'EXPIRED', 'FAILED', ...(open.settle ? ['SETTLING', 'SETTLED'] : [])]).toContain(open.state);
          expect(open.seq).toBe(open.events.at(-1)!.seq);
        } else expect(open.seq).toBe(mine.seq);
        for (const e of open.events) expect(EVENT_CODES).toContain(e.code);
      };
      const go = async (n: number) => {
        for (let i = 0; i < n; i++) (await t.go(), look());
      };
      look();
      if (trouble === 0) t.chain.free = 0n;
      await go(4);
      if (t.view(id).state === 'RESERVED') {
        const q = t.view(id, v).signedQuote!.quote;
        if (own) {
          // Too little first, in some rounds nothing else; then in others the exact amount, or that amount too late.
          if (trouble <= 2) t.zcash.add([{ memo: q.memo, zat: 29_000 + pick(900) }], null, sha256(q.orderId).slice(2));
          await go(1);
          if (trouble === 3) t.zcash.tip = q.payByHeight + 1;
          if (trouble !== 1) t.zcash.add([{ memo: q.memo, zat: Number(zatoshi) }], null, q.orderId.slice(2));
        } else t.api.pay(id, v.secret);
        await go(3);
        if (trouble === 2) t.chain.maxSettlesPerHour = 0;
        if (trouble === 3) t.chain.dripFails = true;
        t.zcash.tip += pick(5);
        t.mine(id, 0);
        await go(2);
        t.zcash.tip += 7;
        await go(6);
      }
      vi.useRealTimers();
    }
    for (const s of ['falseSETTLED', 'trueSETTLED', 'trueRESERVED', 'falseNO_INVENTORY', 'trueCONFIRMING', 'payment_short', 'payment_late']) expect([...states]).toContain(s);
  });
});
