// Whole runs of lib/run-session.ts against the mock desk: what the browser accepts, refuses, sends and says.
import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { isOver } from '@cipherramp/protocol/api';
import { randomZat, type RunSession, type Snapshot } from '../lib/run-session';
import { usd, zec } from '../lib/format';
import { fromSession, noticeFor, receiptOf, SLOW_RESERVE_MS, tapeLines } from '../lib/slip';
import { type Scenario, SCENARIOS } from '../mock/scenarios';
import { desk, settled, until } from './support/desk';
import { someAddress } from './support/world';

/** The part of a view that anyone may ask for. */
async function publicView(d: ReturnType<typeof desk>, id: string) {
  const s = d.open();
  s.watch(id);
  const x = await until(s, (y) => y.view !== null);
  s.close();
  return x;
}

describe('a run that works', () => {
  const d = desk('happy');
  let s: RunSession;
  let x: Snapshot;
  beforeAll(async () => {
    s = d.open();
    await s.start();
    x = await until(s, settled);
  });
  it('ends with the quoted amount, read by this browser, after one request to pay', () => {
    expect(x.arrival).toMatchObject({ state: 'ok', value: x.signed!.quote.payout, gas: x.signed!.quote.drip });
    expect(x.lock.value).toBe(x.signed!.quote.payout);
    expect(d.pays()).toBe(1);
    expect(noticeFor(x, s.now())).toBeNull();
    expect(fromSession(x)).toMatchObject({ over: true, tape: { confirmations: 3 }, release: { tx: x.view!.settle!.tx } });
  });
  it('asks for the payment only after it has read the lock', () => {
    const order = d.sent.map((y) => y.url);
    expect(order.findIndex((u) => u.endsWith('/pay'))).toBeGreaterThan(order.findIndex((u) => u.endsWith('/decrypt')));
  });
  it('sends no private key and no decrypted value', () => {
    const saved = JSON.parse([...d.store.values()][0]!) as Record<string, string>;
    const all = JSON.stringify(d.sent.map((y) => [y.url, y.init.body, y.init.headers]));
    for (const k of ['recipientKey', 'checkerKey']) {
      expect(saved[k]).toMatch(/^0x[0-9a-f]{64}$/);
      expect(all).not.toContain(saved[k]!.slice(2));
    }
    expect(all).not.toContain(String(x.signed!.quote.payout));
  });
  it('gives a receipt without a key, marked as mock', () => {
    const text = JSON.stringify(receiptOf(x, true), (_, v) => (typeof v === 'bigint' ? String(v) : v));
    const saved = JSON.parse([...d.store.values()][0]!) as Record<string, string>;
    for (const k of ['recipientKey', 'checkerKey', 'runSecret']) expect(text).not.toContain(saved[k]!.slice(2));
    expect(JSON.parse(text)).toMatchObject({ mock: true, settle: { nullifier: x.view!.settle!.nullifier, nullifierComputedHere: x.view!.settle!.nullifier } });
    expect(receiptOf(x, false)).not.toHaveProperty('mock');
  });
  it('shows somebody else no amount', async () => {
    const other = await publicView(d, x.view!.runId);
    const text = JSON.stringify(other, (_, v) => (typeof v === 'bigint' ? String(v) : v));
    expect(other.view!.signedQuote).toBeUndefined();
    const q = x.signed!.quote;
    for (const secret of [q.memo, q.salt, zec(q.zatoshi), usd(q.payout)]) expect(text).not.toContain(secret);
    // As a value of its own: five digits also turn up by chance inside a time or a hash.
    for (const n of [q.payout, q.zatoshi]) expect(text).not.toMatch(new RegExp(`(?<![0-9a-fA-Fx])${n}(?![0-9a-fA-F])`));
    expect(fromSession(other)).toMatchObject({ kind: 'watched', over: true });
    expect(fromSession(other).quote).toBeUndefined();
  });
});

describe.concurrent('a desk that lies never gets the request to pay', () => {
  const lies = (Object.keys(SCENARIOS) as Scenario[]).filter((k) => k.startsWith('lie-'));
  it('there is a lie for every field a desk could change', () => expect(lies.length).toBe(12));
  it.each(lies)('%s', async (scenario) => {
    const d = desk(scenario);
    const s = d.open();
    await s.start();
    const x = await until(s, (y) => y.phase === 'stopped');
    expect(d.pays()).toBe(0);
    expect(x.signed).toBeNull();
    expect(fromSession(x).quote).toBeUndefined(); // the page never shows the false quote as signed
    expect(noticeFor(x, s.now())!.text).toMatch(/^Your browser refused this quote: .*\. Nothing was paid\.$/);
  });
});

