// T-A3: cr-api killed after every database write of a run, then started again.
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { planFor } from '../../src/api/admission.ts';
import { RunStore } from '../../src/api/store.ts';
import { DeskDb } from '../../src/desk/db.ts';
import { PayerService } from '../../src/payer/service.ts';
import { servePayer } from '../../src/payer/socket.ts';
import { Payer } from '../../src/zcash/payer.ts';
import { FakeDesk, txid } from '../support/fakes.ts';
import { FakeNetwork, FakePayerWallet } from '../support/payer.ts';
import { serve } from '../support/remote.ts';

const dir = mkdtempSync(join(tmpdir(), 'cr-a3-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const CHILD = join(import.meta.dirname, '../support/api-child.ts');
const WORKERS = 4;
const STEPS = ['admitted', 'quoted', 'reserve_sent', 'reserve_final', 'pay_accepted', 'pay_broadcast', 'mined', 'confirmation', 'confirmation', 'settle_sent', 'settle_final', 'done'];

const run = (...args: string[]) =>
  new Promise<{ killed: boolean; steps: string[] }>((resolve, reject) =>
    execFile(process.execPath, ['--no-warnings', CHILD, ...args], { timeout: 60_000 }, (e, out, err) => {
      const killed = (e as { signal?: string } | null)?.signal === 'SIGKILL';
      if (e && !killed) reject(new Error(err || String(e)));
      else resolve({ killed, steps: out.trim().split('\n') });
    }),
  );

/** One run with its own chains and payer. `kills`: at which step each process ends; after them one goes to the end. */
async function world(name: string, kills: number[]) {
  const chain = new FakeDesk();
  chain.maxSettlesPerHour = 20;
  const { url, server } = await serve(chain);
  const net = new FakeNetwork();
  const block = net.block.bind(net);
  net.block = () => void (net.builds > 0 && block()); // time begins with the payment
  const wallet = new FakePayerWallet(net);
  wallet.fund(txid(0xf00), Array(8).fill(1_000_000));
  const payerDb = join(dir, `${name}-p.db`);
  const service = new PayerService({ db: payerDb, payer: new Payer(payerDb, wallet, net, { pollMs: 5 }), wallet, own: 'utest1own', payTo: 'utest1fakedesk', log: () => {} });
  const socket = join(dir, `${name}.sock`);
  const door = await servePayer(socket, service, () => {});
  const timer = setInterval(() => void service.tick(), 10);
  const path = join(dir, `${name}.db`);
  const seen = [];
  for (const k of [...kills, 0]) seen.push(await run(url, socket, path, String(k)));

  clearInterval(timer);
  service.stop();
  await service.settled();
  door.closeAllConnections();
  door.close();
  server.close();
  const label = `${name}: ${seen[0]!.steps.at(-1)}`;
  const db = new DeskDb(path);
  const store = new RunStore(db);
  expect.soft(seen.at(-1)!.steps.at(-1), label).toBe('end SETTLED');
  const [only, ...others] = store.settled(9);
  expect.soft(others, label).toEqual([]);
  expect.soft(only && store.events(only.runId).map((e) => e.code), label).toEqual(STEPS);
  expect.soft(only && store.events(only.runId).map((e) => e.seq), label).toEqual(STEPS.map((_, i) => i + 1));
  expect.soft(chain.mined.map((t) => [t.fn, t.ok]), label).toEqual([['reserve', true], ['settle', true]]);
  expect.soft([db.orders().length, net.builds, net.arrived.size], label).toEqual([1, 1, 1]);
  expect.soft((db.sql.prepare("SELECT tokens FROM buckets WHERE name='demo'").get() as { tokens: number }).tokens, label).toBe(planFor(20).demo.capacity - 1); // one token, once
  db.close();
  return seen;
}

it('ends the same whichever write was the last one: one order, one reservation, one payment, one release', async () => {
  const [whole] = await world('whole', []);
  const labels = whole!.steps.slice(0, -1);
  expect(labels).toEqual(expect.arrayContaining(['db:create', 'db:order', 'db:outbox-reserve', 'broadcast', 'db:run', 'db:pay', 'db:state-CONFIRMED', 'db:outbox-settle', 'db:salt']));
  let next = 1;
  await Promise.all(Array.from({ length: WORKERS }, async () => {
    for (let k = next++; k <= labels.length; k = next++) expect.soft((await world(`k${k}`, [k]))[0]!.killed).toBe(true);
  }));
  console.log(`${labels.length} crash points: ${labels.join(', ')}`);
}, 600_000);
it('killed three times', async () => {
  await world('thrice', [6, 5, 7]);
}, 120_000);
