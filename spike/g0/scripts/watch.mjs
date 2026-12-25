// Long-running watcher. Uses the watch-only wallet and records, per payment, when it was first
// seen in the mempool and when it reached 1 and 3 confirmations, all by this process's clock.
//   node watch.mjs --wallet watch --out ../results/run-watch.json --expect 10
import { rmSync } from 'node:fs';
import { args, Wallet, writeJson } from './lib.mjs';

const opt = args({ wallet: 'watch', out: '', expect: 0, events: '' });
if (!opt.out) throw new Error('--out is required');
if (opt.events) rmSync(opt.events, { force: true });

const wallet = new Wallet(opt.wallet, { eventLog: opt.events || undefined });
const started = Date.now();
const payments = new Map();
const syncErrors = [];
let info;

function save() {
  writeJson(opt.out, { started_ms: started, wallet: info, sync_errors: syncErrors, payments: [...payments.values()] });
}

wallet.on('open', (e) => {
  info = e.wallet;
  if (info.has_spend_key) throw new Error('the watcher wallet holds a spend key; refusing to run');
});
wallet.on('sync_error', (e) => {
  syncErrors.push({ t: e.t, error: e.error, retry_in_s: e.retry_in_s });
  save();
});
wallet.on('tx', ({ t, tx }) => {
  // Payments arrive on the external key scope. Change would be internal; a watch wallet has none.
  const notes = tx.received.filter((n) => n.scope === 'external');
  if (!notes.length) return;
  const p = payments.get(tx.txid) ?? { txid: tx.txid, first_status: tx.status, first_seen_ms: t, statuses: [] };
  p.statuses.push({ status: tx.status, height: tx.height, t });
  p.notes = notes.map(({ pool, index, zat, memo }) => ({ pool, index, zat, memo }));
  if (tx.status === 'mempool') p.mempool_ms ??= t;
  if (tx.status === 'confirmed') {
    if (p.height !== undefined && p.height !== tx.height) p.reorged = true;
    p.height = tx.height;
    p.conf1_ms ??= t;
  }
  payments.set(tx.txid, p);
  save();
});
wallet.on('height', (e) => {
  for (const p of payments.values()) {
    if (p.height !== undefined && p.conf3_ms === undefined && e.height >= p.height + 2) p.conf3_ms = e.t;
  }
  save();
  const done = [...payments.values()].filter((p) => p.conf3_ms).length;
  console.log(`height ${e.height} synced=${e.complete} payments=${payments.size} with 3 confirmations=${done}`);
  if (opt.expect && done >= opt.expect) wallet.quit();
});
wallet.on('fatal', (e) => console.error(e));
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => wallet.quit());
const end = await wallet.exited;
save();
console.log('watcher stopped', end);
process.exit(end.code ?? 1);
