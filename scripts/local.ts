// The whole product on this machine: cr-watcher, cr-payer, cr-api and the production build of the website, joined as on
// the hosted machine (DESIGN-G2 section 5): TLS with a pinned certificate and a mark on every request. All on 127.0.0.1.
//
//   pnpm local --chain sim                 a local fork of chain 97 and a made-up Zcash network; costs nothing
//   pnpm local --chain live                prints desk, limits, gas and inventory, and starts nothing
//   pnpm local --chain live --yes-live     public testnets: every order then costs test BNB and test ZEC
//
// Options: --port 3201 (website). For sim: --name (its folder), --settles 12 (releases per hour), --block-seconds 6,
// --zcash-notes 8 (notes in the payer's wallet). Ctrl-C ends everything; what was under way goes on at the next start.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bytesToHex, formatEther, formatUnits } from 'viem';
import { generatePrivateKey } from 'viem/accounts';
import { LIGHTWALLETD, LIVE_DEPLOYMENT, loadDeployment, LOCAL, options, readSecret, REPO, walletDir, ZWALLET_BIN } from '../services/src/core/config.ts';
import { DEMO_LIMITS, QUOTE_DEFAULTS } from '../services/src/core/constants.ts';
import { errorText, sleep, toJson } from '../services/src/core/util.ts';
import { decryptFree } from '../services/src/desk/owner.ts';
import { preflight } from '../services/src/desk/preflight.ts';
import { Lightwalletd } from '../services/src/zcash/lightwalletd.ts';
import { startZcashStandIn, type ZcashStandIn } from '../sim/zcash.ts';
import { type Env, liveEnvironment, simulatedEnvironment, SIMULATED_PARTS } from './environment.ts';
import { database, freePort, makeCertificate, portIsFree, Program, usersOf, walletLock } from './local-process.ts';

const WEB = join(REPO, 'web');
const NEXT = join(WEB, 'node_modules/next/dist/bin/next');
/** Gas of one reservation and one release as measured on chain 97 (DESIGN-G2 7.3), at 0.1 gwei. */
const [RESERVE_WEI, SETTLE_WEI] = [66_800_000_000_000n, 58_000_000_000_000n];
/** cr-api takes no new order when the desk holds less than so many drips. */
const DRIPS_FLOOR = 10n;

const argv = process.argv.slice(2);
const yesLive = argv.includes('--yes-live');
const o = options({ chain: '', port: '3201', name: '', settles: String(DEMO_LIMITS.maxSettlesPerHour), 'block-seconds': '6', 'zcash-notes': '8' }, argv.filter((a) => a !== '--yes-live'));
const whole = (name: 'port' | 'settles' | 'block-seconds' | 'zcash-notes', max: number): number => {
  const n = Number(o[name]);
  if (!Number.isSafeInteger(n) || n < 1 || n > max) throw new Error(`--${name} must be a whole number from 1 to ${max}`);
  return n;
};
const say = (line: string) => console.log(line);

let env: Env | null = null;
let zcash: ZcashStandIn | null = null;
/** In the order they are started; they are stopped the other way round. */
const programs: Program[] = [];
let stopping: Promise<void> | null = null;
/** Ends everything this process has started. */
const stop = (): Promise<void> =>
  (stopping ??= (async () => {
    for (const p of programs) p.noMore();
    for (const p of [...programs].reverse()) await p.stop();
    zcash?.stop();
    env?.close();
  })());
const signalled = (signal: string) => {
  if (stopping) return;
  say(`\n${signal}: stopping. A wallet that is saving can take half a minute.`);
  void stop().then(() => {
    say('stopped');
    process.exit(0);
  });
};
for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(s, () => signalled(s));

/** The address the website is built with. A quote with another one would be refused by every browser. */
function siteAddress(): string {
  const found = /export const PAY_TO = '(utest1[0-9a-z]+)'/.exec(readFileSync(join(WEB, 'lib/config.ts'), 'utf8'))?.[1];
  if (!found) throw new Error('web/lib/config.ts has no PAY_TO');
  return found;
}
function refuseIfUsed(files: string[]): void {
  const users = usersOf(files);
  if (users.length) throw new Error(`already in use, stop it first:\n${users.map((u) => `  ${u.file} by ${u.command} (pid ${u.pid})`).join('\n')}`);
}

