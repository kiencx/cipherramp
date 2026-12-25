// H6: nothing in a run loop waits for ever, and one that does is noticed.
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { makePublicClient } from '../../src/bsc/chain.ts';
import { isStale, Loop, reporting, STALE_AFTER_MS, touch, WalletGuard } from '../../src/core/loop.ts';
import { sleep } from '../../src/core/util.ts';
import { Lightwalletd } from '../../src/zcash/lightwalletd.ts';
import { Zwallet } from '../../src/zcash/zwallet.ts';
import { bench } from '../support/bench.ts';

const dir = mkdtempSync(join(tmpdir(), 'cr-loop-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(() => void vi.useRealTimers());

describe('the loop and its liveness file', () => {
  it('touches the file after a pass, also after one that failed; one that hangs leaves it to grow old', async () => {
    const alive = join(dir, 'run/x.alive');
    expect(isStale(alive)).toBe(true); // never came up
    const said: unknown[] = [];
    let mode = 'fail';
    let passes = 0;
    const loop = new Loop({
      alive, everyMs: 1, log: (event, data) => void said.push([event, data?.error]),
      pass: async () => {
        passes++;
        if (mode === 'fail') throw new Error('the RPC is down');
        if (mode === 'hang') await new Promise(() => {});
      },
    });
    void loop.run();
    while (passes < 5) await sleep(1);
    expect(isStale(alive)).toBe(false);
    expect(said).toEqual([['pass-failed', 'the RPC is down']]); // once, not five times
    mode = 'hang';
    await sleep(10);
    const stopped = passes;
    const { mtimeMs } = statSync(alive);
    await sleep(20);
    expect(passes).toBe(stopped);
    expect(isStale(alive, mtimeMs + STALE_AFTER_MS)).toBe(false);
    expect(isStale(alive, mtimeMs + STALE_AFTER_MS + 1)).toBe(true);
  });
  it('touches it again every ten seconds, wakes at once, and ends at once', async () => {
    const alive = join(dir, 'y.alive');
    let passes = 0;
    const loop = new Loop({ alive, everyMs: 1e9, log: () => {}, pass: async () => void passes++ });
    const running = loop.run();
    await sleep(5);
    expect([passes, existsSync(alive)]).toEqual([1, true]);
    utimesSync(alive, 1, 1);
    loop.wake();
    await sleep(5);
    expect([passes, isStale(alive)]).toEqual([2, true]);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 10_000 });
    loop.wake();
    await sleep(5);
    expect([passes, isStale(alive)]).toEqual([3, false]);
    loop.stop();
    await running;
    touch(alive);
  });
});

describe('a pass that asks a silent server many times', () => {
  const SILENT_MS = 52_000; // four tries of 10 s and the pauses between them
  /** A watcher with three payments whose block it does not know, in a loop as in cli/watcher.ts; and the age its file reached. */
  async function slow(blockHash: () => Promise<string>, hours: number) {
    const b = await bench();
    for (let i = 0; i < 3; i++) {
      const q = await b.reserved();
      b.zcash.add([{ memo: q.memo, zat: q.zatoshi }], b.zcash.tip).block_hash = null; // the wallet does not always tell it
    }
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: Date.now() });
    const alive = join(dir, `slow-${hours}.alive`);
    touch(alive);
    let asked = 0;
    const server = { latest: () => b.zcash.latest(), txHeight: (t: string) => b.zcash.txHeight(t), blockHash: () => (asked++, blockHash()) };
    const watcher: Awaited<ReturnType<typeof b.newWatcher>> = await b.newWatcher(b.db, { server: reporting(server, () => loop.progress()) });
    let passes = 0;
    const loop: Loop = new Loop({ alive, everyMs: 2000, log: () => {}, pass: async () => (await watcher.tick(), void passes++) });
    void loop.run();
    let oldest = 0;
    for (let s = 0; s < hours * 3600 && passes === 0; s++) {
      await vi.advanceTimersByTimeAsync(1000);
      oldest = Math.max(oldest, Date.now() - statSync(alive).mtimeMs);
    }
    loop.stop();
    return { asked, passes, oldest, unknown: b.db.paymentsWithoutHash().length };
  }
  it('is alive as long as one question after the other ends', async () => {
    const r = await slow(() => new Promise((_, no) => setTimeout(() => no(new Error('no answer')), SILENT_MS)), 0.2);
    expect(r).toMatchObject({ asked: 3, passes: 1, unknown: 3 });
    expect(r.oldest).toBeGreaterThan(SILENT_MS - 2000);
    expect(r.oldest).toBeLessThan(STALE_AFTER_MS);
  });
  it('is not when one question never ends', async () => {
    const r = await slow(() => new Promise(() => {}), 0.1);
    expect(r).toMatchObject({ asked: 1, passes: 0 });
    expect(r.oldest).toBeGreaterThan(STALE_AFTER_MS);
  });
  it('cr-watcher counts what its passes ask, and not what is asked beside them', () => {
    const src = readFileSync(join(import.meta.dirname, '../../src/cli/watcher.ts'), 'utf8');
    expect(src).toContain('server: reporting(server, () => loop.progress())');
    expect(src).toContain('chain: deskChain(reporting(client, () => loop.progress()), config.desk)');
    expect(src).toContain('beside: deskChain(client, config.desk)');
    expect(src).toContain('new WalletGuard(() => wallet.scan, server)');
  });
  it('a receipt that is read beside the passes is no sign of life of a pass', async () => {
    const b = await bench();
    const q = await b.reserved();
    b.zcash.add([{ memo: q.memo, zat: q.zatoshi }], b.zcash.tip);
    const asked = { inPass: 0, beside: 0 };
    const watcher = await b.newWatcher(b.db, { chain: reporting(b.chain, () => void asked.inPass++), beside: reporting(b.chain, () => void asked.beside++) });
    b.zcash.tip += 3;
    for (let i = 0; i < 20 && b.db.settlement(q.orderId)?.paid == null; i++) {
      expect(asked.beside).toBe(0);
      await watcher.tick();
      const { inPass } = asked;
      await watcher.idle();
      expect(asked.inPass).toBe(inPass);
    }
    expect(b.state(q)).toBe('SETTLED');
    expect(asked.beside).toBeGreaterThan(0);
  });
  it('the hook changes no answer, no error and no `this`', async () => {
    const real = new Lightwalletd('http://127.0.0.1:1', { retryWaitsMs: [] }); // has private fields
    let n = 0;
    const s = reporting(real, () => void n++);
    await expect(s.latest()).rejects.toThrow();
    expect(n).toBe(1);
    s.close();
    const o = reporting({ x: 1, f: () => 2, g: async (a: number) => a + 1 }, () => void n++);
    expect([o.x, o.f(), await o.g(1), n]).toEqual([1, 2, 2, 2]);
  });
});