const doc = readFileSync(new URL('../../docs/DESIGN-G2.md', import.meta.url), 'utf8').replace(/\s+/g, ' ');
/** The first sentences of a notice stand in the design with these words. */
const inDesign = (text: string) => doc.includes(text.replace(/’/g, "'"));

describe.concurrent('section 8, in the words of the design', () => {
  const notice = (scenario: Scenario, done: (x: Snapshot) => boolean) => async () => {
    const d = desk(scenario);
    const s = d.open();
    await s.start();
    const x = await until(s, done);
    s.close();
    return { d, s, x, text: noticeFor(x, s.now())?.text ?? '' };
  };
  it('a lock of 0', async () => {
    const { d, text } = await notice('zero-lock', (x) => x.phase === 'stopped')();
    expect(text).toBe('The desk cannot fill this order right now. Your browser saw a lock of 0 and did not pay.');
    expect(inDesign(text)).toBe(true);
    expect(d.pays()).toBe(0);
  });
  it.each(['reserve-hangs', 'reserve-failed'] as const)('%s', async (scenario) => {
    const { d, text } = await notice(scenario, (x) => x.gaveUp || x.view?.state === 'FAILED')();
    expect(inDesign(text)).toBe(true);
    expect(text).toContain('The reservation did not complete. Nothing was paid.');
    expect(d.pays()).toBe(0);
  });
  it('a reservation that BNB Chain does not confirm: the page says what it waits for, and only then', async () => {
    const { x: before, s } = await notice('reserve-hangs', (y) => y.view?.state === 'RESERVING')();
    const sent = s.now();
    expect(noticeFor(before, sent + 2 * SLOW_RESERVE_MS)).toBeNull(); // it waits for its turn, and nothing was sent
    const x: Snapshot = { ...before, events: [...before.events, { seq: 99, at: sent, code: 'reserve_sent' }] };
    expect(noticeFor(x, sent + SLOW_RESERVE_MS)).toBeNull();
    const late = noticeFor(x, sent + SLOW_RESERVE_MS + 1)!;
    expect(late.end).toBe(false);
    expect(inDesign(late.text)).toBe(true);
    expect(noticeFor({ ...x, lost: true }, sent + SLOW_RESERVE_MS + 1)!.text).toMatch(/^The live desk is not answering/);
  });
  /** The run was admitted `sec` seconds earlier than the desk says; from `silentFrom` on (ms) the desk gives no answer. */
  const waiting = async (sec: number, silent: () => boolean) => {
    const early = (b: Record<string, any>) => (b.view ? { ...b, view: { ...b.view, events: b.view.events.map((e: { at: number; code: string }) => (e.code === 'admitted' ? { ...e, at: e.at - sec * 1000 } : e)) } } : b);
    const d = desk('reserve-hangs', { alter: (_, b) => early(b), loseAnswer: (_, s) => /^\/api\/runs\/./.test(s.url) && silent() });
    const s = d.open();
    await s.start();
    return s;
  };
  it('while the desk answers, it decides how long a reservation may take: 19 minutes are no reason to stop, 21 are', async () => {
    const s = await waiting(19 * 60 - 120, () => false); // a minute of room before the 20: a busy machine loses real time, which the mock multiplies
    await until(s, (y) => y.view?.state === 'RESERVING' && s.now() - y.events.find((e) => e.code === 'admitted')!.at > 18.5 * 60_000);
    expect(s.snapshot().gaveUp).toBe(false);
    const x = await until(s, (y) => y.phase === 'stopped' || isOver(y.view?.state ?? 'QUEUED'));
    expect([x.gaveUp, x.view!.state]).toEqual([false, 'FAILED']); // the desk ended it, two minutes after the start
    const late = await until(await waiting(21 * 60, () => false), (y) => y.phase === 'stopped');
    expect([late.gaveUp, late.view!.state]).toEqual([true, 'RESERVING']);
  });
  it('one or two lost answers late in a long reservation do not end it; a desk that stays silent does', async () => {
    let from = Infinity;
    const s = await waiting(280, () => Date.now() > from);
    await until(s, (y) => y.view?.state === 'RESERVING');
    from = Date.now();
    const x = await until(s, (y) => y.lost);
    expect(x.gaveUp).toBe(false);
    from = Infinity;
    await until(s, (y) => !y.lost);
    from = Date.now();
    const y = await until(s, (z) => z.gaveUp || isOver(z.view!.state));
    expect([y.gaveUp, y.view!.state]).toEqual([true, 'RESERVING']);
    expect(Date.now() - from).toBeGreaterThan(90_000 / 40 - 100);
    expect(noticeFor(y, s.now())!.text).toContain('The reservation did not complete. Nothing was paid.');
  });
  it('the relayer is down before the lock check', async () => {
    const { d, text, x } = await notice('relayer-down-lock', (y) => y.lock.state === 'unavailable')();
    expect(inDesign(text)).toBe(true);
    expect(d.pays()).toBe(0);
    expect(x.lock.value).toBeNull();
  });
  it('the relayer is down after the release; trying again helps', async () => {
    const d = desk('relayer-down-balance');
    const s = d.open();
    await s.start();
    const x = await until(s, (y) => y.arrival.state === 'unavailable');
    expect(noticeFor(x, s.now())).toMatchObject({ action: 'retry-arrival' });
    expect(inDesign('The decryption service is not answering, so your browser cannot show the number yet.')).toBe(true);
    await s.checkArrival();
    expect((await until(s, settled)).arrival.value).toBe(x.signed!.quote.payout);
  });
  it.each([
    ['not-paid', (x: Snapshot) => x.view?.state === 'NOT_PAID'],
    ['zcash-down', (x: Snapshot) => x.view?.problem?.code === 'zcash_unreachable'],
    ['settler-no-gas', (x: Snapshot) => x.view?.problem?.code === 'release_delayed'],
    ['drip-failed', (x: Snapshot) => x.arrival.state === 'ok'],
    ['blocked', (x: Snapshot) => x.view?.problem?.code === 'recipient_blocked'],
  ] as const)('%s', async (scenario, done) => {
    const { d, text } = await notice(scenario, done)();
    expect(text).not.toBe('');
    expect(inDesign(text.replace(/\.$/, ''))).toBe(true);
    expect(d.pays()).toBe(1);
  });
  it('the release limit of the hour', async () => {
    const { text, x, s } = await notice('rate-limited', (y) => y.view?.state === 'RELEASE_QUEUED')();
    expect(text).toMatch(/Release at \d\d:00 UTC, in \d\d:\d\d\.$/);
    expect(inDesign(text.split(' Release at')[0]!)).toBe(true);
    expect(x.view!.releaseAt! - s.now()).toBeLessThanOrEqual(3_600_000);
  });
  it('a replaced block is struck out and the count starts again', async () => {
    const { x } = await notice('reorg', settled)();
    expect(tapeLines(x.events).map((l) => l.n)).toEqual([null, 1, 2, 3]);
  });
  it('waits in the queue, then runs', async () => {
    const d = desk('queue');
    const s = d.open();
    await s.start();
    expect(fromSession(await until(s, (y) => y.view?.state === 'QUEUED')).queue).toMatchObject({ position: 1 });
    await until(s, settled);
  });
  it('a refused start leaves no key behind', async () => {
    for (const [scenario, kind] of [['visitor-limit', 'visitor'], ['full', 'queueFull'], ['unreachable', 'unavailable']] as const) {
      const d = desk(scenario);
      const s = d.open();
      await s.start();
      expect(s.snapshot()).toMatchObject({ phase: 'idle', startError: { kind } });
      expect(d.store.size).toBe(0);
    }
  });
});

