// Makes one order through the public website that everybody can open at both ends afterwards: the ZEC that was paid and
// the dollars that came out. A Zcash wallet is made for this one payment and for nothing else, and the website's own code
// (web/lib) makes the order, as in scripts/record-run.ts.
//   node scripts/open-order.ts                          says what it would do and what that costs
//   node scripts/open-order.ts --yes --state <folder>   makes the order, or goes on with the one in that folder
//   --site <address>   another website than the public one        --zat <n>   the amount of the order
//
// Two keys are written into the receipt ON PURPOSE: the viewing key of that one wallet and the checker key of that one
// order. The first cannot spend anything; the second is the key of an address that holds nothing of ours. The spending key stays in the state folder, which must be outside the repository;
// the key of the address that gets the dollars exists in this process only.
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { zamaFhe } from '../services/src/bsc/fhe.ts';
import { LIGHTWALLETD, LIVE_RPC, options, REPO } from '../services/src/core/config.ts';
import { sleep, toJson, waitFor, writeFileAtomic } from '../services/src/core/util.ts';
import { Zwallet } from '../services/src/zcash/zwallet.ts';
import { insideRepo } from './spend/state.ts';

const LOCAL = join(REPO, '../cipherramp-local');
const yes = process.argv.includes('--yes');
const o = options({ site: 'https://cipherramp.vercel.app', state: '', zat: '40000', bin: join(LOCAL, 'target/release/zwallet'), payer: join(LOCAL, 'wallets/payer') }, process.argv.slice(2).filter((a) => a !== '--yes'));
const zat = BigInt(o.zat);
/** Set aside for the fee of the one payment. What it does not take stays in the wallet as change. */
const FEE = 10_000n;
if (!yes) {
  console.log(`This would make ONE LIVE ORDER of ${zat} zat through ${o.site}, paid from a Zcash wallet made for it: one of the three own-wallet orders a day of this network address.
Cost: ${zat + FEE} zat of test ZEC and a fee from ${o.payer}, and the desk's gas. It would write evidence/g2-<UTC time>-hosted-web-own-wallet-open-receipt.json,
with the viewing key of that wallet and the checker key of that order in it, both public on purpose. Nothing was started.
To do it: --yes --state <folder outside the repository>`);
  process.exit(1);
}
if (!o.state || insideRepo(o.state)) throw new Error('--state must be a folder outside the repository');
mkdirSync(o.state, { recursive: true, mode: 0o700 });
chmodSync(o.state, 0o700);
const file = (name: string) => join(o.state, name);
const wallet = file('wallet');
const say = (event: string, more: object = {}) => console.log(JSON.stringify({ at: new Date().toISOString(), event, ...more }, (_, v) => (typeof v === 'bigint' ? String(v) : v)));

