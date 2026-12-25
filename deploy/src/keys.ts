// On the machine, as root: the secrets of the services. Prints addresses and file names, never a key.
//   sudo cr-tool keys new <public ip>     makes what is missing: reserver, settler, forwarder key, TLS key and certificate
//   sudo cr-tool keys new-payer           makes the payer's wallet; its address is to be funded
//   sudo cr-tool keys import [--from-height N]     takes desk.ufvk.json, kdesk.key and quote-signer.key out of
//                                         /run/cipherramp-incoming, and removes that folder whether they were taken or not
//   sudo cr-tool keys unpack              for a lost machine: a tar of `cr-backup export keys` from stdin
//   sudo cr-tool keys show                the addresses
// Nothing that exists is ever written over. What is there already with the same content is kept, and its owner and mode
// are put right.
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { isIPv4 } from 'node:net';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { bytesToHex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { readSecret } from '../../services/src/core/config.ts';
import { errorText, toJson, writeFileAtomic } from '../../services/src/core/util.ts';
import type { WatcherReport } from '../../services/src/desk/db.ts';
import { Lightwalletd } from '../../services/src/zcash/lightwalletd.ts';
import { copies } from './backup.ts';
import { DATABASES, ETC, readJson, sh, VAR } from './machine.ts';

const KEYS = `${VAR}/keys`;
const FILES = {
  reserver: { path: `${KEYS}/api/bsc/reserver.key`, user: 'cr-api' },
  quoteSigner: { path: `${KEYS}/api/bsc/quote-signer.key`, user: 'cr-api' },
  forwarder: { path: `${KEYS}/api/forwarder.key`, user: 'cr-api' },
  tls: { path: `${KEYS}/api/tls.key`, user: 'cr-api' },
  settler: { path: `${KEYS}/watcher/bsc/settler.key`, user: 'cr-watcher' },
  deskKey: { path: `${KEYS}/watcher/kdesk.key`, user: 'cr-watcher' },
} as const;
const INCOMING = '/run/cipherramp-incoming';
const CERT = `${ETC}/api-cert.pem`;
const PAYER = `${VAR}/wallets/payer`;
const WATCH = `${VAR}/wallets/watch`;
/** The payer's address, beside its wallet, so that it can be asked for without opening that. */
const PAYER_ADDRESS = `${PAYER}/address.txt`;
const ZWALLET = '/opt/cipherramp/current/bin/zwallet';
const facts = readJson<{ lightwalletd: string; payTo: string }>(join(import.meta.dirname, '../facts.json'));

const own = (f: { path: string; user: string }, mode = '0400') => (sh('chown', `${f.user}:${f.user}`, f.path), sh('chmod', mode, f.path));
const addressOf = (path: string) => (existsSync(path) ? privateKeyToAccount(bytesToHex(readSecret(path))).address : null);
/** The public side of what is here, for preflight.ts and for the owner. */
function publish(ip?: string): void {
  const file = join(ETC, 'addresses.json');
  const old = existsSync(file) ? readJson<{ ip: string }>(file) : null;
  const payer = existsSync(PAYER_ADDRESS) ? readFileSync(PAYER_ADDRESS, 'utf8').trim() : null;
  const all = { ip: ip ?? old?.ip, reserver: addressOf(FILES.reserver.path), settler: addressOf(FILES.settler.path), quoteSigner: addressOf(FILES.quoteSigner.path), payer, viewingWallet: !empty(WATCH) };
  writeFileAtomic(file, `${toJson(all)}\n`, 0o644);
  console.log(toJson(all));
}
/** Runs zwallet as the user who owns the wallet, and gives back the last line it printed. */
function zwallet(user: string, ...args: string[]): { ev: string; error?: string; wallet?: { address: string; birthday: number; has_spend_key: boolean } } {
  let out: string;
  try {
    out = execFileSync('runuser', ['-u', user, '--', ZWALLET, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], cwd: '/' });
  } catch (e) {
    out = String((e as { stdout?: string }).stdout ?? '') || '{"ev":"fatal","error":"no answer"}';
  }
  const last = JSON.parse(out.trim().split('\n').at(-1)!) as ReturnType<typeof zwallet>;
  if (last.ev === 'fatal') throw new Error(`zwallet: ${last.error}`);
  return last;
}
/** Takes a key file from `from`, unless the same one is here already. Another one is never replaced. */
function place(from: string, f: { path: string; user: string }, name: string): void {
  if (existsSync(f.path)) {
    if (!readFileSync(from).equals(readFileSync(f.path))) throw new Error(`${f.path} is here already and holds ANOTHER key than ${name}. Nothing was replaced`);
    own(f);
    return console.log(`kept ${name}: the same one is here already`);
  }
  copyFileSync(from, f.path);
  own(f);
  console.log(`took ${name}`);
}
const empty = (dir: string) => !existsSync(join(dir, 'zingo-wallet.dat')) && !existsSync(join(dir, 'wallet.json'));