describe.concurrent('the last checks of a run, one lie each', () => {
  const ended = (x: Snapshot) => x.arrival.state === 'ok' || x.arrival.state === 'refused';
  const start = async (scenario: Scenario, own: boolean) => {
    const d = desk(scenario);
    const s = d.open();
    await s.start(own ? { recipient: someAddress(), zatoshi: 50_000n } : undefined);
    return { d, s };
  };
  it.each([
    ['other-order', false, 'that transaction did not release this order'], ['other-order', true, 'that transaction did not release this order'],
    ['other-token', false, 'the order pays another token'], ['other-token', true, 'the order pays another token'],
    ['short-release', false, 'the balance is not the quoted amount'], ['short-release', true, 'the released amount is not the quoted one'],
  ] as const)('%s (own order: %s): refused, because %s', async (scenario, own, why) => {
    const { s } = await start(scenario, own);
    const x = await until(s, ended);
    expect(x.arrival).toMatchObject({ state: 'refused', why, value: null });
    expect(fromSession(x)).toMatchObject({ over: false, arrival: { read: 'no', value: null } });
    const y = await until(s, (z) => ['ok', 'refused'].includes(z.proof.state));
    expect(noticeFor(y, s.now())).toMatchObject({ end: true, text: expect.stringMatching(/^Your browser does not confirm /) });
  });
  it('after a reload the request to pay opens only while the order is reserved on chain, whatever the desk says', async () => {
    const { d, s } = await start('order-gone', true);
    const x = await until(s, (y) => fromSession(y, 60_000).request?.state === 'open');
    s.close();
    await new Promise((r) => setTimeout(r, Math.max(0, (x.startedAt! + 62_000 - s.now()) / 40)));
    const again = d.open();
    let open = false;
    again.subscribe(() => (open ||= fromSession(again.snapshot(), 60_000).request?.state === 'open'));
    expect(await again.resume()).toBe(true);
    const y = await until(again, (z) => z.lock.state === 'ok' && z.tip !== null && z.view !== null);
    again.close();
    expect(y.view!.state).toBe('RESERVED');
    expect(y.lock.value).toBe(y.signed!.quote.payout);
    expect(y.accepted!.open).toBe(false);
    expect(fromSession(y, 60_000).request!.state).toBe('over');
    expect(open).toBe(false);
  });
  it.each([false, true])('a release of less than the quote that the desk itself noticed: failed, and said so (own order: %s)', async (own) => {
    const { d, s } = await start('underpaid', own);
    const x = await until(s, (y) => ended(y) && y.view!.state === 'FAILED');
    const text = noticeFor(x, s.now())!.text;
    expect(noticeFor(x, s.now())!.end).toBe(true);
    expect(text).toMatch(/^The release went through, but it moved less than the quoted amount\. This run failed\./);
    expect(inDesign(text)).toBe(true);
    const m = fromSession(x);
    expect([m.over, m.seconds]).toEqual([false, null]);
    const other = await publicView(d, x.view!.runId);
    expect(noticeFor(other, s.now())!.text).toBe(own ? 'This run stopped because of a problem.' : text);
  });
});

