import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, type ExpectStatic, it } from 'vitest';
import { DeskDb } from '../../src/desk/db.ts';
import { FakeDesk } from '../support/fakes.ts';
import { serve } from '../support/remote.ts';

const dir = mkdtempSync(join(tmpdir(), 'cipherramp-crash-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const CHILD = join(import.meta.dirname, '../support/crash-child.ts');

/** Children per sweep. The six tests of this file run side by side. */
const WORKERS = 4;

const run = (url: string, db: string, killAt: number, mode: string) =>
  new Promise<{ killed: boolean; steps: string[] }>((resolve, reject) =>
    execFile(process.execPath, ['--no-warnings', CHILD, url, db, String(killAt), mode], { timeout: 60_000 }, (e, out, err) => {
      const killed = (e as { signal?: string } | null)?.signal === 'SIGKILL';
      if (e && !killed) reject(new Error(err || String(e)));
      else resolve({ killed, steps: out.trim().split('\n') });
    }),
  );

/** `expect` is the test's own: the tests run side by side. */
function check(expect: ExpectStatic, chain: FakeDesk, path: string, mode: string, label: string) {
  const db = new DeskDb(path);
  const [order] = db.orders();
  const ok = chain.mined.filter((t) => t.ok).map((t) => t.fn);
  expect.soft(ok, label).toEqual(['reserve', mode === 'pay' ? 'settle' : 'expire']);
  expect.soft(chain.mined.filter((t) => !t.ok), label).toEqual([]);
  expect.soft(order!.state, label).toBe(mode === 'pay' ? 'SETTLED' : 'EXPIRED');
  expect.soft(db.orders(), label).toHaveLength(1);
  expect.soft(db.outbox().map((r) => r.state), label).toEqual(['done', 'done']);
  db.close();
}

describe.concurrent.each(['pay', 'expire'])('T-W12 crash injection, order that ends by: %s', (mode) => {
  it.for(['ok', 'lose-reply'] as const)('killed after every single step and restarted (network: %s)', { timeout: 240_000 }, async (network, { expect }) => {
    const killedAt = async (k: number) => {
      const chain = new FakeDesk();
      chain.network = network;
      const { url, server } = await serve(chain);
      const path = join(dir, `${mode}-${network}-${k}.db`);
      const first = await run(url, path, k, mode);
      if (first.killed) await run(url, path, 0, mode);
      check(expect, chain, path, mode, `killed at step ${k}: ${first.steps.at(-1)}`);
      server.close();
      return first;
    };
    // An undisturbed run tells how many steps there are; then every one of them is a crash point.
    const whole = await killedAt(0);
    expect(whole.killed).toBe(false);
    const labels: string[] = whole.steps.slice(0, -1);
    let next = 1;
    const worker = async () => {
      for (let k = next++; k <= labels.length; k = next++) {
        const { killed, steps } = await killedAt(k);
        expect.soft([killed, steps.length], `step ${k}`).toEqual([true, k]);
      }
    };
    await Promise.all(Array.from({ length: WORKERS }, worker));
    // The sweep must have covered the writes and broadcasts of section 9.4.
    const outbox = mode === 'pay' ? 'settle' : 'expire';
    expect(labels).toEqual(expect.arrayContaining(['db:order', 'db:outbox-reserve', 'broadcast', 'db:done-reserve', 'db:state-RESERVED', `db:outbox-${outbox}`, `db:done-${outbox}`]));
    if (mode === 'pay') expect(labels).toEqual(expect.arrayContaining(['db:payment', 'db:state-CONFIRMED', 'db:state-SETTLED']));
    console.log(`${mode}/${network}: ${labels.length} crash points: ${labels.join(', ')}`);
  });

  it('killed again and again after its first step', async ({ expect }) => {
    const chain = new FakeDesk();
    const { url, server } = await serve(chain);
    const path = join(dir, `${mode}-again.db`);
    let runs = 0;
    while ((await run(url, path, 1, mode)).killed) expect(++runs).toBeLessThan(60);
    check(expect, chain, path, mode, `after ${runs} kills`);
    server.close();
  }, 240_000);
});
