import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { EncryptThread, encryptThread } from '../../src/bsc/encrypt-thread.ts';
import type { Fhe } from '../../src/bsc/fhe.ts';
import { sleep } from '../../src/core/util.ts';
import { DIES, HANGS, REFUSES, SHOWS, THROWS } from '../support/encrypt-stub.ts';
import { DESK, RESERVER } from '../support/fakes.ts';

const file = new URL('../support/encrypt-stub.ts', import.meta.url);
const data = { address: RESERVER.address, rpcUrl: 'http://127.0.0.1:1', simulated: true };
const open: EncryptThread[] = [];
const thread = (limitMs?: number, given: typeof data = data) => {
  const t = new EncryptThread(given, { file, ...(limitMs && { limitMs }) });
  open.push(t);
  return t;
};
afterEach(() => {
  for (const t of open.splice(0)) t.close();
});
const end = (p: Promise<{ handle: string }>) => p.then((r) => r.handle, (e: Error) => e.message);
/** The longest time in which this thread did nothing else while `work` ran. */
async function longestPause(work: () => Promise<unknown>): Promise<number> {
  let [last, longest] = [performance.now(), 0];
  const look = () => {
    const now = performance.now();
    [longest, last] = [Math.max(longest, now - last), now];
  };
  const timer = setInterval(look, 5);
  await work();
  look();
  clearInterval(timer);
  return longest;
}

describe('encrypting on a thread of its own', () => {
  it('three that begin together do not keep the caller from answering; one thread takes them in turn', async () => {
    const t = thread();
    await t.encrypt(1n, DESK); // it is started
    const done: number[] = [];
    const handles = new Set<string>();
    const pause = await longestPause(() => Promise.all([1, 2, 3].map(async (n) => {
      handles.add((await t.encrypt(400n, DESK)).handle);
      done.push(n);
    })));
    expect(done).toEqual([1, 2, 3]);
    expect(handles.size).toBe(1);
    expect(pause).toBeLessThan(300);
  });
  it('gets no key: only the address, the RPC server and which library', async () => {
    const more = { ...data, account: RESERVER, key: 'secret' };
    const { proof } = await thread(undefined, more).encrypt(SHOWS, DESK);
    expect(JSON.parse(proof)).toEqual(data);
    // Nor does its file read one.
    expect(readFileSync(new URL('../../src/bsc/encrypt-worker.ts', import.meta.url), 'utf8')).not.toMatch(/loadAccount|readSecret|privateKey|core\/config/);
  });
  it('an error is the error of that call alone', async () => {
    const t = thread();
    const all = [t.encrypt(1n, DESK), t.encrypt(REFUSES, DESK), t.encrypt(1n, DESK)].map(end);
    const [a, b, c] = await Promise.all(all);
    expect(b).toBe('the relayer is not answering');
    expect(a).toMatch(/^0x\d+$/);
    expect(c).toBe(a); // the same thread
  });
  it.each([[DIES, 'the encryption thread ended'], [THROWS, 'the encryption thread failed: out of memory']])('a thread that dies (%s) fails the call it had, and the next ones get a new one', async (value, why) => {
    const t = thread();
    const before = await end(t.encrypt(1n, DESK));
    const [x, y] = await Promise.all([t.encrypt(value, DESK), t.encrypt(1n, DESK)].map(end));
    expect(x).toBe(why);
    expect(y).toMatch(/^0x\d+$/);
    expect(y).not.toBe(before);
    expect(await end(t.encrypt(1n, DESK))).toBe(y);
  });
  it('a thread that dies while it has nothing to do is replaced when it is needed', async () => {
    const t = thread();
    expect(await end(t.encrypt(DIES, DESK))).toBe('the encryption thread ended');
    await sleep(50);
    expect(await end(t.encrypt(1n, DESK))).toMatch(/^0x\d+$/);
  });
  it('a thread that hangs is ended after the time limit; who waited for it as long gets an error, who came later is served', async () => {
    const t = thread(1500);
    const from = performance.now();
    const [hung, waited] = [end(t.encrypt(HANGS, DESK)), end(t.encrypt(1n, DESK))];
    await sleep(700);
    const later = end(t.encrypt(1n, DESK));
    expect(await Promise.all([hung, waited])).toEqual(Array(2).fill('an encryption took longer than 1.5 s'));
    expect(performance.now() - from).toBeLessThan(2100);
    expect(await later).toMatch(/^0x\d+$/);
  });
  it('close ends the thread in the middle of a computation, and every wait', async () => {
    const t = thread();
    const all = [t.encrypt(HANGS, DESK), t.encrypt(1n, DESK)].map(end);
    await sleep(100);
    t.close();
    expect(await Promise.all(all)).toEqual(Array(2).fill('the encryption thread is closed'));
    expect(await end(t.encrypt(1n, DESK))).toBe('the encryption thread is closed');
  });
  it('decrypting stays with the account that has the key', async () => {
    const asked: string[] = [];
    let closed = false;
    const fhe: Fhe = { encrypt: async () => Promise.reject(new Error('not here')), decrypt: async (h) => (asked.push(h), 7n), close: () => void (closed = true) };
    const f = encryptThread(fhe, data);
    expect([await f.decrypt('0x12', DESK), asked]).toEqual([7n, ['0x12']]);
    f.close();
    expect(closed).toBe(true);
    await expect(f.encrypt(1n, DESK)).rejects.toThrow('closed');
  });
});
