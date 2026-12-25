// cr-api and the watcher in one process, with a browser that wants one demo run, over chains and a payer that live on
// in the parent. Kills itself with SIGKILL at step number `killAt`. Its clock runs ten times as fast.
//   node api-child.ts <chain url> <payer socket> <db path> <killAt, 0 = never>
import { sha256 } from 'viem';
import { ApiService } from '../../src/api/service.ts';
import { DeskDb } from '../../src/desk/db.ts';
import { QuoteService } from '../../src/desk/quoteService.ts';
import { Watcher } from '../../src/desk/watcher.ts';
import { payerClient } from '../../src/payer/socket.ts';
import { CHECKER, RECIPIENT } from './bench.ts';
import { DESK_KEY, FakeZcash, QUOTE_SIGNER, RESERVER, SETTLER } from './fakes.ts';
import { remoteDesk } from './remote.ts';

const T0 = 1_780_000_000_000;
const real = Date.now;
Date.now = () => T0 + (real() - T0) * 10;

const [url, socket, path, killAt] = [process.argv[2]!, process.argv[3]!, process.argv[4]!, Number(process.argv[5])];
let step = 0;
const onStep = (label: string) => {
  process.stdout.write(`${label}\n`);
  if (++step === killAt) process.kill(process.pid, 'SIGKILL');
};
const chain = remoteDesk(url);
const zcash = new FakeZcash();
const db = new DeskDb(path, onStep);
const payer = payerClient(socket);
const common = { db, chain, fhe: chain, onStep, rebroadcastMs: 0, lostAfterMs: 0 };
const quotes = await QuoteService.start({ ...common, server: zcash, reserver: RESERVER, quoteSigner: QUOTE_SIGNER, payTo: 'utest1fakedesk', pollMs: 1 });
const watcher = await Watcher.start({ ...common, wallet: zcash, server: zcash, settler: SETTLER, deskKey: DESK_KEY, receiptRetryMs: 0 });
const api = new ApiService({ db, chain, quotes, payer, server: zcash, relayer: { works: true, reads: true, trial: false, probe: async () => {} }, balance: async () => 10n ** 18n, inventory: { free: 500_000_000n, at: 0 }, payTo: 'utest1fakedesk', log: () => {} });

const secret = `0x${'5e'.repeat(32)}` as const;
const start = { clientRunId: 'ab'.repeat(16), runSecretHash: sha256(secret), mode: 'demo', recipient: RECIPIENT, checker: CHECKER, zatoshi: '30000', wantsGas: true };
const until = real() + 40_000;
let id: string | null = null;
let state = 'none';
while (state !== 'SETTLED' && real() < until) {
  // The wallet's view of the payment: whatever the payer's network took, mined at a height that is always the same.
  const [order] = db.orders();
  const job = order && (await payer.job(order.orderId));
  if (order && job?.txid && !zcash.txs.has(job.txid)) {
    watcher.onTx(zcash.add([{ memo: order.quote.memo, zat: order.quote.zatoshi }], order.quote.payByHeight - 30, job.txid));
    zcash.tip += 2;
  }
  await watcher.tick();
  await watcher.idle();
  watcher.publish();
  await api.pass();
  await api.idle();
  if (!id) id = (api.create(start, '192.0.2.1').body as { runId?: string }).runId ?? null;
  if (!id) continue;
  state = (api.get(id, 0, secret).body as { view: { state: string } }).view.state;
  if (state === 'RESERVED') api.pay(id, secret);
}
process.stdout.write(`end ${state}\n`);
process.exit();
