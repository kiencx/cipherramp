// The API process: node services/src/cli/api.ts --config <api config file>
// Prints one JSON line per event, with nothing in it that says who asked or how much. Ends on SIGTERM or SIGINT; start
// it again then, it continues from its database.
import { readFileSync } from 'node:fs';
import type { Address } from 'viem';
import { WatchedFhe } from '../api/relayer.ts';
import { apiServer } from '../api/http.ts';
import { ApiService } from '../api/service.ts';
import { deskChain, makePublicClient } from '../bsc/chain.ts';
import { encryptThread } from '../bsc/encrypt-thread.ts';
import { zamaFhe } from '../bsc/fhe.ts';
import { loadAccount, options, readSecret } from '../core/config.ts';
import { logCrashes, Loop, serviceLog as log } from '../core/loop.ts';
import { errorText } from '../core/util.ts';
import { DeskDb } from '../desk/db.ts';
import { QuoteService } from '../desk/quoteService.ts';
import { payerClient } from '../payer/socket.ts';
import { Lightwalletd } from '../zcash/lightwalletd.ts';

/** Holds paths and public facts, no key. */
interface ApiConfig {
  chain: 'sim' | 'live';
  rpcUrl: string;
  desk: Address;
  lightwalletd: string;
  /** Folder with bsc/reserver.key and bsc/quote-signer.key. */
  keys: string;
  db: string;
  payerSocket: string;
  /** The desk's Zcash address. */
  payTo: string;
  /** What `pnpm desk:owner` said was free, in base units, and when, in milliseconds. */
  inventory: { free: string; at: number };
  listen: { host: string; port: number };
  /** File with the key shared with the forwarder, 0x and 64 hex characters, mode 600. */
  forwarderKey: string;
  tls: { key: string; cert: string };
  alive?: string;
}
logCrashes();
const config = JSON.parse(readFileSync(options({ config: '' }).config, 'utf8')) as ApiConfig;
if (!config.payTo.startsWith('utest1')) throw new Error('payTo is not a Zcash testnet address');

const reserver = loadAccount(config.keys, 'reserver');
const chain = deskChain(makePublicClient(config.rpcUrl), config.desk);
const client = makePublicClient(config.rpcUrl);
const db = new DeskDb(config.db);
const server = new Lightwalletd(config.lightwalletd, { retryWaitsMs: [1000] });
const simulated = config.chain === 'sim';
// Visitors are answered on this thread, so nothing is encrypted on it. The other thread is told the address, not the key.
const relayer = new WatchedFhe(encryptThread(zamaFhe(reserver, config.rpcUrl, simulated), { address: reserver.address, rpcUrl: config.rpcUrl, simulated }), config.desk);
let failed: string | null = null;
let loop: Loop | null = null;
let stopping = false;
const stop = () => {
  stopping = true;
  loop?.stop();
};
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
try {
  const quotes = await QuoteService.start({ db, chain, server, fhe: relayer, reserver, quoteSigner: loadAccount(config.keys, 'quote-signer'), payTo: config.payTo, log });
  const service = new ApiService({
    db, chain, quotes, server, relayer, log, payTo: config.payTo, payer: payerClient(config.payerSocket),
    balance: (address) => client.getBalance({ address }), inventory: { free: BigInt(config.inventory.free), at: config.inventory.at },
  });
  loop = new Loop({ everyMs: 1000, log, alive: config.alive ?? null, pass: () => service.pass() });
  const door = apiServer(service, {
    key: readSecret(config.forwarderKey), log,
    tls: { key: readFileSync(config.tls.key, 'utf8'), cert: readFileSync(config.tls.cert, 'utf8') },
  });
  await new Promise<void>((resolve, reject) => door.once('error', reject).listen(config.listen.port, config.listen.host, resolve));
  log('ready', { port: config.listen.port });
  if (stopping) loop.stop();
  await loop.run();
  service.stop();
  door.close();
} catch (e) {
  failed = errorText(e);
}
if (failed) {
  log('fatal', { error: failed });
  process.exitCode = 1;
}
relayer.close();
// Work that is still under way is in the database or has not begun; the next process goes on with it.
process.exit();
