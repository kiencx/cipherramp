// The failure cases of spike/g0/scripts/failure-test.mjs with the final zwallet binary (review item R5), without that
// script's race: it began to listen for an event after awaiting something else, and could miss it. Here every event is
// kept, with its time. Sends at most seven payments of 20,000 zat and one of 100,000 zat between the project's wallets.
//   node scripts/failure-study.ts --out evidence/zcash/failure-study.json
import { randomBytes } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { LIGHTWALLETD, LOCAL, options, REPO, walletDir, ZWALLET_BIN } from '../services/src/core/config.ts';
import { sleep, toJson, waitFor, writeFileAtomic } from '../services/src/core/util.ts';
import type { WalletTx } from '../services/src/zcash/types.ts';
import { Zwallet } from '../services/src/zcash/zwallet.ts';

const { out, port } = options({ out: '', port: '19067' });
const report: Record<string, unknown> = { at: new Date().toISOString(), server: LIGHTWALLETD };
const record = (name: string, value: unknown) => {
  report[name] = value;
  writeFileAtomic(out, `${toJson(report)}\n`);
  console.log(name, toJson(value));
};
type Line = { t: number; ev: string; [k: string]: unknown };
const open = async (dir: string, server = LIGHTWALLETD) => {
  const lines: Line[] = [];
  const opened = Date.now();
  const w = await Zwallet.open({ bin: ZWALLET_BIN, dir, server, onLine: (l) => lines.push(JSON.parse(l) as Line) });
  const event = (what: string, test: (e: Line) => boolean, ms = 600_000) => waitFor(what, ms, 50, async () => lines.find(test));
  const synced = () => event('a complete scan', (e) => e.ev === 'height' && e.complete === true);
  return { w, lines, opened, event, synced };
};
const memo = () => `CR-${randomBytes(12).toString('hex')}`;
const has = (t: WalletTx, m: string) => t.received.some((n) => n.memo === m) || t.sent?.some((n) => n.memo === m) === true;
const pay = async (w: Zwallet, to: string, m: string) => {
  const t = Date.now();
  try {
    const { txid } = await w.build(to, 20_000n, m);
    await w.broadcast(txid);
    return { sent: txid, ms: Date.now() - t };
  } catch (e) {
    return { error: (e as Error).message.slice(0, 220), ms: Date.now() - t };
  }
};
const desk = await open(walletDir('watch'));
const to = desk.w.info.address;
await desk.synced();
const arrived = (m: string, ms = 600_000) => waitFor(`payment ${m}`, ms, 1000, async () => (await desk.w.list()).find((t) => has(t, m) && t.status === 'confirmed'));

// 1. SIGKILL right after `sent`. The wallet file must know the payment, and the next payment must not conflict.
{
  const a = await open(walletDir('payer'));
  await a.synced();
  const [m1, m2] = [memo(), memo()];
  const first = await pay(a.w, to, m1);
  await a.w.kill();
  const b = await open(walletDir('payer'));
  const known = (await b.w.list()).find((t) => has(t, m1))?.status ?? null;
  await b.synced();
  const second = await pay(b.w, to, m2);
  const [x, y] = [await arrived(m1), await arrived(m2)];
  record('killed_after_sent', { first, statusRightAfterRestart: known, second, minedAt: [x.height, y.height] });
  await b.w.quit();
}

// 2. SIGKILL while a payment is being built and sent.
{
  const a = await open(walletDir('payer'));
  await a.synced();
  const m = memo();
  void pay(a.w, to, m);
  await sleep(700);
  await a.w.kill();
  const b = await open(walletDir('payer'));
  await b.synced();
  const known = (await b.w.list()).find((t) => has(t, m))?.status ?? null;
  await sleep(90_000);
  const found = (await desk.w.list()).find((t) => has(t, m));
  const next = memo();
  const after = await pay(b.w, to, next);
  record('killed_during_payment', { killedAfterMs: 700, statusInWallet: known, arrivedWithin90s: found?.status ?? null, nextPayment: after, nextMinedAt: (await arrived(next)).height });
  await b.w.quit();
}

// 3. Throttling and cut connections through the proxy of the spike.
{
  const proxy = spawn(process.execPath, [join(REPO, 'spike/g0/scripts/fault-proxy.mjs'), port], { stdio: ['pipe', 'ignore', 'inherit'] });
  await sleep(1000);
  const server = `http://127.0.0.1:${port}`;
  await desk.w.quit();
  const watcher = await open(walletDir('watch'), server);
  const payer = await open(walletDir('payer'), server);
  await Promise.all([watcher.synced(), payer.synced()]);
  for (const mode of ['throttle', 'drop']) {
    const from = Date.now();
    proxy.stdin.write(`${mode}\n`);
    const m = memo();
    const sending = pay(payer.w, to, m);
    await sleep(60_000);
    proxy.stdin.write('ok\n');
    const ended = Date.now();
    const recovered = async (x: typeof payer) => (await x.event('recovery', (e) => e.ev === 'height' && e.complete === true && e.t > ended)).t - ended;
    const [watcherMs, payerMs, payment] = [await recovered(watcher), await recovered(payer), await sending];
    const errors = (x: typeof payer) => x.lines.filter((e) => e.ev === 'sync_error' && e.t >= from).map((e) => ({ afterMs: e.t - from, retryInS: e.retry_in_s, error: String(e.error).slice(0, 160) }));
    record(`server_${mode}`, { faultMs: ended - from, watcherRecoveredMs: watcherMs, payerRecoveredMs: payerMs, watcherErrors: errors(watcher), payment, memo: m });
  }
  await payer.w.quit();
  await watcher.w.quit();
  proxy.kill();
}

// 4. Three payments in a row from a single note: the sender must wait for its change and retry once per scanned block.
{
  const dir = mkdtempSync(join(LOCAL, 'wallets/single-note-'));
  const made = spawnSync(ZWALLET_BIN, ['create', '--dir', dir, '--server', LIGHTWALLETD]);
  if (made.status !== 0) throw new Error('zwallet create failed');
  const single = await open(dir);
  const payer = await open(walletDir('payer'));
  await Promise.all([payer.synced(), single.synced()]);
  await payer.w.split(single.w.info.address, 100_000n, 1);
  await payer.w.quit();
  await waitFor('the note', 600_000, 500, async () => single.w.scan.complete && (await single.w.spendable()) >= 100_000);
  const payments = [];
  for (let i = 0; i < 3; i++) {
    const [started, startHeight] = [Date.now(), single.w.scan.height];
    const failures: { height: number; error: string }[] = [];
    for (;;) {
      const { height } = single.w.scan;
      const r = await pay(single.w, to, memo());
      if (r.sent) {
        payments.push({ txid: r.sent, waitedMs: Date.now() - started, startHeight, sentAtHeight: height, failures });
        break;
      }
      failures.push({ height, error: r.error ?? '' });
      await waitFor('the next scanned block', 600_000, 100, async () => single.w.scan.complete && single.w.scan.height > height);
    }
  }
  record('single_note_sender', payments);
  await waitFor('all mined', 600_000, 1000, async () => (await single.w.list()).filter((t) => t.kind !== 'received' && t.status === 'confirmed').length >= 3);
  await single.w.quit();
  rmSync(dir, { recursive: true, force: true }); // what is left in it is below 40,000 zat of test money
}
console.log('done');
process.exit(0);