registerHooks({
  resolve(what, context, next) {
    const shared = /^@cipherramp\/protocol\/(\w+)$/.exec(what)?.[1];
    if (shared) return next(pathToFileURL(join(REPO, 'protocol', `${shared}.ts`)).href, context);
    return next(/^\.\.?\//.test(what) && !/\.\w+$/.test(what) ? `${what}.ts` : what, context);
  },
});
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const lib = (name: string): Promise<any> => import(pathToFileURL(join(REPO, 'web/lib', `${name}.ts`)).href);
const [{ makeApi }, { deskReader }, { RunSession }, { payWindow, receiptOf }] = await Promise.all(['api', 'chain', 'run-session', 'slip'].map(lib));

// 1. The wallet, and its viewing key.
const zwallet = (...args: string[]) => {
  const r = spawnSync(o.bin, args, { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`zwallet ${args[0]} failed`);
};
if (!existsSync(wallet)) zwallet('create', '--dir', wallet, '--server', LIGHTWALLETD);
if (!existsSync(file('ufvk.json'))) zwallet('export-ufvk', '--dir', wallet, '--out', file('ufvk.json'));
const { ufvk, birthday } = JSON.parse(readFileSync(file('ufvk.json'), 'utf8')) as { ufvk: string; birthday: number };

const open = async (dir: string) => {
  const w = await Zwallet.open({ bin: o.bin, dir, server: LIGHTWALLETD });
  await waitFor('the wallet to read the chain', 10 * 60_000, 1000, async () => w.scan.complete);
  return w;
};
const own = await open(wallet);
say('wallet', { address: own.info.address, birthday });

// 2. Exactly one payment into it, from the operator's test wallet.
if (!existsSync(file('funded.json'))) {
  const payer = await open(o.payer);
  writeFileAtomic(file('funded.json'), '{}\n'); // before it is sent: after a break a person looks, and nothing is sent twice
  const txid = await payer.split(own.info.address, zat + FEE, 1);
  writeFileAtomic(file('funded.json'), `${JSON.stringify({ txid })}\n`);
  say('funded', { txid });
  await payer.quit();
}
await waitFor('the money to arrive', 20 * 60_000, 3000, async () => existsSync(file('paid.json')) || BigInt(await own.spendable()) >= zat + 2_000n);
say('ready', { spendable: await own.spendable() });

// 3. The order, by the website's own code. What a browser keeps in its storage is kept in the state folder.
const storage = {
  getItem: () => (existsSync(file('session.json')) ? readFileSync(file('session.json'), 'utf8') : null),
  setItem: (_: string, v: string) => writeFileAtomic(file('session.json'), v, 0o600),
  removeItem: () => {},
};
const session = new RunSession({
  api: makeApi((url: string, init?: RequestInit) => fetch(o.site.replace(/\/$/, '') + url, init)), chain: deskReader(), storage,
  openReader: async (key: Hex) => zamaFhe(privateKeyToAccount(key), LIVE_RPC, false), openSender: async () => { throw new Error('not in an own order'); },
});
let last = '';
session.subscribe(() => {
  const s = session.snapshot();
  const now = `${s.view?.state ?? s.phase}, lock ${s.lock.state}, receipt ${s.arrival.state}, payment ${s.proof.state}`;
  if (now !== last) say('order', { now });
  last = now;
});
if (!(await session.resume())) await session.start({ recipient: privateKeyToAccount(generatePrivateKey()).address, zatoshi: zat });

let sent = false;
const settled = (state: string) => ['ok', 'refused', 'unavailable'].includes(state);
for (const until = Date.now() + 40 * 60_000; Date.now() < until; await sleep(500)) {
  const s = session.snapshot();
  if (['idle', 'stopped', 'gone'].includes(s.phase)) break;
  // The website's own rule for whether an order may still be paid: a payment that comes too late is lost.
  if (!sent && payWindow(s)?.state === 'open') {
    const { payTo, memo, zatoshi } = s.signed.quote;
    // Written down before it is sent, so that after a break there is never a second one. The wallet refuses to send one
    // again that the network has; then there is only the desk to wait for.
    if (!existsSync(file('paid.json'))) writeFileAtomic(file('paid.json'), `${JSON.stringify(await own.build(payTo, zatoshi, memo))}\n`);
    const { txid } = JSON.parse(readFileSync(file('paid.json'), 'utf8')) as { txid: string };
    const why = await own.broadcast(txid).then(() => null, (e: Error) => e.message);
    if (why !== null && !why.startsWith('already ')) throw new Error(why);
    sent = true;
    say('paid', { txid, ...(why && { why }) });
  }
  if (s.view?.state === 'SETTLED' ? settled(s.arrival.state) && settled(s.proof.state) : s.view && ['NO_INVENTORY', 'NOT_PAID', 'ABANDONED', 'EXPIRED', 'FAILED'].includes(s.view.state)) break;
}
for (let i = 0; i < 20 && session.snapshot().view?.state === 'SETTLED'; i++) {
  const s = session.snapshot();
  if (s.arrival.state === 'ok' && s.proof.state === 'ok') break;
  await sleep(10_000);
  if (s.arrival.state === 'unavailable') await session.checkArrival();
  if (s.proof.state === 'unavailable') await session.checkProof();
}
const s = session.snapshot();
session.close();
await own.quit();
if (s.view?.state !== 'SETTLED' || [s.quote, s.lock, s.arrival, s.proof].some((x: { state: string }) => x.state !== 'ok')) {
  say('not finished', { state: s.view?.state, phase: s.phase, quote: s.quote, lock: s.lock, arrival: s.arrival, proof: s.proof, refused: s.startError });
  throw new Error('the order did not end as it must; call this again with the same folder');
}

// 4. The receipt of the website, with the two keys.
const { checkerKey, runSecret } = JSON.parse(readFileSync(file('session.json'), 'utf8')) as { checkerKey: Hex; runSecret: Hex };
const receipt = {
  ...JSON.parse(toJson(receiptOf(s, false))),
  publicOnPurpose: {
    note: 'Both keys below are published on purpose, for this one test order. The viewing key belongs to a Zcash wallet that was made for this payment and used for nothing else: it shows what that wallet received and sent, and cannot spend. The checker key can decrypt what this order locked and paid, and nothing else.',
    zcashViewingKey: ufvk, zcashBirthday: birthday, checkerKey,
  },
};
const text = `${toJson(receipt).trimEnd()}\n`;
if (text.toLowerCase().includes(runSecret.slice(2).toLowerCase())) throw new Error('the run secret would have been written; nothing was');
const finished = new Date(s.events.at(-1)!.at).toISOString().slice(0, 19).replaceAll(':', '-');
const path = join(REPO, `evidence/g2-${finished}Z-hosted-web-own-wallet-open-receipt.json`);
writeFileAtomic(path, text);
say('written', { path, checker: s.checker, seconds: Math.round((s.events.at(-1)!.at - s.events[0]!.at) / 1000), next: 'add the checker to PUBLISHED_CHECKERS in protocol/constants.ts' });
process.exit(0);
