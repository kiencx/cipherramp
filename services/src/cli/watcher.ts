// The watcher process: node services/src/cli/watcher.ts --config <run config file>
// Prints one JSON line per event. Ends on SIGTERM, on SIGINT, or with code 1 when the wallet process dies or no longer
// follows the chain; start it again then, it continues from its database.
import { deskChain, makePublicClient } from '../bsc/chain.ts';
import { zamaFhe } from '../bsc/fhe.ts';
import { loadAccount, loadDeskKey, loadRunConfig, options, ZWALLET_BIN } from '../core/config.ts';
import { logCrashes, Loop, reporting, serviceLog as log, WalletGuard } from '../core/loop.ts';
import { errorText } from '../core/util.ts';
import { DeskDb } from '../desk/db.ts';
import { Watcher } from '../desk/watcher.ts';
import { Lightwalletd } from '../zcash/lightwalletd.ts';
import type { WalletTx } from '../zcash/types.ts';
import { Zwallet } from '../zcash/zwallet.ts';

logCrashes();
const config = loadRunConfig(options({ config: '' }).config);
const settler = loadAccount(config.keys, 'settler');
const db = new DeskDb(config.db);
const server = new Lightwalletd(config.lightwalletd);
const client = makePublicClient(config.rpcUrl);
const fhe = zamaFhe(settler, config.rpcUrl, config.chain === 'sim');
let watcher: Watcher | null = null;
let failed: string | null = null;
let caughtUp = false;

const loop: Loop = new Loop({
  everyMs: 2000, log, alive: config.alive ?? null,
  async pass() {
    const { complete, height } = wallet.scan;
    try {
      await watcher!.tick();
    } finally {
      watcher!.publish();
    }
    if (complete && !caughtUp) {
      caughtUp = true;
      log('caught-up', { height, inMempool: db.countPayments('mempool') });
    }
    if (guard.stuck()) end('the wallet does not follow the chain any more');
  },
});
const end = (why: string) => {
  if (!loop.stopping) failed = why;
  loop.stop();
};
process.once('SIGTERM', () => loop.stop());
process.once('SIGINT', () => loop.stop());

const wallet = await Zwallet.open(
  { bin: ZWALLET_BIN, dir: config.watchWallet, server: config.lightwalletd },
  {
    // Reports before the watcher exists are not lost: its first pass reads the whole list.
    tx: (tx: WalletTx) => (watcher?.onTx(tx), loop.wake()),
    gone: (txid: string) => (watcher?.onGone(txid), loop.wake()),
    scan: () => loop.wake(),
    problem: (text: string) => log('wallet-problem', { text }),
    stderr: (text: string) => log('wallet-stderr', { text }),
  },
);
wallet.once('exit', () => end('the wallet process ended'));
const guard = new WalletGuard(() => wallet.scan, server); // asks beside the passes, so it does not count as progress

try {
  watcher = await Watcher.start({
    db, wallet, settler, fhe, log,
    // A pass asks once or more per payment, and a server that is silent takes up to 52 s each time.
    server: reporting(server, () => loop.progress()),
    chain: deskChain(reporting(client, () => loop.progress()), config.desk),
    beside: deskChain(client, config.desk), // receipts are read beside the passes, like the guard's questions
    deskKey: loadDeskKey(config.keys),
  });
  log('ready', { address: wallet.info.address });
  await loop.run();
} catch (e) {
  failed = errorText(e);
}
if (failed) {
  log('fatal', { error: failed });
  process.exitCode = 1;
}
watcher?.stop();
await wallet.quit();
fhe.close();
server.close();
db.close();
process.exit();
