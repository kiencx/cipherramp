// Makes one run through the public website and records it for recorded mode (docs/DESIGN-G2.md 2.4): the website's own
// code (web/lib: session, checks, API client), with Node in the place of the browser for the decryption.
//   node scripts/record-run.ts            says what it would do and what that costs
//   node scripts/record-run.ts --yes      makes the run; writes web/public/recorded/run.json and the receipt in evidence/
//   node scripts/record-run.ts --check    makes no run: the page's own checks on the recorded file, against the public networks
//   --site <address>                      another website than the public one
//
// The CHECKER key of this one order is written into the recorded file on purpose, so that everybody can decrypt what the
// order locked and paid. The contract lets it read those two values (ConfidentialDesk.sol: `reserve`, `settle`). The key of
// the recipient and the run secret exist in this process only and end with it; a file that held one of them would not be written.
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Address, Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { decryptSoon, zamaFhe } from '../services/src/bsc/fhe.ts';
import { PUBLISHED_CHECKER } from '../protocol/constants.ts';
import { LIVE_RPC, options, REPO } from '../services/src/core/config.ts';
import { sleep, toJson, writeFileAtomic } from '../services/src/core/util.ts';

const has = (flag: string) => process.argv.includes(flag);
const { site } = options({ site: 'https://cipherramp.vercel.app' }, process.argv.slice(2).filter((a) => a !== '--yes' && a !== '--check'));
const FILE = join(REPO, 'web/public/recorded/run.json');
if (!has('--yes') && !has('--check')) {
  console.log(`This would make ONE LIVE RUN through ${site}, as a visitor does. It uses one of the three runs a day of this network address.
It ends with "Pay with it": the new address pays 0.05 to a second one.
Cost, from the desk's test wallets: about 0.0004 tBNB, the gas it gives away included, and 30,000 to 60,000 zat of test ZEC.
It would ${existsSync(FILE) ? 'REPLACE' : 'write'} web/public/recorded/run.json, with the checker key of that one order in it, public on purpose,
and write the receipt to evidence/g2-<UTC time>-hosted-web-receipt.json. Nothing was started. To do it: --yes`);
  process.exit(1);
}

