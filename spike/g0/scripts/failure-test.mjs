// Failure study. Sends at most five small payments. Needs pre-split notes in the payer (send.mjs --split).
//   node failure-test.mjs --to utest1... --out ../results/failures.json
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { randomBytes } from 'node:crypto';
import { args, sleep, Wallet, writeJson } from './lib.mjs';

const opt = args({ to: '', out: '', port: 19067 });
const out = {};
const log = (name, value) => {
  out[name] = value;
  writeJson(opt.out, out);
  console.log(name, JSON.stringify(value, null, 1));
};
const order = () => ({ to: opt.to, zat: 20000, memo: `CR-${randomBytes(12).toString('hex')}` });
const outcome = (r) => (r.ev === 'sent' ? { sent: r.result.txid, ms: r.result.total_ms } : { error: r.error });
const totals = async (w) => (await w.request('balance')).balance.ironwood;
const txs = async (w) => (await w.request('list')).transactions;
const open = async (name, extra) => {
  const w = new Wallet(name, extra);
  const t = Date.now();
  await w.until('open');
  return Object.assign(w, { opened: t });
};

// 1. A watch-only wallet must not be able to pay.
{
  const w = await open('watch');
  await w.ready();
  log('watch_only_wallet_tries_to_send', outcome(await w.request('send', order())));
  await w.quit();
}

// 2. SIGKILL right after the payer reports `sent`, before its one-second save can run.
{
  const w = await open('payer');
  await w.ready();
  await sleep(2500);
  const before = await totals(w);
  const sent = await w.request('send', order());
  w.child.kill('SIGKILL');
  await w.exited;
  const r = { first: outcome(sent), balance_before: before };
  const txid = sent.result?.txid;
  const again = await open('payer');
  const seen = again.until('tx', (e) => e.tx.txid === txid);
  r.known_right_after_restart = (await txs(again)).some((t) => t.txid === txid);
  const e = await seen;
  r.rediscovered = { status: e.tx.status, after_ms: e.t - again.opened };
  await again.ready();
  r.second = outcome(await again.request('send', order()));
  if (e.tx.status !== 'confirmed') await again.until('tx', (x) => x.tx.txid === txid && x.tx.status === 'confirmed');
  r.first_mined = true;
  await again.until('tx', (x) => x.tx.txid === r.second.sent && x.tx.status === 'confirmed');
  r.second_mined = true;
  log('payer_killed_right_after_sent', r);
  await again.quit();
}

// 3. SIGKILL in the middle of a send. Was it broadcast? Only the chain can tell, so look up the memo.
{
  const w = await open('payer');
  await w.ready();
  const body = order();
  w.request('send', body);
  await w.until('send_start');
  await sleep(700);
  w.child.kill('SIGKILL');
  await w.exited;
  const watch = await open('watch');
  await watch.ready();
  await sleep(90_000);
  const found = (await txs(watch)).find((t) => t.received.some((n) => n.memo === body.memo));
  log('payer_killed_during_send', { killed_after_ms: 700, arrived_within_90_s: Boolean(found), status: found?.status ?? null });
  await watch.quit();
  const again = await open('payer');
  await again.ready();
  out.payer_killed_during_send.next_send = outcome(await again.request('send', order()));
  log('payer_killed_during_send', out.payer_killed_during_send);
  await again.quit();
}

// 4. Throttling and connection loss, injected by the local proxy.
{
  const proxy = spawn(process.execPath, ['fault-proxy.mjs', String(opt.port)], { stdio: ['pipe', 'pipe', 'inherit'] });
  createInterface({ input: proxy.stdout }).on('line', (l) => console.log('proxy', l));
  await sleep(1000);
  const server = `http://127.0.0.1:${opt.port}`;
  const watch = await open('watch', { server });
  const errors = [];
  watch.on('sync_error', (e) => errors.push({ t: e.t, error: e.error, retry_in_s: e.retry_in_s }));
  await watch.ready();
  const payer = await open('payer', { server });
  await payer.ready();
  for (const [mode, ms] of [['throttle', 40_000], ['drop', 40_000]]) {
    errors.length = 0;
    const from = Date.now();
    const free = await totals(payer);
    proxy.stdin.write(`${mode}\n`);
    const body = order();
    const sending = payer.request('send', body);
    await sleep(ms);
    proxy.stdin.write('ok\n');
    const ok = Date.now();
    const failed = outcome(await sending);
    const back = await watch.until('height', (e) => e.complete && e.t > ok);
    const synced = await payer.until('height', (e) => e.complete && e.t > ok);
    log(`server_${mode}`, {
      fault_ms: ms,
      watcher_errors: errors.map((e) => ({ after_ms: e.t - from, error: e.error.slice(0, 220), retry_in_s: e.retry_in_s })),
      watcher_recovered_ms: back.t - ok,
      payer_recovered_ms: synced.t - ok,
      send_during_fault: failed,
      failed_tx_in_wallet: (await txs(payer)).filter((t) => t.status === 'failed').length,
      balance_before: free,
      balance_after: await totals(payer),
    });
  }
  await payer.quit();
  await watch.quit();
  proxy.kill();
}
console.log('done');
process.exit(0);
