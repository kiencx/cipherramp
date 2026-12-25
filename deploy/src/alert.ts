// cr-alert: every minute, as a user that can read nothing secret but its own bot token. DESIGN-G2 section 5.5.
// Reads what cr-doctor wrote, asks the public servers, and tells the owner by Telegram when something begins, still holds
// after six hours, or ends; once a day it says that all is well. The journal gets the same words without addresses and
// amounts; cr-check shows the open ones whole.
import { existsSync, readFileSync } from 'node:fs';
import { type Address, formatEther, type Hex, formatUnits } from 'viem';
import { deskChain, finalBlock, makePublicClient } from '../../services/src/bsc/chain.ts';
import { RELAYER_KEY_URL } from '../../services/src/core/constants.ts';
import { errorText, within, writeFileAtomic } from '../../services/src/core/util.ts';
import { Lightwalletd } from '../../services/src/zcash/lightwalletd.ts';
import type { Facts } from './doctor.ts';
import { log } from './log.ts';
import { openOrders } from './orders.ts';
import { ALERT_STATE, deskFacts, FACTS, NAMES, readJson, VAR } from './machine.ts';

/** DESIGN-G2 7.4, column "Alarm". */
const ALARM = { reserver: 10n ** 16n, settler: 10n ** 16n, desk: 3n * 10n ** 16n, inventory: 150_000_000n, payerZat: 4_000_000 };
const AGAIN_MS = 6 * 3_600_000;
const FAILING_MS = 5 * 60_000;

/** An order of ours is expired by cr-watcher a few minutes after its time. One that is still open then is nobody's. */
const STRANDED_S = 20 * 60;

/** Questions about forgotten orders in one pass. */
const ASK_AT_ONCE = 20;

const DAILY_HOUR_UTC = 1; // 08:00 in Vietnam

interface Memory {
  /** Problem -> when it was first seen, and when it was last told. */
  open: Record<string, { since: number; told: number | null; text: string }>;
  restarts: Record<string, number>;
  alarms: number;
  day: string;
  /** Open orders seen last time: they need not be searched for again. */
  orders?: Hex[];
  /** Orders this desk has forgotten, but the chain has as Settled. Settled is final. For cr-doctor. */
  settled?: string[];
  /** Changes with every start of the machine. */
  boot?: string;
}
const STATE = ALERT_STATE;
const now = Date.now();
const memory: Memory = existsSync(STATE) ? readJson(STATE) : { open: {}, restarts: {}, alarms: 0, day: '' };
const desk = deskFacts();

/** What is wrong now: a name that stays the same, the words, and how long it must hold before anybody is told. */
const wrong = new Map<string, { text: string; afterMs: number }>();
const problem = (id: string, text: string, afterMs = 0) => void wrong.set(id, { text, afterMs });
const news: string[] = [];