describe('a wallet that lives but stands still', () => {
  /** One look, and the answer of the server to it. */
  const look = async (g: WalletGuard, ms: number) => {
    vi.setSystemTime(Date.now() + ms);
    g.stuck();
    await sleep(0);
    return g.stuck();
  };
  it.each([
    ['behind the server', { height: 100, complete: true }, 104, true], ['near enough', { height: 100, complete: true }, 103, false], ['never done scanning', { height: 104, complete: false }, 104, true],
  ] as const)('%s for ten minutes', async (_, scan, tip, stuck) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const g = new WalletGuard(() => scan, { latest: async () => ({ height: tip }) });
    for (let i = 0; i < 20; i++) expect(await look(g, 30_000)).toBe(false);
    expect(await look(g, 30_000)).toBe(stuck);
  });
  it('a server that does not answer accuses nobody, and one that hangs is asked once and holds up nothing', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const g = new WalletGuard(() => ({ height: 1, complete: false }), { latest: async () => Promise.reject(new Error('down')) });
    for (let i = 0; i < 40; i++) expect(await look(g, 31_000)).toBe(false);
    let asked = 0;
    const h = new WalletGuard(() => ({ height: 1, complete: true }), { latest: () => (asked++, new Promise<never>(() => {})) });
    for (let i = 0; i < 5; i++) await look(h, 31_000);
    expect(asked).toBe(1);
  });
});

describe('a wallet process that does not answer', () => {
  /** A stand-in for zwallet that opens and then ignores everything except what `answers` says. */
  const fake = (name: string, code: string) => {
    const bin = join(dir, name);
    writeFileSync(bin, `#!${process.execPath}\nconst say = (o) => console.log(JSON.stringify(o));\nsetInterval(() => {}, 1e6);\n${code}`);
    chmodSync(bin, 0o755);
    return { bin, dir, server: '' };
  };
  const OPEN = "say({ ev: 'open', wallet: { address: 'utest1x', birthday: 1, has_spend_key: false } });";

  it('is ended after its time, every question ends with an error, and the owner is told', async () => {
    const w = await Zwallet.open({ ...fake('silent', OPEN), answerMs: 100 });
    let ended = false;
    w.once('exit', () => (ended = true));
    const asked = await Promise.allSettled([w.list(), w.build('u', 1n, 'm'), w.spendable()]);
    for (const a of asked) expect(a).toMatchObject({ status: 'rejected', reason: { message: expect.stringContaining('no answer to') } });
    expect(await w.exited).toBeNull(); // SIGKILL
    expect(ended).toBe(true);
    await expect(w.list()).rejects.toThrow('not running');
  });
  it('that never opens does not hold up the start', async () => {
    await expect(Zwallet.open({ ...fake('shut', ''), openMs: 100 })).rejects.toThrow('did not open in time');
  });
  it('that answers is left alone', async () => {
    const w = await Zwallet.open({ ...fake('good', `${OPEN} require('readline').createInterface({ input: process.stdin }).on('line', (l) => say({ ev: 'list', id: JSON.parse(l).id, transactions: [] })).on('close', () => process.exit(0));`), answerMs: 100 });
    expect(await w.list()).toEqual([]);
    await sleep(200);
    expect(await w.list()).toEqual([]);
    await w.quit();
    expect(await w.exited).toBe(0);
  });
});

it('a chain RPC and a Zcash server that take the question and never answer give up within half of a pass', async () => {
  const server = createServer(() => {}); // silence
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const { transport } = makePublicClient(url);
  // Worst case of one question: every try takes its full time, and the waits in between double.
  expect((transport.retryCount! + 1) * transport.timeout! + transport.retryDelay! * 7).toBeLessThan(STALE_AFTER_MS / 2);
  const lwd = new Lightwalletd(url, { timeoutMs: 50, retryWaitsMs: [1] });
  await expect(lwd.latest()).rejects.toThrow();
  lwd.close();
  server.closeAllConnections();
  server.close();
});
