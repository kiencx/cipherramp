// What the browser finds out itself about the Zcash payment and the release, and how the slip reads until then.
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Slip } from '../components/slip';
import type { RunSession, Snapshot } from '../lib/run-session';
import { fromSession, noticeFor } from '../lib/slip';
import type { Scenario } from '../mock/scenarios';
import { desk, settled, until } from './support/desk';
import { someAddress } from './support/world';

const over = (x: Snapshot) => ['ok', 'refused', 'unavailable'].includes(x.proof.state);
const run = async (scenario: Scenario, own = false) => {
  const d = desk(scenario);
  const s = d.open();
  await s.start(own ? { recipient: someAddress(), zatoshi: 50_000n } : undefined);
  return { d, s };
};
const markup = (x: Snapshot, s: RunSession) =>
  renderToStaticMarkup(createElement(Slip, { model: fromSession(x), notice: noticeFor(x, s.now()), now: s.now, openReader: async () => { throw new Error('not asked'); } }));
/** The stamps on the slip, and whether each is only what the desk says. */
const stamps = (html: string) => Object.fromEntries([...html.matchAll(/data-stamp="([^"]+)"( data-said="true")?/g)].map((m) => [m[1], m[2] ? 'said' : 'checked']));
const UNCHECKED = 'So says the desk.';
const asked = (d: ReturnType<typeof desk>) => d.sent.filter((x) => x.url.startsWith('/api/zcash/tx/')).map((x) => x.url.split('/').at(-1));

describe.concurrent('a run whose payment is where the desk says', () => {
  it.each([false, true])('is confirmed by this browser from both chains (own order: %s)', async (own) => {
    const { d, s } = await run('happy', own);
    const states: [Snapshot, string][] = [];
    s.subscribe(() => states.push([s.snapshot(), '']));
    const x = await until(s, (y) => settled(y) && over(y));
    expect(x.proof).toMatchObject({ state: 'ok', why: null, released: true, seen: { txid: x.view!.payment!.txid, height: x.view!.payment!.height } });
    expect(noticeFor(x, s.now())).toBeNull();
    const html = markup(x, s);
    expect(stamps(html)).toEqual({ LOCKED: 'checked', PAID: 'checked', '3 OF 3': 'checked', RELEASED: 'checked' });
    expect(html).not.toContain(UNCHECKED);
    expect(html).toContain('The release names exactly the Zcash payment above');
    // Nothing is called checked before it was, in any state on the way.
    for (const [y] of states) {
      const m = fromSession(y);
      if (m.pay && m.pay.block !== null) expect(y.proof.seen).toMatchObject({ txid: y.view!.payment!.txid, height: y.view!.payment!.height, blockHash: y.view!.payment!.blockHash });
      if (m.pay?.checked || m.tape?.checked || m.release?.named) expect(y.proof.state).toBe('ok');
      if (y.proof.state !== 'ok' && m.pay?.mined) expect(stamps(markup(y, s)).PAID).toBe('said');
    }
    // Already during the wait it found the transaction, which says nothing yet about whose payment it is.
    const early = states.find(([y]) => fromSession(y).pay?.block && !y.view?.settle)![0];
    expect(markup(early, s).replace(/<[^>]*>/g, '')).toMatch(/Your browser found this transaction in block 4,772,\d{3}, through a public Zcash server\. Which order it pays for is the desk’s word, until this browser has checked the release\./);
    expect(html).not.toContain('Which order it pays for');
    expect(new Set(asked(d))).toEqual(new Set([x.view!.payment!.txid]));
    expect(asked(d).length).toBeLessThan(8);
  });
  it('somebody else’s look at a demo run is checked too; at an own order it learns and asks nothing about the payment', async () => {
    const demo = await run('happy');
    const mine = await until(demo.s, settled);
    const other = demo.d.open();
    other.watch(mine.view!.runId);
    const x = await until(other, over);
    expect(x.proof.state).toBe('ok');
    expect(stamps(markup(x, other))).toEqual({ LOCKED: 'checked', PAID: 'checked', '3 OF 3': 'checked', RELEASED: 'checked' });

    const own = await run('happy', true);
    const holder = await until(own.s, (y) => settled(y) && over(y));
    const before = asked(own.d).length;
    const stranger = own.d.open();
    stranger.watch(holder.view!.runId);
    const y = await until(stranger, over);
    expect(y.proof).toEqual({ state: 'ok', why: null, seen: null, released: true });
    expect(asked(own.d).length).toBe(before);
    expect(stamps(markup(y, stranger))).toEqual({ LOCKED: 'checked', RELEASED: 'checked' });
    expect(JSON.stringify(y, (_, v) => (typeof v === 'bigint' ? String(v) : v))).not.toContain(holder.view!.payment!.txid);
  });
});

/** One change to the payment (or the opening) in everything the desk says about its runs. */
const told = (f: (v: Record<string, any>) => Record<string, any>) => (url: string, b: Record<string, any>) => (url.includes('/api/runs/') && b.view ? { ...b, view: f(b.view) } : b);

describe.concurrent('a desk that lies about the payment or the release', () => {
  it('names a payment into a pool that is not shielded', async () => {
    const d = desk('happy', { alter: told((v) => (v.payment ? { ...v, payment: { ...v.payment, pool: 'transparent' } } : v)) });
    const s = d.open();
    await s.start();
    const x = await until(s, over);
    expect(x.proof).toMatchObject({ state: 'refused', why: 'the desk names a pool that is not shielded' });
  });
  it.each([
    ['another output of the true transaction', told((v) => (v.payment ? { ...v, payment: { ...v.payment, index: v.payment.index + 1 } } : v)), 'refused'],
    ['another opening', told((v) => (v.opening ? { ...v, opening: { payKey: `0x${'77'.repeat(32)}` } } : v)), 'refused'],
    ['no opening', told(({ opening: _, ...v }) => v), 'unavailable'],
  ] as const)('names %s: the transaction is in its block, and PAID stays what the desk says at every moment', async (_, alter, end) => {
    const d = desk('happy', { alter });
    const s = d.open();
    const seen: Record<string, string>[] = [];
    s.subscribe(() => seen.push(stamps(markup(s.snapshot(), s))));
    await s.start();
    const x = await until(s, (y) => over(y) && y.arrival.state === 'ok');
    expect(x.proof.state).toBe(end);
    expect(x.proof.seen).toMatchObject({ txid: x.view!.payment!.txid, height: x.view!.payment!.height }); // it did look
    expect(seen.some((m) => m.PAID) && seen.some((m) => m['3 OF 3'])).toBe(true);
    expect(seen.flatMap((m) => [m.PAID, m['3 OF 3']])).not.toContain('checked');
  });
  it('the block that was found counts only for the very transaction, height and hash the desk names', async () => {
    const { s } = await run('happy');
    const x = await until(s, over);
    const block = (over: object, proof: object = {}) => {
      const m = fromSession({ ...x, proof: { ...x.proof, ...proof, seen: { ...x.proof.seen!, ...over } } });
      return [m.pay!.block, m.pay!.checked, m.tape!.checked];
    };
    expect(block({})).toEqual([x.view!.payment!.height, true, true]);
    for (const other of [{ txid: 'ab'.repeat(32) }, { height: x.proof.seen!.height + 1 }, { blockHash: 'cd'.repeat(32) }]) expect(block(other)).toEqual([null, false, false]);
    expect(block({}, { state: 'refused' })).toEqual([null, false, false]);
    expect(block({}, { state: 'checking' })).toEqual([x.view!.payment!.height, false, false]);
    const refused = markup({ ...x, proof: { ...x.proof, state: 'refused', why: 'planted' } }, s);
    expect(refused).toContain('So says the desk. Your browser does not confirm it.');
    expect(refused).not.toContain('has not found the transaction itself yet');
  });
  const LIES: [Scenario, RegExp][] = [
    ['false-txid', /the release on BNB Chain names another Zcash payment/], ['other-payment', /the release on BNB Chain names another Zcash payment/],
    ['false-block', /Zcash has another block 4,772,311 than the desk names/], ['no-payment', /that transaction is in no Zcash block/],
    ['other-order', /the named transaction on BNB Chain did not release this order/],
  ];
  it.each(LIES.flatMap(([a, b]) => [[a, b, false], [a, b, true]] as const))('%s: a clear failure on the page (%s, own order: %s)', async (scenario, why, own) => {
    const { s } = await run(scenario, own);
    const x = await until(s, (y) => over(y) && ['ok', 'refused'].includes(y.arrival.state));
    expect(x.proof.state).toBe('refused');
    const notice = noticeFor(x, s.now())!;
    expect(notice).toMatchObject({ action: 'retry-proof', end: true });
    expect(notice.text).toMatch(why);
    expect(notice.text).toMatch(/^Your browser does not confirm what the desk says about this run: /);
    const html = markup(x, s);
    expect(stamps(html)).toMatchObject({ PAID: 'said', '3 OF 3': 'said' });
    expect(html).toContain(UNCHECKED);
    expect(html).not.toContain('The release names exactly');
  });
  it('never shows its block as checked, not even before the end', async () => {
    const { s } = await run('false-block');
    const checked: boolean[] = [];
    s.subscribe(() => checked.push(Boolean(fromSession(s.snapshot()).pay?.checked)));
    const x = await until(s, over);
    expect(x.proof.seen).toMatchObject({ txid: x.view!.payment!.txid, height: x.view!.payment!.height }); // it did look
    expect(checked.length).toBeGreaterThan(5);
    expect(checked).not.toContain(true);
  });
  it('names another height for the true transaction', async () => {
    const lower = (b: Record<string, any>) => (b.view?.payment?.height ? { ...b, view: { ...b.view, payment: { ...b.view.payment, height: b.view.payment.height - 1 } } } : b);
    const d = desk('happy', { alter: (url, b) => (url.includes('/api/runs/') ? lower(b) : b) });
    const s = d.open();
    await s.start();
    const x = await until(s, over);
    expect(x.proof).toMatchObject({ state: 'refused', why: expect.stringMatching(/^Zcash has that transaction in block 4,772,\d{3}, not where the desk says$/) });
  });
  it('names a lock that locked another order: whoever has the link sees that', async () => {
    const other = `0x${'12'.repeat(32)}`;
    const d = desk('happy', { alter: (url, b) => (url.includes('/receipt') && b.reserved ? { ...b, reserved: { ...b.reserved, orderId: other } } : b) });
    const mine = d.open();
    await mine.start();
    const runId = (await until(mine, (y) => y.view !== null)).view!.runId;
    const watcher = d.open();
    watcher.watch(runId);
    const x = await until(watcher, over);
    expect(x.proof).toMatchObject({ state: 'refused', why: 'the named transaction on BNB Chain did not lock this order' });
    expect(Object.values(stamps(markup(x, watcher)))).not.toContain('checked');
  });
  it('is caught by whoever has the link as well', async () => {
    const { d, s } = await run('false-block');
    const mine = await until(s, over);
    const other = d.open();
    other.watch(mine.view!.runId);
    const x = await until(other, over);
    expect(noticeFor(x, other.now())).toMatchObject({ end: true, text: expect.stringContaining('than the desk names') });
  });
});

describe.concurrent('a public Zcash server that is silent', () => {
  it.each([false, true])('is no failure: not checked, with a way to try again that helps (own order: %s)', async (own) => {
    const { s } = await run('zcash-silent', own);
    const x = await until(s, (y) => settled(y) && over(y));
    expect(x.proof).toMatchObject({ state: 'unavailable', released: true, seen: null });
    expect(noticeFor(x, s.now())).toEqual({ text: 'Not checked: the public Zcash server is not answering. What this slip says about the payment on Zcash is the word of the desk.', action: 'retry-proof', end: false });
    const html = markup(x, s);
    expect(stamps(html)).toEqual({ LOCKED: 'checked', PAID: 'said', '3 OF 3': 'said', RELEASED: 'checked' });
    expect(html).toContain(UNCHECKED);
    expect(html).toContain('Done in');
    await new Promise((r) => setTimeout(r, 700)); // the server is back
    await s.checkProof();
    expect(s.snapshot().proof.state).toBe('ok');
    expect(noticeFor(s.snapshot(), s.now())).toBeNull();
  });
  it('is said to whoever has the link too', async () => {
    const { d, s } = await run('zcash-silent');
    const mine = await until(s, (y) => y.view !== null);
    const other = d.open();
    other.watch(mine.view!.runId);
    const x = await until(other, over);
    expect(x.proof.state).toBe('unavailable');
    expect(noticeFor(x, other.now())).toMatchObject({ action: 'retry-proof', end: false, text: expect.stringMatching(/^Not checked: the public Zcash server is not answering\./) });
  });
  it('BNB Chain silent as well: the release is only what the desk says', async () => {
    const d = desk('happy', { alter: (url, b) => (url.includes('/receipt') && b.settled ? { ...b, final: false } : b) });
    const s = d.open();
    await s.start();
    const x = await until(s, (y) => over(y) && y.arrival.state === 'unavailable');
    expect(x.proof).toMatchObject({ state: 'unavailable', released: false, why: 'a public server of BNB Chain is not answering or is behind' });
    expect(stamps(markup(x, s))).toMatchObject({ LOCKED: 'checked', PAID: 'said', RELEASED: 'said' });
  });
  it('BNB Chain silent about the lock only: whoever has the link is not told that the release was checked', async () => {
    let on = false;
    const d = desk('happy', { alter: (url, b) => (on && url.includes('/receipt') && b.reserved ? { ...b, final: false } : b) });
    const mine = d.open();
    await mine.start();
    const { runId } = (await until(mine, settled)).view!;
    on = true;
    const other = d.open();
    other.watch(runId);
    const x = await until(other, over);
    expect(x.proof).toMatchObject({ state: 'unavailable', released: false, why: 'a public server of BNB Chain is not answering or is behind' });
    expect(Object.values(stamps(markup(x, other)))).not.toContain('checked');
  });
  it.each([
    ['is behind the desk', '/zcash/tx/', (b: Record<string, any>) => ({ height: null, blockHash: null, tip: b.tip - 3 }), 'the public Zcash server is behind'],
    ['is asked about a payment the desk does not open', '/api/runs/', (b: Record<string, any>) => ({ view: { ...b.view, opening: undefined } }), 'the desk has not shown which payment the release names'],
    ['is not asked, because the desk names no payment', '/api/runs/', (b: Record<string, any>) => ({ view: { ...b.view, payment: undefined } }), 'the desk has not named the payment'],
  ] as const)('one that %s: not checked either', async (_, path, change, why) => {
    let on = true;
    const d = desk('happy', { alter: (url, b) => (on && url.includes(path) && !b.error ? change(b) : b) });
    const s = d.open();
    await s.start();
    const x = await until(s, (y) => settled(y) && over(y));
    expect(x.proof).toMatchObject({ state: 'unavailable', why });
    expect(stamps(markup(x, s)).PAID ?? 'said').toBe('said');
    on = false;
    await s.checkProof();
    expect(s.snapshot().proof.state).toBe('ok');
  });
});
