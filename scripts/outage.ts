// Review item R3 on the real testnet: the Zcash server refuses connections just as a payment is sent, and comes back while
// enough of the pay window is left. The payer must send the same transaction again, and pay once. The outage is a local
// proxy that nobody listens on. Sends one real payment of 20,000 zat from the test wallet to its own address.
//   node scripts/outage.ts [--seconds 150] --out evidence/zcash/outage.json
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

const { out, seconds } = options({ out: '', seconds: '150' });
const WINDOW = 36; // of a demo run
const started = Date.now();
const events: Record<string, unknown>[] = [];
const log = (event: string, data: Record<string, unknown> = {}) => {
  events.push({ ms: Date.now() - started, event, ...data });
  console.log(JSON.stringify(events.at(-1)));
};
const orderId = `0x${randomBytes(32).toString('hex')}` as const;
const memo = memoFor(orderId);
const mine = (t: WalletTx) => t.sent?.some((n) => n.memo === memo) === true;
const statuses: string[] = [];
const proxy = await lossyProxy(LIGHTWALLETD);
const direct = new Lightwalletd(LIGHTWALLETD);
const throughProxy = new Lightwalletd(proxy.url);
const wallet = await Zwallet.open({ bin: ZWALLET_BIN, dir: walletDir('payer'), server: proxy.url }, {
  tx: (t: WalletTx) => {
    if (!mine(t) || statuses.at(-1) === t.status) return;
    statuses.push(t.status);
    log('payer-wallet-status', { txid: t.txid, status: t.status, height: t.height });
  },
  problem: (text: string) => log('wallet-problem', { text }),
});
await waitFor('the wallet to be synced', 300_000, 500, async () => wallet.scan.complete);
const payer = new Payer(join(LOCAL, 'g1/outage.db'), wallet, throughProxy, { log });
const { height } = wallet.scan;
const payByHeight = height + WINDOW;
log('start', { height, payByHeight, spendable: await wallet.spendable() });
proxy.down();
log('server-down');
const paying = payer.pay({ orderId, to: wallet.info.address, zat: 20_000n, memo, payByHeight });
await sleep(Number(seconds) * 1000);
const notes = (await wallet.list()).flatMap((t) => t.received).filter((n) => payer.attempts(memo).some((a) => n.spend.endsWith(a.txid)));
const arrivedInOutage = await Promise.all(payer.attempts(memo).map((a) => direct.txHeight(a.txid)));
await proxy.up();
log('server-up', { height: (await direct.latest()).height, notesHeld: notes.length });
const result = await paying;
log('payer-result', { ...result });
const known = (await wallet.list()).filter(mine);
const serverHeight = result.kind === 'paid' ? await direct.txHeight(result.txid) : null;
const report = {
  what: 'server refused connections when the payment was sent, and came back', server: LIGHTWALLETD, at: new Date(started).toISOString(), memo,
  outageSeconds: Number(seconds), payByHeight, payerWalletStatuses: statuses, notesHeldInOutage: notes.length, arrivedInOutage, result, serverHeight,
  transactionsWithThisMemo: known.map((t) => ({ txid: t.txid, status: t.status, height: t.height })),
  pass: result.kind === 'paid' && result.attempts === 1 && known.length === 1 && notes.length > 0 && serverHeight !== null && serverHeight <= payByHeight, events,
};
if (out) writeFileAtomic(out, `${toJson(report)}\n`);
console.log(report.pass ? 'PASS: one transaction, sent again and mined in time' : 'FAIL');
await wallet.quit();
payer.close();
proxy.close();
direct.close();
throughProxy.close();
process.exit(report.pass ? 0 : 1);