interface Parts {
  /** Configuration, logs and the secrets made for this start. */
  dir: string;
  watchWallet: string;
  payerWallet: string;
  db: string;
  payerDb: string;
  lightwalletd: string;
  free: bigint;
  freeAt: number;
  zwallet: string;
  /** Null: the site's own build. */
  simBuild: string | null;
}

async function sim(): Promise<Parts> {
  const folder = 'g2';
  const name = o.name || `sim-${new Date().toISOString().slice(0, 19).replace(/\D/g, '')}`;
  if (!/^[\w-]{1,40}$/.test(name)) throw new Error('--name takes letters, digits, - and _');
  const dir = join(LOCAL, folder, name);
  if (existsSync(dir)) {
    refuseIfUsed([...database(join(dir, 'desk.db')), ...database(join(dir, 'payer.db'))]);
    throw new Error(`${dir} exists; a simulation always starts new, take another --name`);
  }
  const [settles, seconds, notes] = [whole('settles', 1000), whole('block-seconds', 600), whole('zcash-notes', 100)];
  say('Starting a local fork of chain 97 and a desk on it…');
  const free = 500_000_000n;
  env = await simulatedEnvironment(name, free, { folder, limits: { ...DEMO_LIMITS, maxSettlesPerHour: settles } });
  zcash = await startZcashStandIn(siteAddress(), seconds * 1000);
  const wallet = (kind: string, address: string, has_spend_key: boolean) => {
    const at = join(dir, 'wallets', kind);
    mkdirSync(at, { recursive: true, mode: 0o700 });
    writeFileSync(join(at, 'wallet.json'), toJson({ address, has_spend_key, network: zcash!.control }), { mode: 0o600 });
    return at;
  };
  zcash.network.fund('utest1simulatedpayer', Array<number>(notes).fill(1_000_000));
  const zwallet = join(dir, 'zwallet');
  writeFileSync(zwallet, `#!${process.execPath}\nimport(${JSON.stringify(join(REPO, 'sim/zwallet.ts'))});\n`, { mode: 0o700 });
  const simBuild = join(dir, 'site.json');
  writeFileSync(simBuild, toJson({ rpcUrl: env.config.rpcUrl, desk: env.config.desk, lightwalletd: zcash.lightwalletd }), { mode: 0o600 });
  say('In the place of the real things:');
  for (const p of [...SIMULATED_PARTS, 'Zcash: a made-up network in this process, with stand-in wallets; no proof, no signature, no testnet', 'Website: a build of its own (.next-sim) that reads the fork and decrypts without Zama’s relayer']) say(`  - ${p}`);
  return {
    dir, watchWallet: wallet('watch', siteAddress(), false), payerWallet: wallet('payer', 'utest1simulatedpayer', true), db: env.config.db, payerDb: join(dir, 'payer.db'),
    lightwalletd: zcash.lightwalletd, free, freeAt: 0, zwallet, simBuild,
  };
}

