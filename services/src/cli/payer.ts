// The payer process: node services/src/cli/payer.ts --config <payer config file>
// Prints one JSON line per event. Ends on SIGTERM, on SIGINT, or with code 1 when the wallet process dies or no longer
// follows the chain; start it again then, it continues from its database.
import { readFileSync } from 'node:fs';
import { options, ZWALLET_BIN } from '../core/config.ts';
import { logCrashes, Loop, serviceLog as log, WalletGuard } from '../core/loop.ts';
import { errorText } from '../core/util.ts';
import { PayerService } from '../payer/service.ts';
import { servePayer } from '../payer/socket.ts';
import { Lightwalletd } from '../zcash/lightwalletd.ts';
import { Payer } from '../zcash/payer.ts';
import { Zwallet } from '../zcash/zwallet.ts';

/** Holds paths and addresses, no key: the wallet reads its own seed. */
interface PayerConfig {
  wallet: string;
  db: string;
  socket: string;
  lightwalletd: string;
  /** The desk's Zcash address: the only one that is ever paid. */
  payTo: string;
  alive?: string;
}
logCrashes();
const config = JSON.parse(readFileSync(options({ config: '' }).config, 'utf8')) as PayerConfig;
if (!config.payTo.startsWith('utest1')) throw new Error('payTo is not a Zcash testnet address');

const server = new Lightwalletd(config.lightwalletd);
let failed: string | null = null;
const loop: Loop = new Loop({
  everyMs: 1000, log, alive: config.alive ?? null,
  async pass() {
    await service.tick();
    if (guard.stuck()) end('the wallet does not follow the chain any more');
  },
});
const end = (why: string) => {
  if (!loop.stopping) failed = why;
  loop.stop();
};
process.once('SIGTERM', () => loop.stop());
process.once('SIGINT', () => loop.stop());

const wallet = await Zwallet.open({ bin: ZWALLET_BIN, dir: config.wallet, server: config.lightwalletd }, {
  scan: () => loop.wake(),
  problem: (text: string) => log('wallet-problem', { text }),
  stderr: (text: string) => log('wallet-stderr', { text }),
});
wallet.once('exit', () => end('the wallet process ended'));
const guard = new WalletGuard(() => wallet.scan, server);
const payer = new Payer(config.db, wallet, server, { log });
const service = new PayerService({ db: config.db, payer, wallet, own: wallet.info.address, payTo: config.payTo, log });
try {
  await servePayer(config.socket, service, log);
  log('ready');
  await loop.run();
} catch (e) {
  failed = errorText(e);
}
if (failed) {
  log('fatal', { error: failed });
  process.exitCode = 1;
}
service.stop();
await wallet.quit();
server.close();
process.exit();