function fresh(ip: string): void {
  if (!isIPv4(ip)) throw new Error('give the public IPv4 address of this machine');
  for (const f of [FILES.reserver, FILES.settler, FILES.forwarder]) {
    if (existsSync(f.path)) {
      own(f);
      readSecret(f.path);
      console.log(`kept ${f.path}`);
    } else {
      writeFileSync(f.path, `${generatePrivateKey()}\n`, { mode: 0o400, flag: 'wx' });
      own(f);
      console.log(`made ${f.path}`);
    }
  }
  if (existsSync(FILES.tls.path) && existsSync(CERT)) {
    if (!sh('openssl', 'x509', '-in', CERT, '-noout', '-ext', 'subjectAltName').split(/[\s,]+/).includes(`Address:${ip}`)) throw new Error(`${CERT} is for another address than ${ip}. To make a new one, delete it first`);
    own(FILES.tls);
    console.log(`kept ${CERT}`);
  } else {
    // Two years, one certificate, and the website accepts no other. 127.0.0.1 is for cr-doctor and the tests.
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '730', '-subj', '/CN=cipherramp-api',
      '-addext', `subjectAltName=IP:${ip},IP:127.0.0.1`, '-keyout', FILES.tls.path, '-out', CERT,
    ], { stdio: 'ignore' });
    own(FILES.tls);
    sh('chmod', '0644', CERT);
    console.log(`made ${CERT} for ${ip}`);
  }
  publish(ip);
}

function newPayer(): void {
  if (!empty(PAYER)) throw new Error(`${PAYER} holds a wallet already`);
  const { wallet } = zwallet('cr-payer', 'create', '--dir', PAYER, '--server', facts.lightwalletd);
  writeFileSync(PAYER_ADDRESS, `${wallet!.address}\n`, { mode: 0o644 });
  sh('chown', 'cr-payer:cr-payer', PAYER_ADDRESS);
  console.log(`payer wallet made, birthday ${wallet!.birthday}. Its address:\n${wallet!.address}`);
  publish();
}

async function take(from: string, fromHeight: string): Promise<void> {
  if (fromHeight && !/^[1-9]\d{0,8}$/.test(fromHeight)) throw new Error('--from-height is a Zcash block height');
  const names = { ufvk: 'desk.ufvk.json', deskKey: 'kdesk.key', quoteSigner: 'quote-signer.key' } as const;
  for (const n of Object.values(names)) {
    if (!existsSync(join(from, n))) throw new Error(`${n} is not in ${from}`);
    if (statSync(join(from, n)).mode & 0o077) throw new Error(`${n} can be read by others`);
  }
  readSecret(join(from, names.deskKey)); // throws, without the text, when it is no key
  readSecret(join(from, names.quoteSigner));
  const watch = WATCH;
  // Both before the wallet: a refusal must come before anything is written.
  for (const [name, f] of [[names.deskKey, FILES.deskKey], [names.quoteSigner, FILES.quoteSigner]] as const) {
    if (existsSync(f.path) && !readFileSync(join(from, name)).equals(readFileSync(f.path))) throw new Error(`${f.path} is here already and holds ANOTHER key than ${name}. Nothing was changed`);
  }
  if (empty(watch)) await makeWatchWallet(join(from, names.ufvk), watch, await birthday(Number(fromHeight)));
  else {
    const out = join(watch, 'compare.json');
    rmSync(out, { force: true });
    try {
      zwallet('cr-watcher', 'export-ufvk', '--dir', watch, '--out', out);
      if (readJson<{ ufvk: string }>(out).ufvk !== readJson<{ ufvk: string }>(join(from, names.ufvk)).ufvk) throw new Error(`${watch} holds the wallet of ANOTHER viewing key. Nothing was changed`);
    } finally {
      rmSync(out, { force: true });
    }
    console.log('kept the viewing wallet: it is of the same key');
  }
  place(join(from, names.deskKey), FILES.deskKey, names.deskKey);
  place(join(from, names.quoteSigner), FILES.quoteSigner, names.quoteSigner);
  publish();
}

/**
 * The block from which the viewing wallet reads. For a new desk it is today's: the wallet then never sees the payments of
 * G0 and G1, which the new database could only list as unknown.
 *
 * With a database that goes on (a lost machine) it must be older than that database's oldest payment. Everything since
 * the copy has to be seen, and cr-watcher takes a payment that is in the database and not in the wallet for one that was
 * undone: it would stop the release of a paid order.
 */
