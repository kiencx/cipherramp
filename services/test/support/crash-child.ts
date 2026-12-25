// One order from quote to SETTLED (or EXPIRED) over a remote fake chain. Kills itself with SIGKILL at step number `killAt`.
//   node crash-child.ts <chain url> <db path> <killAt, 0 = never> <pay | expire>
import type { Hex } from 'viem';
import { DeskDb } from '../../src/desk/db.ts';
import { QuoteService } from '../../src/desk/quoteService.ts';
import { Watcher } from '../../src/desk/watcher.ts';
import { CHECKER, RECIPIENT } from './bench.ts';
import { DESK_KEY, FakeZcash, QUOTE_SIGNER, RESERVER, SETTLER } from './fakes.ts';
import { remoteDesk } from './remote.ts';

const [url, path, killAt, mode] = [process.argv[2]!, process.argv[3]!, Number(process.argv[4]), process.argv[5]!];
let step = 0;
const onStep = (label: string) => {
  process.stdout.write(`${label}\n`);
  if (++step === killAt) process.kill(process.pid, 'SIGKILL');
};
const chain = remoteDesk(url);
const zcash = new FakeZcash(); // the Zcash chain does not depend on the process: it is rebuilt from the order
const db = new DeskDb(path, onStep);
const quotes = await QuoteService.start({ db, chain, server: zcash, fhe: chain, reserver: RESERVER, quoteSigner: QUOTE_SIGNER, payTo: 'utest1fakedesk', rebroadcastMs: 0, pollMs: 1, onStep });
if (!db.orders().length) {
  await quotes.quote({ zatoshi: 20_000n, recipient: RECIPIENT, checker: CHECKER, wantsGas: true, lockSeconds: 1800 });
}
const q = db.orders()[0]!.quote;
await quotes.reserve(q.orderId);

if (mode === 'pay') {
  zcash.add([{ memo: q.memo }], q.payByHeight - 30, q.orderId.slice(2) as Hex);
  zcash.tip += 2;
} else {
  zcash.tip = q.payByHeight + 3;
  await chain.waitUntil(q.expiry + 10);
}
const watcher = await Watcher.start({ db, wallet: zcash, server: zcash, chain, settler: SETTLER, fhe: chain, deskKey: DESK_KEY, onStep, rebroadcastMs: 0, receiptRetryMs: 0 });
const goal = mode === 'pay' ? 'SETTLED' : 'EXPIRED';
for (let i = 0; i < 40 && db.order(q.orderId)!.state !== goal; i++) {
  await watcher.tick();
  await watcher.idle();
}
process.stdout.write(`end ${db.order(q.orderId)!.state}\n`);
process.exit();