async function live(): Promise<Parts> {
  const old = join(LOCAL, 'g1/live'); // the desk's history: payments already used, transactions already sent
  const [db, payerDb, watchWallet, payerWallet] = [join(old, 'desk.db'), join(old, 'payer.db'), walletDir('watch'), walletDir('payer')];
  const files = [...database(db), ...database(payerDb), walletLock(watchWallet), walletLock(payerWallet)];
  env = await liveEnvironment();
  const { chain, client, accounts, config } = env;
  const freeAt = Date.now();
  let free = 0n;
  const server = new Lightwalletd(LIGHTWALLETD);
  const checks = await preflight({
    client, chain, server, watch: null, payout: 4_000_000n, simulated: false,
    roles: { owner: accounts.owner.address, reserver: accounts.reserver.address, settler: accounts.settler.address, quoteSigner: accounts.quoteSigner.address },
    free: async () => (free = await decryptFree(client, config.desk, env!.ownerFhe)),
  });
  server.close();
  const i = await chain.info();
  const gas = async (name: string, address: `0x${string}`) => {
    const wei = await client.getBalance({ address });
    say(`  ${name.padEnd(9)} ${address}  ${formatEther(wei)} tBNB`);
    return wei;
  };
  say(`Desk ${config.desk} on BNB testnet, ${i.paused ? 'PAUSED' : 'not paused'}, ${i.openOrders} open orders`);
  say(`Limits: ${formatUnits(i.maxOrder, 6)} dollars an order, ${i.maxOpenOrders} open orders, ${i.maxSettlesPerHour} releases an hour, ${formatEther(i.gasDrip)} tBNB with each order`);
  say('Gas:');
  const desk = await gas('desk', config.desk);
  await gas('reserver', i.reserver);
  await gas('settler', i.settler);
  say(`Free inventory: ${formatUnits(free, 6)} cUSDCMock`);
  const spare = i.gasDrip === 0n ? null : desk < DRIPS_FLOOR * i.gasDrip ? 0n : (desk - DRIPS_FLOOR * i.gasDrip) / i.gasDrip + 1n;
  if (spare !== null) say(`Orders until cr-api pauses because the desk holds less than ${formatEther(DRIPS_FLOOR * i.gasDrip)} tBNB: ${spare}`);
  say(`Each order that is released costs about ${formatEther(RESERVE_WEI + SETTLE_WEI + i.gasDrip)} tBNB (reservation, release, gas for the recipient); a one-button run also 0.0003 to 0.0006 test ZEC and 0.00002 fee from the payer wallet.`);
  say('Also without any visitor: when fewer than 5 notes of the payer wallet can pay a run, it splits them, which is one Zcash transaction to itself for its fee.');
  say('Checks:');
  for (const c of checks) say(`  ${c.ok ? 'ok  ' : 'FAIL'} ${c.id}: ${c.detail}`);
  refuseIfUsed(files);
  say('Wallets and databases: used by no other process');
  if (!yesLive) throw new Error('nothing was started. This would run the live desk on the public testnets; add --yes-live to do it');
  const bad = checks.filter((c) => !c.ok);
  if (bad.length) throw new Error(`not started: ${bad.map((c) => c.id).join(', ')}`);
  if (loadDeployment(LIVE_DEPLOYMENT).desk !== config.desk || !readFileSync(join(WEB, 'lib/config.ts'), 'utf8').includes(config.desk)) throw new Error('the website is made for another desk');
  const dir = join(LOCAL, 'g2/live');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return { dir, watchWallet, payerWallet, db, payerDb, lightwalletd: LIGHTWALLETD, free, freeAt, zwallet: ZWALLET_BIN, simBuild: null };
}