async function birthday(given: number): Promise<number> {
  const server = new Lightwalletd(facts.lightwalletd);
  const { height: tip } = await server.latest().finally(() => server.close());
  if (given > tip) throw new Error(`--from-height ${given} is not mined yet; the newest block is ${tip}`);
  if (given) return given;
  const copy = copies()[0];
  const path = existsSync(DATABASES.desk.path) && statSync(DATABASES.desk.path).size > 0 ? DATABASES.desk.path : copy ? `${VAR}/backup/${copy}/desk.db` : null;
  if (!path) return tip - 20;
  let known: number[];
  try {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const oldest = db.prepare("SELECT min(height) AS h FROM payments WHERE status<>'gone'").get() as { h: number | null };
      const report = db.prepare("SELECT value FROM meta WHERE key='watcher'").get() as { value: string } | undefined;
      known = [oldest.h, report && (JSON.parse(report.value) as WatcherReport).scan.height].filter((h): h is number => typeof h === 'number' && h > 0);
    } finally {
      db.close();
    }
  } catch (e) {
    throw new Error(`${path} does not say how far it had read (${errorText(e)}): --from-height N, docs/DEPLOY.md, "A lost machine"`);
  }
  if (known.length === 0) throw new Error(`${path} does not say how far it had read: --from-height N, docs/DEPLOY.md, "A lost machine"`);
  const from = Math.max(1, Math.min(tip, ...known) - 100);
  console.log(`a database is here: the viewing wallet reads from block ${from}, before its oldest payment; ${tip - from} blocks to read`);
  return from;
}

async function makeWatchWallet(ufvkFile: string, watch: string, height: number): Promise<void> {
  const key = { ...readJson<{ ufvk: string }>(ufvkFile), birthday: height };
  const file = `${watch}/import.json`;
  writeFileSync(file, JSON.stringify(key), { mode: 0o400, flag: 'wx' });
  sh('chown', 'cr-watcher:cr-watcher', file);
  try {
    const { wallet } = zwallet('cr-watcher', 'import-ufvk', '--dir', watch, '--ufvk-file', file);
    if (wallet!.has_spend_key) throw new Error('that key can spend: it must not be on this machine');
    if (wallet!.address !== facts.payTo) throw new Error('that viewing key belongs to another address than the one the website shows');
    console.log(`viewing wallet made: it is the address the website shows, it cannot spend, birthday ${wallet!.birthday}`);
  } catch (e) {
    for (const f of ['zingo-wallet.dat', 'wallet.json', 'zwallet.lock']) rmSync(join(watch, f), { force: true });
    throw e;
  } finally {
    rmSync(file);
  }
}

/** What `cr-backup export keys` packed, each file to its place. Not the TLS key: a new machine has a new address. */
function unpack(): void {
  const tmp = mkdtempSync('/run/cipherramp-unpack-');
  try {
    const { status } = spawnSync('tar', ['-C', tmp, '--no-same-owner', '-xf', '-'], { stdio: ['inherit', 'ignore', 'inherit'] });
    if (status !== 0) throw new Error('that tar is damaged; nothing was changed');
    const all = [['reserver', 'keys/api/bsc/reserver.key'], ['quoteSigner', 'keys/api/bsc/quote-signer.key'], ['forwarder', 'keys/api/forwarder.key'], ['settler', 'keys/watcher/bsc/settler.key'], ['deskKey', 'keys/watcher/kdesk.key']] as const;
    for (const [, path] of all) {
      if (!existsSync(join(tmp, path)) || !lstatSync(join(tmp, path)).isFile()) throw new Error(`${path} is not in that tar; nothing was changed`);
      chmodSync(join(tmp, path), 0o400);
      readSecret(join(tmp, path));
    }
    const wallet = join(tmp, 'wallets/payer');
    if (!existsSync(wallet) || empty(wallet)) throw new Error('the payer wallet is not in that tar; nothing was changed');
    for (const [name, path] of all) place(join(tmp, path), FILES[name], path);
    if (!empty(PAYER)) console.log(`kept ${PAYER}: a wallet is here already`);
    else {
      for (const f of readdirSync(wallet)) {
        if (!lstatSync(join(wallet, f)).isFile()) continue;
        copyFileSync(join(wallet, f), join(PAYER, f));
        sh('chown', 'cr-payer:cr-payer', join(PAYER, f));
        chmodSync(join(PAYER, f), f === 'address.txt' ? 0o644 : 0o600);
      }
      console.log('took the payer wallet; it reads what happened since from the chain');
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  publish();
}

const [what, arg = '', value = ''] = process.argv.slice(2);
try {
  if (what === 'new') fresh(arg);
  else if (what === 'new-payer') newPayer();
  else if (what === 'import' && (arg === '' || (arg === '--from-height' && value))) {
    // Copies of keys must not stay there, least of all when they were refused.
    await take(INCOMING, value).finally(() => rmSync(INCOMING, { recursive: true, force: true }));
  } else if (what === 'unpack') unpack();
  else if (what === 'show') publish();
  else throw new Error('cr-tool keys new <public ip> | new-payer | import [--from-height N] | unpack | show');
} catch (e) {
  console.error((e as Error).message);
  process.exit(1);
}
process.exit();
