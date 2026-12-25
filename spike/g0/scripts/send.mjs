// Sends N shielded payments, each with a random order id in the memo, as fast as the wallet allows.
//   node send.mjs --to utest1... --count 10 --zat 20000 --out ../results/run-sent.json
//   node send.mjs --split 12 --part 40000 --out ...    split funds into independent notes first
import { randomBytes, randomInt } from 'node:crypto';
import { args, sleep, Wallet, writeJson } from './lib.mjs';

const opt = args({ wallet: 'payer', to: '', count: 10, zat: 20000, jitter: 1000, out: '', split: 0, part: 40000, minconf: 1, gap: 0 });
if (!opt.out) throw new Error('--out is required');
const wallet = new Wallet(opt.wallet, { minConf: opt.minconf });
const run = { min_conf: opt.minconf, started_ms: Date.now(), sync_errors: [], split: null, payments: [] };
const save = () => writeJson(opt.out, run);
wallet.on('sync_error', (e) => run.sync_errors.push({ t: e.t, error: e.error }));
wallet.on('fatal', (e) => {
  console.error(e);
  process.exit(1);
});
const { wallet: self } = await wallet.until('open');
await wallet.ready();
run.ready_ms = Date.now();

/** Retry on "not enough spendable" at every new block; any other error is retried after a pause. */
async function pay(body) {
  const failures = [];
  for (;;) {
    const before = wallet.height;
    const r = await wallet.request('send', body);
    if (r.ev === 'sent') return { sent_ms: r.t, ...r.result, failures };
    failures.push({ t: r.t, height: before, error: r.error });
    if (failures.length > 40) throw new Error(`giving up: ${r.error}`);
    if (/insufficient|not enough/i.test(r.error)) {
      // Wait for a block that is fully scanned: the bare new height arrives before the change note does.
      if (!(wallet.height > before && wallet.synced)) await wallet.until('height', (e) => e.height > before && e.complete);
    } else await sleep(10_000);
  }
}

if (opt.split) {
  const outputs = Array.from({ length: opt.split }, () => ({ to: self.address, zat: opt.part }));
  run.split = { notes: opt.split, zat_each: opt.part, ...(await pay({ outputs })) };
  save();
  console.log('split', run.split.txid);
  await wallet.until('tx', (e) => e.tx.txid === run.split.txid && e.tx.status === 'confirmed');
  run.split.confirmed_ms = Date.now();
}
for (let i = 0; i < opt.count; i++) {
  const order_id = `CR-${randomBytes(12).toString('hex')}`;
  const zat = opt.zat + randomInt(opt.jitter);
  const requested_ms = Date.now();
  const r = await pay({ to: opt.to, zat, memo: order_id });
  run.payments.push({ order_id, zat, requested_ms, ...r });
  save();
  console.log(`${i + 1}/${opt.count} ${order_id} ${zat} zat ${r.txid} waited ${r.sent_ms - requested_ms} ms, ${r.failures.length} retries`);
  if (opt.gap) await sleep(opt.gap);
}
run.balance = (await wallet.request('balance')).balance;
save();
await wallet.quit();