// -- From the machine
const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
if (memory.boot !== undefined && memory.boot !== boot) news.push('the machine was started again');
memory.boot = boot;
const facts = existsSync(FACTS) ? readJson<Facts>(FACTS) : null;
if (!facts || now - facts.at > 5 * 60_000) problem('doctor', 'cr-doctor does not run: nothing on the machine is being watched');
else if (facts.units) {
  for (const n of NAMES) {
    const u = facts.units[n];
    if (u.state !== 'active') problem(`unit ${n}`, `cr-${n} is not running (${u.state})`, 60_000);
    const before = memory.restarts[n];
    if (before !== undefined && u.restarts > before) news.push(`cr-${n} was restarted${facts.killed.includes(n) ? ' because it hung' : ''} (${u.restarts} since the last deliberate start)`);
    memory.restarts[n] = u.restarts;
  }
  const s = facts.status;
  if (s && 'error' in s) problem('api', `cr-api does not answer on its own machine: ${s.error}`, 60_000);
  else if (s?.mode === 'paused') problem('paused', `the button is paused: ${s.reason}`, FAILING_MS);
  if (facts.payer === null) problem('payer', 'cr-payer does not answer', FAILING_MS);
  else if (facts.payer.scan.complete && facts.payer.spendable < ALARM.payerZat && !facts.payer.splitting && facts.payer.open === 0) problem('payer zec', `the payer wallet has ${facts.payer.spendable} zat that can be spent; refill below ${ALARM.payerZat}`, 10 * 60_000);
  if (facts.watcher && now - facts.watcher.atMs > FAILING_MS) problem('watcher silent', 'cr-watcher has not reported for 5 minutes');
  const holds = Object.values(facts.watcher?.holds ?? {});
  if (holds.length) problem('holds', `${holds.length} paid order(s) cannot be released: ${[...new Set(holds)].join(', ')}`);
  if (facts.inventory !== null && BigInt(facts.inventory) < ALARM.inventory) problem('inventory', `about ${formatUnits(BigInt(facts.inventory), 6)} cUSDCMock left; deposit below ${formatUnits(ALARM.inventory, 6)}`);
}
if (facts) {
  for (const a of facts.alarms.slice(memory.alarms)) news.push(`ALARM: ${a.text}`);
  memory.alarms = facts.alarms.length;
  if (facts.disk > 0.8) problem('disk', `the disk is ${Math.round(facts.disk * 100)}% full`);
  if (facts.backup.error) problem('backup', `the hourly copy failed: ${facts.backup.error}`);
  else if (facts.units && facts.backup.at !== null && now - facts.backup.at > 3 * 3_600_000) problem('backup', 'no copy of the databases for three hours');
}

// -- From outside
const balances: string[] = [];
const client = makePublicClient(desk.rpcUrl);
const outside: [name: string, ask: () => Promise<void>][] = [
  ['BNB Chain testnet', async () => {
    const i = await deskChain(client, desk.desk).info();
    for (const [name, address, least] of [['reserver', i.reserver, ALARM.reserver], ['settler', i.settler, ALARM.settler], ['desk', desk.desk, ALARM.desk]] as [string, Address, bigint][]) {
      const wei = await client.getBalance({ address });
      balances.push(`${name} ${formatEther(wei)}`);
      if (wei < least) problem(`gas ${name}`, `${name} ${address} has ${formatEther(wei)} tBNB; send some, it is below ${formatEther(least)}`);
    }
    if (i.paused) problem('desk paused', 'the desk contract is paused by its owner');
    // Not only the count: a desk that has forgotten an order, or a thief of the reserver key, leaves it open for good.
    const seen = i.openOrders === 0 ? null : await openOrders(client, desk.desk, desk.deployBlock, [...Object.keys(facts?.orders ?? {}) as Hex[], ...(memory.orders ?? [])]);
    memory.orders = seen?.orders.map((o) => o.orderId) ?? [];
    const late = seen?.orders.filter((o) => seen.now - o.expiry > STRANDED_S).length ?? 0;
    if (late) problem('stranded', `${late} order(s) are past their time and nobody expires them: sudo cr-tool orders, then docs/DEPLOY.md, section 5`);
    // After a restore: a payment for an order that the database does not know. Has its payer the dollars?
    const settled = new Set(memory.settled ?? []);
    const ask = [...new Set((facts?.exceptions ?? []).flatMap((e) => (e.class === 'UNMATCHED' && e.order ? [e.order.toLowerCase()] : [])))].filter((id) => !settled.has(id));
    // Anybody can write a memo. So many a pass, and others in the next minute.
    const first = ask.length > ASK_AT_ONCE ? (Math.floor(now / 60_000) * ASK_AT_ONCE) % ask.length : 0;
    memory.settled = [...settled];
    if (ask.length) {
      // Of a final block, read once: the answer is kept for good, and at once, as this pass may run out of time.
      const [chain, block] = [deskChain(client, desk.desk), await finalBlock(client)];
      for (const id of [...ask.slice(first), ...ask.slice(0, first)].slice(0, ASK_AT_ONCE)) {
        if ((await chain.order(id as Hex, block)).status === 'Settled') memory.settled.push(id);
      }
    }
  }],
  ['the Zcash testnet server', async () => {
    const server = new Lightwalletd(desk.lightwalletd);
    await server.latest().finally(() => server.close());
  }],
];
if (desk.chain === 'live') {
  outside.push(["Zama's relayer", async () => {
    const { status } = await fetch(RELAYER_KEY_URL, { signal: AbortSignal.timeout(20_000) });
    if (status !== 200) throw new Error(`HTTP ${status}`);
  }]);
}
await Promise.all(outside.map(([name, ask]) => within(60_000, name, ask()).catch((e) => problem(`outside ${name}`, `${name} is not answering: ${errorText(e)}`, FAILING_MS))));