describe.concurrent('reloads and lost answers', () => {
  it.each(['RESERVING', 'RESERVED', 'CONFIRMING', 'SETTLED'] as const)('a reload while %s goes on with the same run, paid once', async (state) => {
    const d = desk('happy');
    const first = d.open();
    await first.start();
    const x = await until(first, (y) => y.view?.state === state || Boolean(y.view && isOver(y.view.state)));
    first.close();
    const second = d.open();
    expect(await second.resume()).toBe(true);
    const y = await until(second, settled);
    expect(y.view!.runId).toBe(x.view!.runId);
    expect(y.recipient).toBe(x.recipient);
    expect(y.events.filter((e) => e.code === 'pay_accepted')).toHaveLength(1);
    expect(d.sent.filter((s) => s.url === '/api/runs')).toHaveLength(1);
  });
  it('two of five answers of the API are lost', async () => {
    const d = desk('happy', { loseAnswer: (n, s) => !s.url.includes('/mock/') && (n * 7919) % 13 < 5 });
    const s = d.open();
    await s.start();
    const x = await until(s, settled);
    expect(x.events.map((e) => e.seq)).toEqual(x.events.map((_, i) => i + 1));
    expect(x.events.filter((e) => e.code === 'pay_accepted')).toHaveLength(1);
  });
  it('resume finds nothing in a new tab, and not the run of another address', async () => {
    const d = desk('happy');
    expect(await d.open().resume()).toBe(false);
    const s = d.open();
    await s.start();
    s.close();
    expect(await d.open().resume('0'.repeat(32))).toBe(false);
  });
});

it('demo amounts are spread over the whole range', () => {
  const n = Array.from({ length: 4000 }, () => Number(randomZat()));
  expect(Math.min(...n)).toBeGreaterThanOrEqual(30_000);
  expect(Math.max(...n)).toBeLessThanOrEqual(60_000);
  expect(Math.min(...n)).toBeLessThan(30_200);
  expect(Math.max(...n)).toBeGreaterThan(59_800);
  expect([randomZat(5, 6), randomZat(7, 7)].every((z) => z >= 5n && z <= 7n)).toBe(true);
});
