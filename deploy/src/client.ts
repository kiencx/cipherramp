// A visitor without a browser: the one-button run with the website's own code (web/lib: session, checks, forwarder), and
// Node in the place of the browser for the decryption. Each run costs what a visitor's run costs.
//   sudo cr-tool client --visitor 10.0.0.1 [--runs 36 --every 2400]     on the machine, through 127.0.0.1:8443
//   node deploy/src/client.ts --site https://<website>                  from anywhere, through the public site
// On the live desk it spends test BNB and test ZEC, so it only says what it would do until --yes is added.
// Other options: --facts, --cert, --key, --backend (another place for the direct way), --out <folder for the receipts>.
// --visitor auto: a random address each time, for the timer of the soak. A run that a reboot cut off
// stays open for its visitor, so the next one has to be somebody else, also within the same minute.
// A visitor has three runs a day, so with --visitor the last number of the address counts up with each run.
// Prints one JSON line per run, and `{"event":"end"}`. Exit code 0 when every run was released and every check held.
import { randomInt } from 'node:crypto';
import { chownSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { zamaFhe } from '../../services/src/bsc/fhe.ts';
import { options, REPO } from '../../services/src/core/config.ts';
import { sleep, toJson } from '../../services/src/core/util.ts';
import { Lightwalletd } from '../../services/src/zcash/lightwalletd.ts';
import { liveFacts } from './facts.ts';
import { log } from './log.ts';
import { ETC, VAR } from './machine.ts';

const yes = process.argv.includes('--yes');
const o = options({
  site: '', visitor: '10.0.0.1', runs: '1', every: '0', at: '', out: '', backend: 'https://127.0.0.1:8443', facts: `${ETC}/desk.json`, cert: `${ETC}/api-cert.pem`, key: `${VAR}/keys/api/forwarder.key`,
}, process.argv.slice(2).filter((a) => a !== '--yes'));
const facts = (existsSync(o.facts) ? JSON.parse(readFileSync(o.facts, 'utf8')) : liveFacts()) as ReturnType<typeof liveFacts>;
if (facts.chain === 'live' && !yes) {
  console.error(`${o.runs} run(s) on the LIVE desk ${facts.desk}: each spends about 0.0004 tBNB of the desk's keys, the gas it gives away, and 30,000 to 60,000 zat. Nothing was started. With the owner's yes: --yes`);
  process.exit(1);
}
if (facts.chain === 'sim') process.env.CR_SIM = JSON.stringify({ rpcUrl: facts.rpcUrl, desk: facts.desk, lightwalletd: facts.lightwalletd });

// web/lib is written for a bundler: no file endings, and protocol/ under its package name.
registerHooks({
  resolve(what, context, next) {
    const shared = /^@cipherramp\/protocol\/(\w+)$/.exec(what)?.[1];
    if (shared) return next(pathToFileURL(join(REPO, 'protocol', `${shared}.ts`)).href, context);
    return next(/^\.\.?\//.test(what) && !/\.\w+$/.test(what) ? `${what}.ts` : what, context);
  },
});
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const lib = (name: string): Promise<any> => import(pathToFileURL(join(REPO, 'web/lib', `${name}.ts`)).href);
const [{ makeApi }, { deskReader }, { RunSession }, { receiptOf }, { makeForwarder, backendFrom }] = await Promise.all(['api', 'chain', 'run-session', 'slip', 'server/forwarder'].map(lib));

// Straight to cr-api: the forwarder runs here. The key is read before the rights are given up.
let forward: ((r: Request) => Promise<Response>) | null = null;
if (!o.site) {
  forward = makeForwarder(backendFrom({ BACKEND_URL: o.backend, BACKEND_CERT_PEM: readFileSync(o.cert, 'utf8'), BACKEND_HMAC_KEY: readFileSync(o.key, 'utf8').trim() }), { onVercel: true });
}
if (o.out) mkdirSync(o.out, { recursive: true, mode: 0o755 });
if (process.getuid?.() === 0) {
  const { uid, gid } = statSync(`${VAR}/keys/alert`); // cr-alert's own folder
  if (o.out) chownSync(o.out, uid, gid);
  process.setgroups!([]);
  process.setgid!('cr-alert');
  process.setuid!('cr-alert');
}
const zcash = new Lightwalletd(facts.lightwalletd);

function visitor(ip: string) {
  return async (url: string, init: RequestInit = {}): Promise<Response> => {
    if (o.site) return fetch(o.site.replace(/\/$/, '') + url, init);
    if (url === '/api/zcash/tip') return Response.json({ tip: (await zcash.latest()).height });
    return forward!(new Request(`http://site${url}`, { ...init, headers: { ...(init.headers as Record<string, string>), 'x-forwarded-for': ip } }));
  };
}
const openReader = async (key: Hex) => zamaFhe(privateKeyToAccount(key), facts.rpcUrl, facts.chain === 'sim');
const openSender = async () => {
  throw new Error('not used');
};

async function run(n: number, ip: string): Promise<boolean> {
  const session = new RunSession({ api: makeApi(visitor(ip)), chain: deskReader(), openReader, openSender, storage: null });
  const started = Date.now();
  const marks: Record<string, number> = {};
  session.subscribe(() => {
    const s = session.snapshot();
    const mark = (name: string, when: boolean) => when && marks[name] === undefined && (marks[name] = Math.round((Date.now() - started) / 100) / 10) !== undefined && log('mark', { n, name, s: marks[name] });
    mark('admitted', Boolean(s.view && s.view.state !== 'QUEUED'));
    mark('reserved', s.view?.reserve?.final === true);
    mark('lock', s.lock.state === 'ok');
    mark('pay', s.pay === 'asked');
    mark('paid', Boolean(s.view?.payment));
    mark('mined', Boolean(s.view?.payment?.height));
    mark('settled', s.view?.state === 'SETTLED');
  });
  await session.start();
  // 45 minutes: a run that hits the hourly limit waits for the next hour. After that it is reported as it stands.
  let s = session.snapshot();
  for (const until = Date.now() + 45 * 60_000; Date.now() < until; await sleep(500)) {
    s = session.snapshot();
    if (s.phase === 'idle' || s.phase === 'stopped' || s.phase === 'gone') break;
    if (s.view?.state === 'SETTLED' ? ['ok', 'refused', 'unavailable'].includes(s.arrival.state) : s.view && ['NO_INVENTORY', 'NOT_PAID', 'ABANDONED', 'EXPIRED', 'FAILED'].includes(s.view.state)) break;
  }
  session.close();
  const ok = s.view?.state === 'SETTLED' && s.quote.state === 'ok' && s.lock.state === 'ok' && s.arrival.state === 'ok';
  log('run', {
    n, ok, runId: s.view?.runId, state: s.view?.state ?? null, phase: s.phase, seconds: marks.settled ?? null, quote: s.quote.state, lock: s.lock.state, arrival: s.arrival.state,
    problem: s.view?.problem?.code, refused: s.startError?.kind, retryAt: s.startError?.retryAt, why: [...s.quote.failed, ...s.lock.failed].map((f: { why: string }) => f.why).concat(s.arrival.why ?? []),
  });
  const receipt = ok && o.out ? receiptOf(s, false) : null;
  if (receipt) writeFileSync(join(o.out, `${s.view.runId}.json`), toJson({ ...receipt, ...(facts.chain === 'sim' && { simulated: true }) }));
  return ok;
}

/** The timer of the soak also starts a client while the machine is still coming up after a reboot. How long it waited is written down. */
async function deskIsUp(ip: string): Promise<void> {
  const from = Date.now();
  for (; Date.now() - from < 3 * 60_000; await sleep(5000)) {
    const status = await visitor(ip)('/api/status').then((r) => (r.ok ? r.json() : null)).catch(() => null) as { mode?: string } | null;
    if (status?.mode === 'live' || status?.mode === 'full') break;
  }
  const s = Math.round((Date.now() - from) / 1000);
  if (s >= 5) log('waited-for-desk', { s });
}

const first = o.visitor === 'auto' ? `10.${randomInt(200, 216)}.${randomInt(256)}.${randomInt(256)}` : o.visitor;
const parts = first.split('.').map(Number);
let good = 0;
const total = Number(o.runs);
const next = (n: number) => [...parts.slice(0, 2), (parts[2]! + Math.floor((parts[3]! + n) / 250)) % 250, ((parts[3]! + n) % 250) + 1].join('.');
if (o.visitor === 'auto') await deskIsUp(first);
const work: Promise<boolean>[] = [];
for (let n = 0; n < total; n++) {
  const one = run(n, n === 0 && total === 1 ? first : next(n));
  work.push(one);
  // --at once: all start together, as in the last hour of the soak. Otherwise one after the other, at a fixed pace.
  if (o.at !== 'once' && n < total - 1) await Promise.all([Number(o.every) > 0 ? null : one, sleep(Number(o.every) * 1000)]);
}
for (const w of work) if (await w) good++;
log('end', { runs: total, good });
process.exit(good === total ? 0 : 1);
