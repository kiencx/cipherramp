// Compares what the payer sent with what a watch-only wallet read. Exit code 0 only on an exact match.
//   node compare.mjs --sent S.json --watch W.json                live watcher record
//   node compare.mjs --sent S.json --fresh watch-fresh           separate watch-only wallet, synced now
// Both sources may be given. --others other-sent.json[,more]: payments of other runs that may also be present.
import { execFileSync } from 'node:child_process';
import { args, BIN, readJson, SERVER, walletDir, writeJson } from './lib.mjs';

/** Every difference between the two sides, as text. Empty means exact. */
export function differences(sent, seen, others = []) {
  const out = [];
  const known = new Set(others.map((p) => p.txid));
  const byTx = new Map(seen.map((p) => [p.txid, p]));
  if (new Set(sent.map((p) => p.order_id)).size !== sent.length) out.push('order ids are not distinct');
  if (new Set(sent.map((p) => p.txid)).size !== sent.length) out.push('txids are not distinct');
  for (const p of sent) {
    const w = byTx.get(p.txid);
    if (!w) {
      out.push(`${p.order_id}: not seen by the watcher`);
      continue;
    }
    if (w.status !== 'confirmed') out.push(`${p.order_id}: status ${w.status}`);
    if (w.notes.length !== 1) out.push(`${p.order_id}: ${w.notes.length} notes, expected 1`);
    if (w.notes[0]?.zat !== p.zat) out.push(`${p.order_id}: amount ${w.notes[0]?.zat}, sent ${p.zat}`);
    if (w.notes[0]?.memo !== p.order_id) out.push(`${p.order_id}: memo differs`);
  }
  const ours = new Set(sent.map((p) => p.txid));
  for (const w of seen) if (!ours.has(w.txid) && !known.has(w.txid)) out.push(`unexpected payment ${w.txid}`);
  return out;
}

/** The comparison must fail on each kind of wrong input. */
export function selfTest(sent, seen, others) {
  const edit = (f) => {
    const copy = structuredClone(seen);
    f(copy, copy.findIndex((p) => p.txid === sent[0].txid));
    return differences(sent, copy, others).length > 0;
  };
  return {
    wrong_amount: edit((c, i) => (c[i].notes[0].zat += 1)),
    wrong_memo: edit((c, i) => (c[i].notes[0].memo += 'x')),
    missing: edit((c, i) => c.splice(i, 1)),
    unexpected: edit((c, i) => c.push({ ...c[i], txid: 'f'.repeat(64) })),
    unconfirmed: edit((c, i) => (c[i].status = 'mempool')),
  };
}

const opt = args({ sent: '', watch: '', fresh: '', others: '', out: '' });
const sent = readJson(opt.sent).payments;
const others = opt.others
  ? opt.others.split(',').flatMap((f) => {
      const r = readJson(f);
      return r.payments;
    })
  : [];
const report = { payments_sent: sent.length, sources: {} };
let ok = sent.length > 0;

function check(name, wallet, seen) {
  const diffs = differences(sent, seen, others);
  if (wallet.has_spend_key !== false) diffs.push('the watcher wallet holds a spend key');
  const caught = selfTest(sent, seen, others);
  report.sources[name] = { has_spend_key: wallet.has_spend_key, matched: diffs.length === 0, differences: diffs, self_test_caught: caught };
  ok &&= diffs.length === 0 && Object.values(caught).every(Boolean);
}
if (opt.watch) {
  const w = readJson(opt.watch);
  check('live_watcher', w.wallet, w.payments.map((p) => ({ ...p, status: p.height ? 'confirmed' : p.first_status })));
}
if (opt.fresh) {
  const text = execFileSync(BIN, ['once', '--dir', walletDir(opt.fresh), '--server', SERVER], { encoding: 'utf8' });
  const s = JSON.parse(text);
  report.fresh_sync = { height: s.height, sync_ms: s.sync_ms };
  const seen = s.transactions
    .map((t) => ({ txid: t.txid, status: t.status, notes: t.received.filter((n) => n.scope === 'external') }))
    .filter((t) => t.notes.length);
  check('fresh_wallet', s.wallet, seen);
}
report.result = ok ? 'MATCH' : 'MISMATCH';
if (opt.out) writeJson(opt.out, report);
console.log(JSON.stringify(report, null, 2));
process.exit(ok ? 0 : 1);