async function start(p: Parts, port: number): Promise<void> {
  const { dir } = p;
  const { config } = env!;
  const at = (f: string) => join(dir, f);
  const write = (f: string, v: unknown) => (writeFileSync(at(f), toJson(v), { mode: 0o600 }), at(f));
  const failed = () => void stop().then(() => process.exit(1));
  const program = (name: string, args: string[], more: { env?: Record<string, string | undefined>; cwd?: string } = {}) => {
    const x = new Program({ name, args, log: at(`${name}.log`), say, ...more }, failed);
    programs.push(x);
    return x.start();
  };
  const cli = (f: string) => ['--no-warnings', join(REPO, 'services/src/cli', f)];
  const wallets = { ZWALLET_BIN: p.zwallet };

  say('Building the website…');
  const webEnv: NodeJS.ProcessEnv = { ...process.env, CIPHERRAMP_SIM: p.simBuild ?? undefined, CIPHERRAMP_MOCK: undefined, CIPHERRAMP_FHE_CHECK: undefined, NODE_ENV: undefined };
  const build = (args: string[]) => {
    try {
      execFileSync(process.execPath, args, { cwd: WEB, env: webEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      const { stdout, stderr } = e as { stdout?: Buffer; stderr?: Buffer };
      throw new Error(`the website does not build:\n${stdout}${stderr}`);
    }
  };
  build([NEXT, 'build']);
  if (!p.simBuild) build([join(WEB, 'scripts/check-build.mjs')]);
  if (stopping) return;

  // Secrets of this start: the mark on the website's requests, and the certificate of cr-api.
  rmSync(at('forwarder.key'), { force: true });
  writeFileSync(at('forwarder.key'), `${generatePrivateKey()}\n`, { mode: 0o600 });
  rmSync(at('tls.key'), { force: true });
  makeCertificate(at('tls.key'), at('tls.pem'));

  say('Starting cr-watcher and cr-payer; a wallet reads the blocks it has missed first…');
  const watcher = program('cr-watcher', [...cli('watcher.ts'), '--config', write('watcher.json', { ...config, lightwalletd: p.lightwalletd, watchWallet: p.watchWallet, db: p.db, alive: at('watcher.alive') })], { env: wallets });
  const payTo = String((await watcher.event('ready', 180_000)).address);
  say('  cr-watcher ready');
  if (payTo !== siteAddress()) throw new Error('the watched wallet is not the one whose address the website shows');
  // The system cuts off the path of a socket after about 100 bytes, without a word.
  const socket = Buffer.byteLength(at('payer.sock')) < 100 ? at('payer.sock') : join(mkdtempSync(join(tmpdir(), 'cr-')), 'payer.sock');
  const payer = program('cr-payer', [...cli('payer.ts'), '--config', write('payer.json', { wallet: p.payerWallet, db: p.payerDb, socket, lightwalletd: p.lightwalletd, payTo, alive: at('payer.alive') })], { env: wallets });
  await payer.event('ready', 180_000);
  say('  cr-payer ready');
  await watcher.event('caught-up', 20 * 60_000);
  say('  cr-watcher has read every Zcash block');

  const apiPort = await freePort();
  const api = program('cr-api', [...cli('api.ts'), '--config', write('api.json', {
    chain: config.chain, rpcUrl: config.rpcUrl, desk: config.desk, lightwalletd: p.lightwalletd, keys: config.keys, db: p.db, payerSocket: socket, payTo,
    inventory: { free: p.free.toString(), at: p.freeAt }, listen: { host: '127.0.0.1', port: apiPort }, forwarderKey: at('forwarder.key'), tls: { key: at('tls.key'), cert: at('tls.pem') }, alive: at('api.alive'),
  })]);
  await api.event('ready', 120_000);
  say(`  cr-api ready on https://127.0.0.1:${apiPort}`);

  const web = program('web', [NEXT, 'start', '--hostname', '127.0.0.1', '--port', String(port)], {
    cwd: WEB,
    env: {
      ...webEnv, BACKEND_URL: `https://127.0.0.1:${apiPort}`, BACKEND_CERT_PEM: readFileSync(at('tls.pem'), 'utf8'),
      BACKEND_HMAC_KEY: bytesToHex(readSecret(at('forwarder.key'))).slice(2),
    },
  });
  await web.until('ready line', 60_000, (l) => (/Ready in/.test(l) ? true : null));
  const site = `http://127.0.0.1:${port}`;
  say('  website ready');

  // Through the forwarder, as a browser asks.
  let status: { mode: string; reason: string | null; own: { mode: string; reason: string | null } } | null = null;
  for (const until = Date.now() + 90_000; !stopping && Date.now() < until && status?.mode !== 'live'; await sleep(1000)) {
    status = await fetch(`${site}/api/status`, { signal: AbortSignal.timeout(10_000) }).then(async (r) => (r.ok ? ((await r.json()) as never) : status)).catch(() => status);
  }
  if (stopping) return;
  const now = (s: { mode: string; reason: string | null }) => `${s.mode}${s.reason ? ` (${s.reason})` : ''}`;
  say(status ? `One-button runs: ${now(status)}. Orders of /pay: ${now(status.own)}.` : 'The desk does not answer through the website yet; see the log of cr-api.');
  write('ready.json', {
    site, chain: config.chain, desk: config.desk, rpcUrl: config.rpcUrl, zcash: zcash?.control ?? null, launcher: process.pid,
    pids: { watcher: watcher.pid, payer: payer.pid, api: api.pid, web: web.pid },
  });
  say(`\nOpen ${site}\nLogs and configuration: ${dir}`);
  if (zcash) say(`To pay an order of /pay: curl -d '{"zat": 50000, "memo": "CR1:…"}' ${zcash.control}/pay`);
  say(`Quotes hold for ${QUOTE_DEFAULTS.payWindowBlocks} Zcash blocks. Ctrl-C stops everything.`);
}

try {
  if (o.chain !== 'sim' && o.chain !== 'live') throw new Error('--chain is sim or live');
  if (o.chain === 'sim' && yesLive) throw new Error('--yes-live belongs to --chain live');
  const port = whole('port', 65_535);
  if (!(await portIsFree(port))) throw new Error(`port ${port} is in use; take another with --port`);
  const parts = o.chain === 'sim' ? await sim() : await live();
  if (!stopping) await start(parts, port);
} catch (e) {
  if (!stopping) {
    console.error(e instanceof Error ? e.message : errorText(e));
    await stop();
    process.exit(1);
  }
}
