// cr-payer: DESIGN-G2 sections 5.1, 6.3, 7.5 and H4.
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, onTestFinished } from 'vitest';
import { type JobRequest, MAX_JOBS_PER_HOUR, PayerService, USABLE_NOTE } from '../../src/payer/service.ts';
import { payerClient, servePayer } from '../../src/payer/socket.ts';
import { Payer } from '../../src/zcash/payer.ts';
import { txid } from '../support/fakes.ts';
import { FakeNetwork, FakePayerWallet } from '../support/payer.ts';

const dir = mkdtempSync(join(tmpdir(), 'cr-pay-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let files = 0;
const PAY_TO = 'utest1desk';
const job = (n: number, over: Partial<JobRequest> = {}): JobRequest => ({ orderId: `0x${txid(n)}`, to: PAY_TO, zat: '30000', memo: `CR1:${txid(n)}`, payByHeight: 1036, ...over });

function bench(w = new FakePayerWallet(), db = join(dir, `${++files}.db`)) {
  let now = 1_800_000_000_000;
  const events: string[] = [];
  const service = new PayerService({ db, payer: new Payer(db, w, w.net, { pollMs: 1 }), wallet: w, own: 'utest1own', payTo: PAY_TO, log: (e) => void events.push(e), now: () => now, retryMs: 1000 });
  return { w, db, service, events, pass: (ms: number) => void (now += ms) };
}
type B = ReturnType<typeof bench>;
/** Ticks until `done`, giving the work in the background its time. */
async function until(b: B, done: () => boolean) {
  for (let i = 0; !done(); i++) {
    if (i > 2000) throw new Error('it never came to that');
    b.pass(100);
    await b.service.tick();
    await new Promise((r) => setTimeout(r, 1));
  }
}

describe('jobs', () => {
  it('takes a good one, answers at once, pays it in the background and says how far it is', async () => {
    const b = bench();
    b.w.net.mineAfter = 5;
    expect(b.service.accept(job(1))).toMatchObject({ kind: 'new', job: { state: 'accepted', txid: null } });
    const seen = new Set<string>();
    await until(b, () => seen.add(b.service.job(job(1).orderId)!.state).has('mined'));
    expect([...seen]).toEqual(['accepted', 'sent', 'mined']);
    expect(b.service.job(job(1).orderId.toUpperCase().replace('0X', '0x'))).toMatchObject({ state: 'mined', txid: txid(0xa001) });
    expect([b.w.net.builds, b.w.net.arrived.size]).toEqual([1, 1]);
  });

  it.each([
    ['another address', { to: 'utest1thief' }], ['one zatoshi too much', { zat: '60001' }], ['nothing', { zat: '0' }], ['a negative amount', { zat: '-1' }], ['a fraction', { zat: '1.5' }],
    ['a number for text', { zat: 30000 as never }], ['the memo of another order', { memo: `CR1:${txid(2)}` }], ['no memo', { memo: '' }], ['a path as order id', { orderId: '0x../../x' as never }],
    ['an upper case id', { orderId: `0x${'AB'.repeat(32)}` as never, memo: `CR1:${'ab'.repeat(32)}` }], ['a window without end', { payByHeight: 1000 + 63 }], ['no height', { payByHeight: undefined as never }], ['half a block', { payByHeight: 1036.5 }],
  ] as [string, Partial<JobRequest>][])('refuses %s, whoever asks', async (_, over) => {
    const b = bench();
    expect(b.service.accept(job(1, over))).toMatchObject({ kind: 'refused' });
    await b.service.tick();
    await b.service.settled();
    expect([b.w.net.builds, b.service.health().open]).toEqual([0, 0]);
  });
  it('takes the largest amount and the longest window', () => {
    const b = bench();
    expect(b.service.accept(job(1, { zat: '60000', payByHeight: 1062 })).kind).toBe('new');
    for (const bad of [null, 5, 'x', []]) expect(b.service.accept(bad as never).kind).toBe('refused');
  });
  it('takes none while the wallet is not scanned, but still knows the old ones', () => {
    const b = bench();
    b.service.accept(job(1));
    b.w.complete = false;
    expect(b.service.accept(job(2)).kind).toBe('not-ready');
    expect(b.service.accept(job(1)).kind).toBe('known');
  });

  it('the same job again is the same job; other terms for its order are refused', async () => {
    const b = bench();
    b.service.accept(job(1));
    await until(b, () => b.service.job(job(1).orderId)!.state === 'mined');
    expect(b.service.accept(job(1))).toMatchObject({ kind: 'known', job: { state: 'mined' } });
    for (const other of [{ zat: '30001' }, { payByHeight: 1037 }]) expect(b.service.accept(job(1, other)).kind).toBe('conflict');
    expect(b.w.net.builds).toBe(1);
  });

  it('works on a job once at a time, however often it looks', async () => {
    const w = new FakePayerWallet();
    let calls = 0;
    const payer = { pay: async () => (calls++, new Promise<never>(() => {})) };
    const service = new PayerService({ db: join(dir, `${++files}.db`), payer, wallet: w, own: 'o', payTo: PAY_TO, log: () => {} });
    service.accept(job(1));
    for (let i = 0; i < 5; i++) await service.tick();
    expect([calls, service.health().open]).toEqual([1, 1]);
    service.accept(job(2)); // one that hangs does not hold up the next
    await service.tick();
    expect(calls).toBe(2);
  });

  it('takes 30 in an hour, and more when the first are an hour old', () => {
    const b = bench();
    for (let i = 1; i <= MAX_JOBS_PER_HOUR; i++) {
      expect(b.service.accept(job(i)).kind).toBe('new');
      b.pass(1000);
    }
    expect(MAX_JOBS_PER_HOUR).toBe(30);
    expect(b.service.accept(job(99)).kind).toBe('too-many');
    expect(b.service.accept(job(1)).kind).toBe('known'); // not a new one
    b.pass(3_600_000 - 30_000 - 1);
    expect(b.service.accept(job(99)).kind).toBe('too-many');
    b.pass(1);
    expect(b.service.accept(job(99)).kind).toBe('new');
    expect(b.service.accept(job(98)).kind).toBe('too-many');
  });

  it('a job survives a restart, also between accepting and sending, and is paid once', async () => {
    const net = new FakeNetwork();
    net.mineAfter = 3;
    const w = new FakePayerWallet(net);
    const first = bench(w);
    first.service.accept(job(1));
    first.service.stop(); // before anything was sent
    const second = bench(w, first.db);
    w.mode = 'crash-before-send';
    await second.service.tick();
    await second.service.settled();
    expect(second.events).toContain('job-interrupted');
    expect(second.service.job(job(1).orderId)!.state).toBe('accepted');
    second.service.stop();
    w.mode = 'ok';
    const third = bench(w, first.db);
    await until(third, () => third.service.job(job(1).orderId)!.state === 'mined');
    expect([net.builds, net.arrived.size]).toEqual([1, 1]);
  });

  it('an outage just as a job is sent: accepted meanwhile, then sent and mined, with one transaction', async () => {
    const b = bench();
    b.w.expiryDelta = 120;
    b.w.net.mineAfter = 15;
    b.w.net.up = false;
    b.service.accept(job(1));
    await until(b, () => b.w.net.tip >= 1012);
    expect(b.service.job(job(1).orderId)).toMatchObject({ state: 'accepted', txid: null });
    b.w.net.up = true;
    const seen = new Set<string>();
    await until(b, () => seen.add(b.service.job(job(1).orderId)!.state).has('mined'));
    expect([...seen].filter((x) => x !== 'accepted')).toEqual(['sent', 'mined']);
    expect([b.w.net.builds, b.w.net.arrived.size, b.w.net.mined()]).toEqual([1, 1, 1]);
  });

  it('a payment that cannot be sent in time ends as not paid, with the reason', async () => {
    const b = bench();
    b.service.accept(job(1, { payByHeight: 1005 }));
    await until(b, () => b.service.job(job(1).orderId)!.state === 'not_paid');
    expect(b.service.job(job(1).orderId)!.why).toContain('blocks are left');
    expect([b.w.net.builds, b.service.health().open]).toEqual([0, 0]);
  });

  it('an unknown outcome is not an end: it is looked at again and can still become paid', async () => {
    const w = new FakePayerWallet();
    const db = join(dir, `${++files}.db`);
    const real = new Payer(db, w, w.net, { pollMs: 1 });
    let calls = 0;
    const payer = { pay: async (...a: Parameters<Payer['pay']>) => (calls++ === 0 ? { kind: 'unknown' as const, why: 'no scan', txid: null, attempts: 0 } : real.pay(...a)) };
    let now = 0;
    const service = new PayerService({ db, payer, wallet: w, own: 'o', payTo: PAY_TO, log: () => {}, now: () => now, retryMs: 1000 });
    service.accept(job(1));
    await service.tick();
    await service.settled();
    expect([service.job(job(1).orderId)!.state, service.health().open]).toEqual(['unknown', 0]);
    now += 999;
    await service.tick();
    expect(calls).toBe(1);
    now += 1;
    await service.tick();
    await service.settled();
    expect(service.job(job(1).orderId)!.state).toBe('mined');
  });
});

describe('notes', () => {
  const BIG = 10_000_000;
  const funded = async (zats: number[]) => {
    const b = bench();
    b.w.fund(txid(0xf00), zats);
    await b.service.tick();
    return b;
  };
  it('makes eight equal notes out of one, and is ready when they are mined', async () => {
    const b = await funded([BIG]);
    b.w.net.mineAfter = 3;
    expect(b.service.health()).toMatchObject({ notes: 1, spendable: BIG, needsSplit: true, splitting: false });
    expect(await b.service.split()).toBe(true);
    expect(b.w.splits).toEqual([{ zat: BigInt((BIG - 100_000) / 8), parts: 8 }]);
    expect(b.service.health()).toMatchObject({ splitting: true, needsSplit: false });
    expect(await b.service.split()).toBe(false);
    await until(b, () => !b.service.health().splitting);
    expect(b.service.health()).toMatchObject({ notes: 8, needsSplit: false });
  });
  it.each([
    ['five usable notes', Array(5).fill(1_000_000), false], ['four', Array(4).fill(1_000_000), true], ['four that are all there is', Array(4).fill(USABLE_NOTE), false],
    ['four usable, the fifth one zatoshi short', [...Array(4).fill(1_000_000), USABLE_NOTE - 1], true], ['nothing', [], false], ['many small ones', Array(20).fill(30_000), true],
  ] as [string, number[], boolean][])('%s: split wanted %s', async (_, zats, wanted) => {
    const b = await funded(zats);
    expect(b.service.health().needsSplit).toBe(wanted);
    if (wanted) {
      await b.service.split();
      const [s] = b.w.splits;
      expect(s!.zat).toBeGreaterThanOrEqual(BigInt(USABLE_NOTE));
      expect(Number(s!.zat) * s!.parts).toBeLessThanOrEqual(zats.reduce((x, y) => x + y, 0) - 100_000);
    }
  });
  it('never while a payment is open or the wallet is not scanned', async () => {
    const b = await funded([BIG]);
    b.w.net.mineAfter = Infinity;
    b.service.accept(job(1));
    expect(await b.service.split()).toBe(false);
    const c = await funded([BIG]);
    c.w.complete = false;
    expect(await c.service.split()).toBe(false);
    expect([b.w.splits, c.w.splits]).toEqual([[], []]);
  });
  it('one that failed is tried again after ten minutes, not at once', async () => {
    const b = await funded([BIG]);
    b.w.mode = 'refused';
    expect(await b.service.split()).toBe(false);
    expect(b.service.health()).toMatchObject({ splitting: false, needsSplit: false });
    b.w.mode = 'ok';
    b.pass(10 * 60_000);
    expect(await b.service.split()).toBe(true);
  });
  it('one that never confirms does not hold up new runs for ever', async () => {
    const b = await funded([BIG]);
    b.w.net.mineAfter = Infinity;
    await b.service.split();
    b.pass(30 * 60_000);
    await b.service.tick();
    expect(b.service.health().splitting).toBe(true);
    b.pass(1);
    await b.service.tick();
    expect(b.service.health().splitting).toBe(false);
  });
});

describe('the socket', () => {
  it('carries jobs, state and health; only one payer listens; a dead socket file is no obstacle', async () => {
    const path = join(dir, 's.sock');
    writeFileSync(path, ''); // left behind
    const b = bench();
    const server = await servePayer(path, b.service, () => {});
    expect(statSync(path).mode & 0o777).toBe(0o660);
    await expect(servePayer(path, b.service, () => {})).rejects.toThrow('another cr-payer');
    const c = payerClient(path, 1000);
    expect(await c.job(job(1).orderId)).toBeNull();
    expect(await c.accept(job(1))).toMatchObject({ kind: 'new' });
    expect(await c.accept(job(1))).toMatchObject({ kind: 'known' });
    expect(await c.accept(job(1, { zat: '1' }))).toMatchObject({ kind: 'conflict' });
    expect(await c.accept(job(2, { to: 'x' }))).toMatchObject({ kind: 'refused' });
    expect(await c.job(job(1).orderId)).toMatchObject({ state: 'accepted' });
    expect(await c.health()).toMatchObject({ open: 1, splitting: false });
    b.w.complete = false;
    await expect(c.accept(job(3))).rejects.toThrow('503');
    await c.split();
    const raw = (method: string, url: string, body = '') => new Promise<number>((resolve, reject) => {
      const r = request({ socketPath: path, method, path: url }, (res) => (res.resume(), resolve(res.statusCode!)));
      r.on('error', reject);
      r.end(body);
    });
    expect([await raw('GET', '/'), await raw('GET', '/jobs/x'), await raw('POST', '/jobs', '{'), await raw('DELETE', `/jobs/${job(1).orderId}`)]).toEqual([404, 404, 400, 404]);
    server.closeAllConnections();
    server.close();
    await expect(c.health()).rejects.toThrow();
  });
  it('a payer that hangs does not hang its caller', async () => {
    const path = join(dir, 'h.sock');
    const never = { accept: () => ({ kind: 'refused', why: '' }) as const, job: () => null, health: () => { throw new Error('broken'); }, split: async () => false };
    const server = await servePayer(path, never, () => {});
    await expect(payerClient(path).health()).rejects.toThrow('500');
    server.removeAllListeners('request');
    const began = performance.now();
    await expect(payerClient(path, 100).health()).rejects.toThrow();
    expect(performance.now() - began).toBeLessThan(2000);
    server.closeAllConnections();
    server.close();
  });
});

describe('the process (cli/payer.ts), with a stand-in for zwallet', () => {
  async function start(name: string, dies: boolean) {
    const at = (f: string) => join(dir, `${name}.${f}`);
    writeFileSync(at('zwallet'), `#!${process.execPath}
const say = (o) => console.log(JSON.stringify(o));
say({ ev: 'open', wallet: { address: 'utest1own', birthday: 1, has_spend_key: true } });
require('readline').createInterface({ input: process.stdin }).on('line', (l) => say({ ev: 'list', id: JSON.parse(l).id, transactions: [] })).on('close', () => process.exit(0));
${dies ? 'setTimeout(() => process.exit(3), 1500);' : ''}`);
    chmodSync(at('zwallet'), 0o755);
    writeFileSync(at('json'), JSON.stringify({ wallet: dir, db: at('db'), socket: at('sock'), lightwalletd: 'http://127.0.0.1:1', payTo: PAY_TO, alive: at('alive') }));
    const child = spawn(process.execPath, ['--no-warnings', join(import.meta.dirname, '../../src/cli/payer.ts'), '--config', at('json')], { env: { ...process.env, ZWALLET_BIN: at('zwallet') } });
    onTestFinished(() => void child.kill('SIGKILL'));
    let out = '';
    child.stdout.on('data', (c) => (out += c));
    const ended = new Promise<number | null>((r) => child.once('exit', (code) => r(code)));
    for (let i = 0; !existsSync(at('alive')) && i < 400; i++) await new Promise((r) => setTimeout(r, 25));
    return { child, ended, client: payerClient(at('sock')), out: () => out, at };
  }
  it('answers on its socket, keeps its liveness file, and ends well when told to', async () => {
    const p = await start('good', false);
    expect(existsSync(p.at('alive'))).toBe(true);
    expect(await p.client.health()).toMatchObject({ scan: { complete: false }, notes: 0 });
    p.child.kill('SIGTERM');
    expect(await p.ended).toBe(0);
    expect(p.out()).toContain('"event":"ready"');
  });
  it('ends with code 1 when its wallet dies, so that it is started again', async () => {
    const p = await start('dies', true);
    expect(await p.ended).toBe(1);
    expect(p.out()).toContain('the wallet process ended');
  });
});
