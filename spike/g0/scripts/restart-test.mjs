// Kills the watch-only wallet twice with SIGKILL during a live run and checks what each restart reports.
//   node restart-test.mjs --to utest1... --count 5 --split 5 --name runB --before runA
// Kill 1: at the instant the first new payment appears in the mempool (nothing about it is saved yet);
//         the watcher then stays down while the payer keeps sending.
// Kill 2: at the instant a new payment is first reported as mined.
// Raw wallet output goes to results/<name>-watch-raw-{1,2,3}.jsonl, one file per process.
import { spawn } from 'node:child_process';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { args, readJson, ROOT, sleep, Wallet, writeJson } from './lib.mjs';

const opt = args({ to: '', count: 5, split: 5, name: 'runB', before: 'runA', down: 45000 });
const file = (suffix) => join(ROOT, 'results', `${opt.name}-${suffix}`);
const old = readJson(join(ROOT, 'results', `${opt.before}-sent.json`)).payments;
const oldTx = new Set(old.map((p) => p.txid));
const kills = [];
const segments = [];

const external = (tx) => tx.received.filter((n) => n.scope === 'external');
function start(n) {
  rmSync(file(`watch-raw-${n}.jsonl`), { force: true });
  const w = new Wallet('watch', { eventLog: file(`watch-raw-${n}.jsonl`) });
  const seg = { process: n, started_ms: Date.now(), events: [], heights: [], errors: [] };
  segments.push(seg);
  w.on('open', (e) => { if (e.wallet.has_spend_key) throw new Error('watcher holds a spend key'); });
  w.on('tx', (e) => external(e.tx).length && seg.events.push({ t: e.t, ...e.tx }));
  w.on('tx_gone', (e) => seg.errors.push(e));
  w.on('sync_error', (e) => seg.errors.push(e));
  w.on('height', (e) => seg.heights.push([e.t, e.height, e.complete]));
  return w;
}
async function killOn(w, why, test) {
  const e = await w.until('tx', ({ tx }) => external(tx).length && !oldTx.has(tx.txid) && test(tx));
  w.child.kill('SIGKILL');
  await w.exited;
  kills.push({ why, txid: e.tx.txid, status: e.tx.status, t: Date.now() });
  console.log('killed:', why, e.tx.txid);
}

let w = start(1);
await w.ready();
const payer = spawn(process.execPath, ['send.mjs', '--to', opt.to, '--count', String(opt.count), '--split', String(opt.split), '--out', file('sent.json')],
  { cwd: join(ROOT, 'scripts'), stdio: 'inherit' });
const paid = new Promise((r) => payer.on('exit', r));

await killOn(w, 'first mempool sighting', (tx) => tx.status === 'mempool');
await sleep(opt.down);
w = start(2);
await killOn(w, 'first report of a mined payment', (tx) => tx.status === 'confirmed');
w = start(3);
const last = segments[2];
if ((await paid) !== 0) throw new Error('payer failed');
const sent = readJson(file('sent.json')).payments;
const all = [...old, ...sent];
const mined = () => new Map(last.events.filter((e) => e.status === 'confirmed').map((e) => [e.txid, e]));
await w.until('height', (e) => e.complete && all.every((p) => mined().has(p.txid) && e.height >= mined().get(p.txid).height + 2));
const list = (await w.request('list')).transactions.filter((t) => external(t).length);
await w.quit();

const truth = new Map(all.map((p) => [p.txid, p]));
const whole = (e) => {
  const p = truth.get(e.txid);
  const n = external(e);
  return Boolean(p) && n.length === 1 && n[0].zat === p.zat && n[0].memo === p.order_id;
};
const report = {
  kills,
  payments_total: all.length,
  processes: segments.map((s) => ({
    process: s.process,
    sync_errors: s.errors,
    first_event_after_ms: s.events.length ? s.events[0].t - s.started_ms : null,
    first_complete_after_ms: (s.heights.find((h) => h[2]) ?? [NaN])[0] - s.started_ms,
    tx_events: s.events.length,
    distinct_payments: new Set(s.events.map((e) => e.txid)).size,
    old_payments_replayed: old.filter((p) => s.events.some((e) => e.txid === p.txid)).length,
    partial_or_wrong_events: s.events.filter((e) => !whole(e)).map((e) => ({ txid: e.txid, status: e.status, received: e.received })),
  })),
  final_missing: all.filter((p) => !mined().has(p.txid)).map((p) => p.order_id),
  final_list_exact: list.length === all.length && list.every((t) => t.status === 'confirmed' && whole(t)),
};
report.result = !report.final_missing.length && report.final_list_exact && report.processes.every((p) => !p.partial_or_wrong_events.length)
  && report.processes[2].old_payments_replayed === old.length ? 'PASS' : 'FAIL';
writeJson(file('restart.json'), report);
console.log(JSON.stringify(report, null, 2));
process.exit(report.result === 'PASS' ? 0 : 1);
