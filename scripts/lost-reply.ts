// Review item R3 on the real testnet: the server accepts a payment, the reply is lost, and the payer must not pay
// twice. Sends one real payment of 20,000 zat between the project's own wallets.
//   node scripts/lost-reply.ts --out evidence/zcash/lost-reply.json
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { LIGHTWALLETD, LOCAL, options, walletDir, ZWALLET_BIN } from '../services/src/core/config.ts';
import { memoFor } from '../services/src/core/quote.ts';
import { sleep, toJson, waitFor, writeFileAtomic } from '../services/src/core/util.ts';
import { Lightwalletd } from '../services/src/zcash/lightwalletd.ts';
import { Payer } from '../services/src/zcash/payer.ts';
import type { WalletTx } from '../services/src/zcash/types.ts';
import { Zwallet } from '../services/src/zcash/zwallet.ts';
import { lossyProxy } from './lossy-proxy.ts';

const { out } = options({ out: '' });
const started = Date.now();
const events: Record<string, unknown>[] = [];
const log = (event: string, data: Record<string, unknown> = {}) => {
  events.push({ ms: Date.now() - started, event, ...data });
  console.log(JSON.stringify(events.at(-1)));
};
const proxy = await lossyProxy(LIGHTWALLETD);
const direct = new Lightwalletd(LIGHTWALLETD);
const watch = await Zwallet.open({ bin: ZWALLET_BIN, dir: walletDir('watch'), server: LIGHTWALLETD });
const orderId = `0x${randomBytes(32).toString('hex')}` as const;
const memo = memoFor(orderId);
const mine = (t: WalletTx) => t.sent?.some((n) => n.memo === memo);
const statuses: string[] = [];
const wallet = await Zwallet.open({ bin: ZWALLET_BIN, dir: walletDir('payer'), server: proxy.url }, {
  tx: (t: WalletTx) => {
    if (mine(t) && statuses.at(-1) !== t.status) {
      statuses.push(t.status);
      log('payer-wallet-status', { txid: t.txid, status: t.status, height: t.height });
    }
  },
});
await waitFor('both wallets to be synced', 300_000, 500, async () => wallet.scan.complete && watch.scan.complete);
const payer = new Payer(join(LOCAL, 'g1/lost-reply.db'), wallet, direct, { log });
const { height } = wallet.scan;
log('start', { height, spendable: await wallet.spendable() });
proxy.losing = true;
// A long window, so that the payer would be allowed to pay again after the expiry if it wrongly decided to.
const paying = payer.pay({ orderId, to: watch.info.address, zat: 20_000n, memo, payByHeight: height + 400 });
await waitFor('the server to accept the payment', 120_000, 100, async () => proxy.lost.length > 0);
log('reply-lost', { ...proxy.lost[0] });
await sleep(20_000); // zingolib retries for a while; let it give up
proxy.losing = false;
const result = await paying;
log('payer-result', { ...result });
const { height: end } = wallet.scan;
await waitFor('the watcher to scan as far', 300_000, 1000, async () => watch.scan.complete && watch.scan.height >= end + 1);
const received = (await watch.list()).filter((t) => t.received.some((n) => n.memo === memo));
const report = {
  what: 'server accepted SendTransaction, reply lost', server: LIGHTWALLETD, at: new Date(started).toISOString(), memo,
  repliesLost: proxy.lost.length, payerWalletStatuses: statuses, result,
  receivedByDesk: received.map((t) => ({ txid: t.txid, status: t.status, height: t.height, notes: t.received.filter((n) => n.memo === memo).length })),
  serverHeight: result.kind === 'paid' ? await direct.txHeight(result.txid) : null,
  pass: result.kind === 'paid' && result.attempts === 1 && received.length === 1, events,
};
if (out) writeFileAtomic(out, `${toJson(report)}\n`);
console.log(report.pass ? 'PASS: one payment, received once' : 'FAIL');
await Promise.all([wallet.quit(), watch.quit()]);
payer.close();
proxy.close();
direct.close();
process.exit(report.pass ? 0 : 1);
