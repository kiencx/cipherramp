// Did payments that failed under injected faults ever arrive? (review item R7) Sends nothing.
// Certain only once the chain is past the transaction's expiry height: after that no miner may include it.
//   node scripts/check-failed.ts --out evidence/zcash/failed-payments.json
import { LIGHTWALLETD, options, walletDir, ZWALLET_BIN } from '../services/src/core/config.ts';
import { toJson, waitFor, writeFileAtomic } from '../services/src/core/util.ts';
import { Lightwalletd } from '../services/src/zcash/lightwalletd.ts';
import { Zwallet } from '../services/src/zcash/zwallet.ts';

const { out } = options({ out: '' });
const read = async (name: string) => {
  const w = await Zwallet.open({ bin: ZWALLET_BIN, dir: walletDir(name), server: LIGHTWALLETD });
  await waitFor('sync', 300_000, 200, async () => w.scan.complete);
  const { height } = w.scan;
  const txs = await w.list();
  await w.quit();
  return { height, txs };
};
const payer = await read('payer');
const desk = await read('watch');
const server = new Lightwalletd(LIGHTWALLETD);
const rows = [];
for (const t of payer.txs.filter((x) => x.status === 'failed')) {
  const memos = (t.sent ?? []).map((n) => n.memo).filter((m) => m);
  const expired = t.expiry_height ? desk.height > t.expiry_height : false;
  const serverHeight = await server.txHeight(t.txid);
  const received = desk.txs.some((d) => d.txid === t.txid || d.received.some((n) => n.memo && memos.includes(n.memo)));
  rows.push({ txid: t.txid, memos, expiryHeight: t.expiry_height, expired, serverHeight, receivedByDesk: received, verdict: received || serverHeight ? 'ARRIVED' : expired ? 'never arrived' : 'not arrived, may still' });
}
server.close();
const report = { at: new Date().toISOString(), server: LIGHTWALLETD, height: desk.height, failedPayments: rows };
if (out) writeFileAtomic(out, `${toJson(report)}\n`);
console.log(toJson(report));
process.exit(rows.every((r) => r.verdict === 'never arrived') ? 0 : 1);
