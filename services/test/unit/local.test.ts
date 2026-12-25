// scripts/local.ts: who uses a file, programs that end by themselves, and the made-up Zcash network of the simulation,
// read through the same client and wallet driver as the real one.
import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it, onTestFinished } from 'vitest';
import { database, Program, usersOf } from '../../../scripts/local-process.ts';
import { REPO } from '../../src/core/config.ts';
import { sleep } from '../../src/core/util.ts';
import { Lightwalletd } from '../../src/zcash/lightwalletd.ts';
import { freeNotes, SendError, Zwallet } from '../../src/zcash/zwallet.ts';
import { startZcashStandIn } from '../../../sim/zcash.ts';

const dir = mkdtempSync(join(tmpdir(), 'cr-local-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const until = async (done: () => boolean, ms = 10_000) => {
  for (const end = Date.now() + ms; !done(); ) {
    if (Date.now() > end) throw new Error('it never came to that');
    await sleep(25);
  }
};

it('names the process that has a wallet or a database open, and nobody when it has ended', async () => {
  const file = join(dir, 'desk.db');
  expect(usersOf(database(file))).toEqual([]);
  writeFileSync(file, '');
  expect(usersOf(database(file))).toEqual([]);
  const holder = spawn(process.execPath, ['-e', `require('fs').openSync(${JSON.stringify(file)}, 'r'); setInterval(() => {}, 1000)`]);
  onTestFinished(() => void holder.kill('SIGKILL'));
  await until(() => usersOf(database(file)).length > 0);
  expect(usersOf(database(file))).toMatchObject([{ pid: String(holder.pid) }]);
  const ended = new Promise((r) => holder.once('exit', r));
  holder.kill('SIGKILL');
  await ended;
  expect(usersOf(database(file))).toEqual([]);
});

it('starts a program again that ended by itself, gives up on one that always ends, and ends a halted one', async () => {
  const said: string[] = [];
  let dead = 0;
  const p = new Program({ name: 'x', args: ['-e', `console.log('{"event":"ready"}'); setInterval(() => {}, 1000)`], log: join(dir, 'x.log'), say: (l) => said.push(l) }, () => dead++).start();
  await p.event('ready', 5_000);
  const first = p.pid!;
  process.kill(first, 'SIGKILL');
  await until(() => p.pid !== undefined && p.pid !== first);
  await p.event('ready', 5_000);
  expect(said).toEqual(['x ended (SIGKILL); it is started again']);
  process.kill(p.pid!, 'SIGSTOP');
  await p.stop();
  expect([p.pid, dead]).toEqual([undefined, 0]);
  const bad = new Program({ name: 'y', args: ['-e', `console.log('{"event":"fatal","error":"no key"}'); process.exit(1)`], log: join(dir, 'y.log'), say: () => {} }, () => dead++).start();
  await expect(bad.event('ready', 5_000)).rejects.toThrow('y: no key');
  await until(() => dead === 1, 25_000); // five restarts, each after 2 s
}, 45_000);

it('the made-up Zcash network answers like the real one', async () => {
  const z = await startZcashStandIn('utest1desk', 3_600_000); // blocks only when the test makes them
  const server = new Lightwalletd(z.lightwalletd, { retryWaitsMs: [] });
  onTestFinished(() => (server.close(), z.stop()));
  const open = async (name: string, address: string, has_spend_key: boolean) => {
    mkdirSync(join(dir, name));
    writeFileSync(join(dir, name, 'wallet.json'), JSON.stringify({ address, has_spend_key, network: z.control }));
    const bin = join(dir, `${name}.bin`);
    writeFileSync(bin, `#!${process.execPath}\nimport(${JSON.stringify(join(REPO, 'sim/zwallet.ts'))});\n`);
    chmodSync(bin, 0o700);
    const w = await Zwallet.open({ bin, dir: join(dir, name), server: z.lightwalletd });
    onTestFinished(() => void w.kill());
    return w;
  };
  z.network.fund('utest1payer', [100_000, 1_000_000]);
  const [watch, payer] = [await open('watch', 'utest1desk', false), await open('payer', 'utest1payer', true)];
  expect(watch.info).toMatchObject({ address: 'utest1desk', has_spend_key: false });
  expect((await server.info()).chain).toBe('test');
  const { height, hash } = await server.latest();
  expect([height, hash]).toEqual([z.network.tip, await server.blockHash(height)]);
  await expect(server.blockHash(height + 1)).rejects.toThrow('not found');

  const built = await payer.build('utest1desk', 50_000n, 'CR1:x');
  expect(await watch.list()).toEqual([]); // signed is not sent
  await payer.broadcast(built.txid);
  expect(await watch.list()).toMatchObject([{ txid: built.txid, status: 'mempool', block_hash: null, received: [{ zat: 50_000, memo: 'CR1:x', scope: 'external' }] }]);
  expect(await server.txHeight(built.txid)).toBeNull();
  expect(freeNotes(await payer.list()).map((n) => n.zat)).toEqual([1_000_000]);
  z.network.mine();
  expect(await server.txHeight(built.txid)).toBe(height + 1);
  expect(await watch.list()).toMatchObject([{ status: 'confirmed', height: height + 1, block_hash: await server.blockHash(height + 1) }]);
  expect(await payer.spendable()).toBe(1_048_000); // the change came back, less the fee
  await until(() => watch.scan.height === height + 1);
  await expect(payer.build('utest1desk', 9_000_000n, 'CR1:y')).rejects.toBeInstanceOf(SendError);
  await expect(watch.build('utest1desk', 1n, 'CR1:y')).rejects.toBeInstanceOf(SendError);
  const visitor = await fetch(`${z.control}/pay`, { method: 'POST', body: '{"zat": 7, "memo": "CR1:z"}' });
  expect((await watch.list()).at(-1)).toMatchObject({ txid: ((await visitor.json()) as { txid: string }).txid, received: [{ zat: 7, memo: 'CR1:z' }] });
  await payer.quit();
});