// After the chain was asked. The next pass of cr-doctor leaves out what it answered; this one does here.
const odd = (facts?.exceptions ?? []).filter((e, _, all) => !(e.class === 'UNMATCHED' && e.order && memory.settled?.includes(e.order.toLowerCase()) && all.filter((x) => x.order === e.order).length === 1));
if (odd.length) problem('exceptions', `${odd.length} payment(s) need a person: ${[...new Set(odd.map((e) => e.class))].join(', ')} (cr-check shows them)`);

// -- What to say
const mmss = (ms: number) => (ms < 3_600_000 ? `${Math.round(ms / 60_000)} min` : `${(ms / 3_600_000).toFixed(1)} h`);
for (const [id, p] of wrong) {
  const o = (memory.open[id] ??= { since: now, told: null, text: p.text });
  o.text = p.text;
  if (now - o.since < p.afterMs || (o.told !== null && now - o.told < AGAIN_MS)) continue;
  news.push(`${o.told === null ? 'PROBLEM' : `STILL (${mmss(now - o.since)})`}: ${p.text}`);
  o.told = now;
}
// A balance that could not be read has not recovered.
const unknown = wrong.has('outside BNB Chain testnet');
for (const [id, o] of Object.entries(memory.open)) {
  if (wrong.has(id) || (unknown && (id.startsWith('gas ') || id === 'desk paused' || id === 'stranded'))) continue;
  if (o.told !== null) news.push(`OVER after ${mmss(now - o.since)}: ${o.text}`);
  delete memory.open[id];
}
const today = new Date(now).toISOString().slice(0, 10);
if (memory.day !== today && new Date(now).getUTCHours() >= DAILY_HOUR_UTC && facts?.units) {
  const s = facts.status && 'mode' in facts.status ? facts.status : null;
  news.push(`Daily: ${s ? `${s.mode}, ${s.finished} runs finished, median ${s.medianSeconds ?? '-'} s` : 'cr-api silent'}; tBNB ${balances.join(', ') || 'unknown'}; payer ${facts.payer?.spendable ?? '?'} zat in ${facts.payer?.notes ?? '?'} notes; inventory about ${facts.inventory === null ? '?' : formatUnits(BigInt(facts.inventory), 6)}; disk ${Math.round(facts.disk * 100)}%; ${Object.keys(memory.open).length} open problem(s)`);
  memory.day = today;
}

// -- Say it
/** keys/alert/telegram.json: {"token", "chat"}; `api` only for tests. */
const file = `${VAR}/keys/alert/telegram.json`;
let sent = true;
if (news.length) {
  for (const text of news) log('alert', { text });
  if (existsSync(file)) {
    const t = readJson<{ token: string; chat: string | number; api?: string }>(file);
    try {
      const r = await fetch(`${t.api ?? 'https://api.telegram.org'}/bot${t.token}/sendMessage`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(15_000),
        body: JSON.stringify({ chat_id: t.chat, text: `CipherRamp\n${news.join('\n')}`.slice(0, 4000) }),
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
    } catch (e) {
      sent = false;
      // Never the address: the token is in it.
      log('telegram-failed', { error: errorText(e).replaceAll(t.token, '…') });
    }
  }
}
// For the soak report: that this ran at all.
log('pass', { ok: sent });
// What could not be sent counts as not told and is tried again in a minute.
if (sent) writeFileAtomic(STATE, JSON.stringify(memory), 0o600);
else if (existsSync(STATE)) {
  const old = JSON.parse(readFileSync(STATE, 'utf8')) as Memory;
  for (const [id, o] of Object.entries(memory.open)) old.open[id] ??= { ...o, told: null };
  old.settled = memory.settled;
  writeFileAtomic(STATE, JSON.stringify(old), 0o600);
}
process.exit();