// web/lib is written for a bundler: no file endings, and protocol/ under its package name. The same as in deploy/src/client.ts.
registerHooks({
  resolve(what, context, next) {
    const shared = /^@cipherramp\/protocol\/(\w+)$/.exec(what)?.[1];
    if (shared) return next(pathToFileURL(join(REPO, 'protocol', `${shared}.ts`)).href, context);
    return next(/^\.\.?\//.test(what) && !/\.\w+$/.test(what) ? `${what}.ts` : what, context);
  },
});
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const lib = (name: string): Promise<any> => import(pathToFileURL(join(REPO, 'web/lib', `${name}.ts`)).href);
const [{ makeApi }, { deskReader, publicClient }, { RunSession }, { receiptOf }, { checksOf, runCheck, SCHEMA }, { senderOf }] = await Promise.all(['api', 'chain', 'run-session', 'slip', 'recorded', 'fhe'].map(lib));

const say = (event: string, more: object = {}) => console.log(JSON.stringify({ at: new Date().toISOString(), event, ...more }, (_, v) => (typeof v === 'bigint' ? String(v) : v)));
/** What must never be in a file: every key but the checker's, and the run secret. */
const secrets = new Set<string>();
const api = makeApi((url: string, init: RequestInit = {}) => {
  const bearer = (init.headers as Record<string, string> | undefined)?.authorization;
  if (bearer) secrets.add(bearer.replace(/^Bearer (0x)?/, ''));
  return fetch(site.replace(/\/$/, '') + url, init);
});
const chain = deskReader();

async function check(): Promise<boolean> {
  const recorded = JSON.parse(readFileSync(FILE, 'utf8'));
  let good = true;
  for (const c of checksOf(recorded)) {
    const r = await runCheck(c, recorded, { chain, zcash: api, open: async (key: Hex) => zamaFhe(privateKeyToAccount(key), LIVE_RPC, false) });
    say('check', { id: r.id, state: r.state, detail: r.detail });
    good &&= r.state === 'ok';
  }
  return good;
}

async function record(): Promise<void> {
  let checkerKey: Hex | null = null;
  const session = new RunSession({
    api, chain, storage: null,
    openReader: async (key: Hex) => {
      const account = privateKeyToAccount(key);
      if (account.address === session.snapshot().checker) checkerKey = key;
      else secrets.add(key.slice(2));
      return zamaFhe(account, LIVE_RPC, false);
    },
    openSender: async (key: Hex) => {
      secrets.add(key.slice(2));
      const account = privateKeyToAccount(key);
      const fhe = zamaFhe(account, LIVE_RPC, false);
      return senderOf(publicClient(), account, (amount: bigint, token: Address) => fhe.encrypt(amount, token));
    },
  });
  const read: { lock?: number; balance?: number } = {};
  let last = '';
  session.subscribe(() => {
    const s = session.snapshot();
    if (s.lock.state === 'ok') read.lock ??= session.now();
    if (s.arrival.state === 'ok') read.balance ??= session.now();
    const now = `${s.view?.state ?? s.phase}, lock ${s.lock.state}, balance ${s.arrival.state}, payment ${s.proof.state}, paid on ${s.onward.state}${s.onward.why ? `: ${s.onward.why}` : ''}`;
    if (now !== last) say('run', { now });
    last = now;
  });
  await session.start();
  let s = session.snapshot();
  const settled = (state: string) => ['ok', 'refused', 'unavailable'].includes(state);
  for (const until = Date.now() + 45 * 60_000; Date.now() < until; await sleep(500)) {
    s = session.snapshot();
    if (['idle', 'stopped', 'gone'].includes(s.phase)) break;
    if (s.view?.state === 'SETTLED' ? settled(s.arrival.state) && settled(s.proof.state) : s.view && ['NO_INVENTORY', 'NOT_PAID', 'ABANDONED', 'EXPIRED', 'FAILED'].includes(s.view.state)) break;
  }
  // A server that is slow or behind gets ten more minutes: the session itself stops asking after 20 seconds.
  const good = (...x: { state: string }[]) => x.every(({ state }) => state === 'ok');
  for (const until = Date.now() + 10 * 60_000; s.view?.state === 'SETTLED' && !good(s.arrival, s.proof) && Date.now() < until; s = session.snapshot()) {
    if (![s.arrival, s.proof].some((x: { state: string }) => x.state === 'unavailable')) break;
    await sleep(10_000);
    if (s.arrival.state === 'unavailable') await session.checkArrival();
    if (s.proof.state === 'unavailable') await session.checkProof();
  }
  // The last step of a one-button run, "Pay with it", only for a run that can be recorded. The session never sends a second one.
  for (const until = Date.now() + 10 * 60_000; good(s.quote, s.lock, s.arrival, s.proof) && ['no', 'failed', 'unavailable'].includes(s.onward.state) && Date.now() < until; s = session.snapshot()) {
    if (s.onward.state !== 'no') await sleep(10_000);
    await session.sendOnward();
  }
  const onwardAt = session.now();
  session.close();
  if (s.view?.state !== 'SETTLED' || !good(s.quote, s.lock, s.arrival, s.proof, s.onward) || !checkerKey) {
    say('not recorded', { runId: s.view?.runId, state: s.view?.state, quote: s.quote, lock: s.lock.state, arrival: [s.arrival.state, s.arrival.why], proof: s.proof.why, onward: s.onward, refused: s.startError });
    throw new Error('this run cannot be recorded');
  }

  const orderId = s.signed.quote.orderId as Hex;
  const { paid } = await chain.order(orderId); // final already: the session has read the arrival
  const receipt = JSON.parse(toJson(receiptOf(s, false)));
  const desk = receipt.desk as Address;
  const paidValue = await decryptSoon(zamaFhe(privateKeyToAccount(checkerKey), LIVE_RPC, false), paid, desk, 300_000);
  const finished = new Date(s.events.at(-1)!.at).toISOString().slice(0, 19).replaceAll(':', '-');
  const source = `evidence/g2-${finished}Z-hosted-web-receipt.json`;
  const { txid, pool, index, height, blockHash } = receipt.payment;
  const { chainId, quote, signature, reserve, lock, opening } = receipt;
  const { tx, block, to, handle, received, left } = receipt.onward;
  const recorded = {
    schema: SCHEMA, source, site, chainId, desk, quote, signature, reserve, lock,
    payment: { txid, pool, index, height, blockHash }, opening, settle: { tx: receipt.settle.tx, block: receipt.settle.block, nullifier: receipt.settle.nullifier },
    paid: { handle: paid, value: String(paidValue) }, arrival: { balance: receipt.recipient.balance, gas: receipt.recipient.gasBalance },
    onward: { tx, block, to, handle, received, left, at: onwardAt },
    events: s.events.map(({ at, code, data }: { at: number; code: string; data?: object }) => ({ at, code, ...(data && { data }) })), read,
    publicOnPurpose: {
      note: 'The key below is the checker key of this one test order. It is published on purpose, so that everybody can decrypt what the order locked and paid. No money of ours is on its address.',
      demoCheckerKey: checkerKey,
    },
  };
  const files = [[join(REPO, source), toJson(receipt)], [FILE, toJson(recorded)]] as const;
  if (secrets.size < 3) throw new Error('the search for secrets has nothing to look for; nothing was written');
  for (const [, text] of files) for (const x of secrets) if (text.toLowerCase().includes(x.toLowerCase())) throw new Error('a secret would have been written; nothing was');
  if (files[0][1].includes((checkerKey as Hex).slice(2))) throw new Error('the receipt holds the checker key; nothing was written');
  for (const [path, text] of files) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileAtomic(path, `${text.trimEnd()}\n`);
    say('written', { path });
  }
  if (s.checker.toLowerCase() !== PUBLISHED_CHECKER.toLowerCase()) say('next', { todo: `enter ${s.checker} as PUBLISHED_CHECKER in protocol/constants.ts and in README.md, and keep the one before it in PUBLISHED_CHECKERS; until then the tests and the website's build refuse the new key` });
}

if (has('--yes')) await record();
const good = await check();
say('end', { good });
process.exit(good ? 0 : 1);
