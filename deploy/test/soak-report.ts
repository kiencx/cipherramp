// In the container, as root: can every row of the soak report fail, and does a clean 24 hours pass?
//   /opt/cipherramp/current/bin/node /opt/cipherramp/current/deploy/test/soak-report.ts <a genuine receipt of this desk>
// Plants a day into the journal and an empty database, runs `soak.ts report` on it, then spoils one thing at a time.
// It EMPTIES THE JOURNAL and puts the desk's database aside meanwhile, so it refuses to run on the live chain.
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { english, generateMnemonic } from 'viem/accounts';
import { RunStore } from '../../services/src/api/store.ts';
import { DeskDb } from '../../services/src/desk/db.ts';
import { DATABASES, deskFacts, NAMES, readJson, sh, VAR } from '../src/machine.ts';

if (deskFacts().chain !== 'sim') throw new Error('only in the simulation');
const receipt = process.argv[2];
if (!receipt || !existsSync(receipt)) throw new Error('give a receipt');
const SOAK = `${VAR}/soak`;
const TELEGRAM = `${VAR}/keys/alert/telegram.json`;
/** Of this test, or of the stand-in for Telegram, if there is one. */
const TOKEN = existsSync(TELEGRAM) ? readJson<{ token: string }>(TELEGRAM).token : '0:THROWAWAYTOKEN';
const MIN = 60_000;
const HOUR = 60 * MIN;

interface Line {
  unit: string;
  body: Record<string, unknown> & { t: number; event: string };
}
interface Day {
  since: number;
  until: number;
  lines: Line[];
  /** Starts of the client that systemd saw. */
  starts: number;
  planned: { t: number; what: string }[];
  receipts: number;
  spoilReceipt: boolean;
  raw: { unit: string; text: string }[];
  sql: string[];
}
const memo = (order: string) => `cr1:${order.repeat(64)}`;
const payment = (txid: string, order: string, at: number, cls = 'EXACT') =>
  `INSERT INTO payments(txid,pool,idx,zat,memo,status,class,first_seen_ms) VALUES('${txid.repeat(64)}','orchard',0,'50000','${memo(order)}','mined','${cls}',${at})`;
const settle = (order: string, nonce: number, at: number) =>
  `INSERT INTO outbox(role,order_id,action,nonce,raw_tx,tx_hash,state,created_ms) VALUES('settler','0x${order.repeat(64)}','settle',${nonce},'0x','0x${nonce}','done',${at})`;

function clean(h = 24): Day {
  const until = Date.now();
  const since = until - h * HOUR;
  const part = h / 24;
  const lines: Line[] = [];
  const say = (unit: string, t: number, event: string, data: Record<string, unknown> = {}) => void lines.push({ unit, body: { t, event, ...data } });
  const planned = [
    { t: since + 5 * part * HOUR, what: 'kill cr-watcher' }, { t: since + 8 * part * HOUR, what: 'kill cr-api' },
    { t: since + 11 * part * HOUR, what: 'block the Zcash server for 7 minutes' }, { t: since + 14 * part * HOUR, what: 'reboot' },
  ];
  const runs = Math.floor(h * 60 / 40);
  for (let i = 0; i < h * 60; i++) {
    const t = since + i * MIN + 1000;
    if (t > planned[3]!.t && t < planned[3]!.t + 2 * MIN) continue; // the machine is starting
    say('cr-doctor', t, 'facts', { mode: 'live', usedMb: 100 + i / 60, mb: { watcher: 120, payer: 110, api: 115 }, restarts: { watcher: Number(t > planned[0]!.t && t < planned[3]!.t), payer: 0, api: Number(t > planned[1]!.t && t < planned[3]!.t) }, active: { watcher: 1, payer: 1, api: 1 } });
    say('cr-alert', t + 20_000, 'pass', { ok: true });
  }
  for (let i = 0; i < runs; i++) say('cr-soak', since + i * 40 * MIN + 2 * MIN, 'run', { ok: true, runId: 'ab'.repeat(16), state: 'SETTLED', seconds: 100, why: [] });
  say('cr-watcher', planned[0]!.t + 6000, 'ready');
  say('cr-api', planned[1]!.t + 6000, 'ready');
  for (const n of NAMES) say(`cr-${n}`, planned[3]!.t + MIN, 'ready');
  say('cr-alert', planned[0]!.t + MIN, 'alert', { text: 'cr-watcher was restarted by systemd' });
  say('cr-alert', planned[1]!.t + MIN, 'alert', { text: 'cr-api was restarted by systemd' });
  say('cr-alert', planned[2]!.t + 6 * MIN, 'alert', { text: 'PROBLEM: the Zcash testnet server is not answering: no answer' });
  say('cr-alert', planned[2]!.t + 6 * MIN, 'alert', { text: 'PROBLEM: the button is paused: the public Zcash testnet server is not answering' });
  say('cr-alert', planned[2]!.t + 8 * MIN, 'alert', { text: 'OVER after 7 min: the button is paused: the desk cannot see new Zcash blocks right now' });
  say('cr-alert', planned[2]!.t + 8 * MIN, 'alert', { text: 'OVER after 7 min: the Zcash testnet server is not answering: no answer' });
  say('cr-alert', planned[3]!.t + 2 * MIN, 'alert', { text: 'the machine was started again' });
  return {
    since, until, lines, starts: runs, planned, receipts: runs, spoilReceipt: false, raw: [],
    // One order of the day, and trouble from the day before, which is not the soak's.
    sql: [payment('a', '1', since + HOUR), settle('1', 1, since + HOUR), payment('b', '2', since - HOUR, 'UNMATCHED'), `INSERT INTO alarms(at_ms,text) VALUES(${since - HOUR},'old')`],
  };
}
const drop = (d: Day, match: (l: Line) => boolean, n = Infinity) => (d.lines = d.lines.filter((l) => !(match(l) && n-- > 0)));
const tell = (d: Day, h: number, text: string) => void d.lines.push({ unit: 'cr-alert', body: { t: at(d, h), event: 'alert', text } });
const facts = (d: Day, h: number, change: (l: Line['body']) => object) => {
  for (const l of d.lines) if (l.body.event === 'facts' && l.body.t > at(d, h)) Object.assign(l.body, change(l.body));
};
const at = (d: Day, h: number) => d.since + h * HOUR;
const key = () => readFileSync(`${VAR}/keys/watcher/bsc/settler.key`, 'utf8').trim().replace(/^0x/, '');

/** What is spoiled, and the rows that have to notice, no other; '' when nothing may fail. `hours`: a shorter soak. */
const CASES: [name: string, row: string | string[], spoil: (d: Day) => void, hours?: number][] = [
  ['two runs that failed are within the 34 of 36', '', (d) => {
    for (const l of d.lines.filter((x) => x.body.event === 'run').slice(3, 5)) Object.assign(l.body, { ok: false, state: 'EXPIRED' });
    d.receipts = 34;
  }],
  ['three runs failed', 'runs released', (d) => {
    for (const l of d.lines.filter((x) => x.body.event === 'run').slice(3, 6)) Object.assign(l.body, { ok: false, state: 'EXPIRED' });
    d.receipts = 33;
  }],
  ['three clients were killed and wrote nothing', 'runs released', (d) => {
    drop(d, (l) => l.body.event === 'run', 3);
    d.receipts = 33;
  }],
  ['the timer started only 30', 'runs released', (d) => {
    drop(d, (l) => l.body.event === 'run', 6);
    d.starts = 30;
    d.receipts = 30;
  }],
  ['an order paid twice', 'paid twice', (d) => void d.sql.push(payment('c', '1', at(d, 2)))],
  ['an order released twice', 'released twice', (d) => void d.sql.push(settle('1', 2, at(d, 2)))],
  ['an unmatched payment', 'need a person', (d) => void d.sql.push(payment('d', '3', at(d, 2), 'UNMATCHED'))],
  ['an alarm', 'alarms', (d) => void d.sql.push(`INSERT INTO alarms(at_ms,text) VALUES(${at(d, 2)},'planted')`)],
  ['a release held up', 'hourly limit', (d) => void d.lines.push({ unit: 'cr-watcher', body: { t: at(d, 2), event: 'rate-limited' } })],
  ['a receipt that is not genuine', '`verify` passes', (d) => void (d.spoilReceipt = true)],
  ['a receipt is missing', '`verify` passes', (d) => void (d.receipts = 35)],
  ...NAMES.map((n) => [`cr-${n} grows`, `memory of cr-${n}`, (d: Day) => {
    for (const l of d.lines) if (l.body.event === 'facts' && l.body.t > at(d, 20)) l.body.mb = { ...(l.body.mb as object), [n]: 160 };
  }] as (typeof CASES)[number]),
  ['the disk fills', 'growth', (d) => {
    for (const l of d.lines) if (l.body.event === 'facts') l.body.usedMb = 100 + (l.body.t - d.since) / HOUR * 6;
  }],
  ['a service that restarted by itself', 'started as often', (d) => void d.lines.push({ unit: 'cr-payer', body: { t: at(d, 3), event: 'ready' } })],
  ['a service that did not come back', 'started as often', (d) => drop(d, (l) => l.unit === 'cr-api' && l.body.event === 'ready', 1)],
  ['cr-doctor was silent for ten minutes', 'silence', (d) => drop(d, (l) => l.body.event === 'facts' && l.body.t > at(d, 3) && l.body.t < at(d, 3) + 10 * MIN)],
  ['a fault was never made', 'four faults', (d) => {
    d.planned = d.planned.filter((p) => p.what !== 'kill cr-api');
    drop(d, (l) => l.unit === 'cr-api' && l.body.event === 'ready', 1);
    facts(d, 0, (l) => ({ restarts: { ...(l.restarts as object), api: 0 } }));
  }],
  ['cr-alert said nothing of the Zcash server', 'cr-alert said', (d) => drop(d, (l) => /(PROBLEM|OVER after 7 min): the Zcash/.test(String(l.body.text)))],
  ['cr-alert spoke an hour late', 'cr-alert said', (d) => {
    for (const l of d.lines) if (String(l.body.text).includes('cr-api')) l.body.t += HOUR;
  }],
  ['Telegram refused a message', 'Telegram', (d) => void d.lines.push({ unit: 'cr-alert', body: { t: at(d, 3), event: 'telegram-failed' } })],
  ['a key in the journal, by any program', 'no key', (d) => void d.raw.push({ unit: 'cr-soak', text: `oops ${key()}` })],
  ['a viewing key in the journal', 'no key', (d) => void d.raw.push({ unit: 'cr-watcher', text: `uviewtest1${'q'.repeat(60)}` })],
  ["a visitor's address in a service's journal", 'address of a visitor', (d) => void d.raw.push({ unit: 'cr-api', text: 'from 203.0.113.50' })],
  ["a visitor's IPv6 address in a service's journal", 'address of a visitor', (d) => void d.raw.push({ unit: 'cr-api', text: 'from 2001:db8:85a3::8a2e:370:7334' })],
  ['the bot token in the journal', 'no key', (d) => void d.raw.push({ unit: 'cr-alert', text: `https://api.telegram.org/bot${TOKEN}/sendMessage failed` })],
  ['a seed phrase in the journal, without any word about it', 'no key', (d) => void d.raw.push({ unit: 'cr-payer', text: generateMnemonic(english, 256) })],
  ['a seed phrase, one word a line', 'no key', (d) => void d.raw.push(...generateMnemonic(english, 256).split(' ').map((text) => ({ unit: 'cr-payer', text })))],
  ['cr-payer crashes again and again for 50 minutes and is not back at the end', ['memory of cr-payer', 'started as often', 'run at the end', 'no trouble'], (d) => {
    facts(d, 23.15, (l) => ({ mode: 'paused', mb: { watcher: 120, payer: 0, api: 115 }, active: { watcher: 1, payer: 0, api: 1 }, restarts: { watcher: 0, payer: Math.round((l.t - at(d, 23.15)) / 6000), api: 0 } }));
    tell(d, 23.2, 'PROBLEM: cr-payer is not running (activating)');
  }],
  ['cr-payer crashed four times before it was ready, at noon', 'started as often', (d) => facts(d, 12, (l) => (l.t < at(d, 14) ? { restarts: { watcher: 1, payer: 4, api: 1 } } : {}))],
  ['all three services are down for the last 30 minutes, and nobody says so', 'run at the end', (d) => facts(d, 23.55, () => ({ mode: 'silent', mb: { watcher: 0, payer: 0, api: 0 }, active: { watcher: 0, payer: 0, api: 0 } }))],
  ['the desk was switched off at the end', 'run at the end', (d) => facts(d, 23.9, () => ({ mode: 'off', mb: null, active: null, restarts: null }))],
  ['cr-doctor says nothing in the last four minutes', 'run at the end', (d) => drop(d, (l) => l.body.event === 'facts' && l.body.t > at(d, 24) - 4 * MIN)],
  ['trouble that nobody planned', 'no trouble', (d) => {
    tell(d, 6, 'PROBLEM: 1 paid order(s) cannot be released: gas');
    tell(d, 12, 'STILL (6.0 h): 1 paid order(s) cannot be released: gas');
    tell(d, 13, 'ALARM: planted');
  }],
  ['trouble that has nothing to do with the fault it came with', 'no trouble', (d) => {
    tell(d, 8.05, 'PROBLEM: the hourly copy failed: no space');
    tell(d, 8.2, 'OVER after 9 min: the hourly copy failed: no space');
  }],
  ['trouble of a fault that does not end', 'no trouble', (d) => drop(d, (l) => /OVER after 7 min: the Zcash/.test(String(l.body.text)))],
  ['cr-alert did not run for the last nine hours', 'silence of cr-alert', (d) => drop(d, (l) => l.unit === 'cr-alert' && l.body.event === 'pass' && l.body.t > at(d, 15))],
  ['a restart told, trouble over, and the daily word', '', (d) => {
    tell(d, 6, 'OVER after 5 min: the Zcash testnet server is not answering');
    tell(d, 7, 'Daily: live, 9 runs finished');
  }],
  ['the soak was stopped after 4 hours', 'lasts 24 hours', () => {}, 4],
  ['an address elsewhere, and our own', '', (d) => void d.raw.push({ unit: 'ssh', text: 'Accepted publickey from 203.0.113.50' }, { unit: 'cr-api', text: 'on 127.0.0.1 and [::1]:8443 at 12:34:56' })],
];

function plant(d: Day): void {
  sh('journalctl', '--rotate');
  // Not --vacuum-time: it keeps what is younger than its smallest step, which is the case before this one.
  sh('find', '/var/log/journal', '-name', '*@*.journal*', '-delete');
  // It counts the lines of one program, and drops them after some ten thousand in half a minute. A restart begins at 0.
  sh('systemctl', 'reset-failed', 'systemd-journald');
  sh('systemctl', 'restart', 'systemd-journald');
  const entry = (fields: Record<string, string>) => `${Object.entries(fields).map(([k, v]) => `${k}=${v}`).join('\n')}\n`;
  const entries = [
    ...d.lines.map((l) => entry({ OBJECT_SYSTEMD_UNIT: `${l.unit}.service`, MESSAGE: JSON.stringify(l.body) })),
    ...d.raw.map((r) => entry({ OBJECT_SYSTEMD_UNIT: `${r.unit}.service`, MESSAGE: r.text })),
    ...Array.from({ length: d.starts }, () => entry({ MESSAGE_ID: '7d4958e842da4a758f6c1cdc7b36dcc5', UNIT: 'cr-soak.service', MESSAGE: 'Starting' })),
  ];
  const r = spawnSync('python3', ['-c', `
import socket, sys
s = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
s.connect('/run/systemd/journal/socket')
for e in sys.stdin.read().split('\\0'):
    s.send(e.encode())
`], { input: entries.join('\0'), encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
  sh('journalctl', '--sync');

  for (const x of ['', '-wal', '-shm']) rmSync(DATABASES.desk.path + x, { force: true });
  const db = new DeskDb(DATABASES.desk.path);
  new RunStore(db); // makes its own tables
  for (const q of d.sql) db.sql.exec(q);
  db.close();

  rmSync(SOAK, { recursive: true, force: true });
  mkdirSync(`${SOAK}/receipts`, { recursive: true, mode: 0o755 });
  for (let i = 0; i < d.receipts; i++) copyFileSync(receipt!, `${SOAK}/receipts/${i}.json`);
  if (d.spoilReceipt) {
    const text = readFileSync(receipt!, 'utf8');
    const sig = /"(?:sig|signature)":\s*"0x([0-9a-f]{8})/i.exec(text)?.[1];
    if (!sig) throw new Error('no signature in that receipt');
    writeFileSync(`${SOAK}/receipts/0.json`, text.replaceAll(sig, sig.split('').reverse().join('') === sig ? 'deadbeef' : sig.split('').reverse().join('')));
  }
  sh('chown', '-R', 'cr-alert:cr-alert', `${SOAK}/receipts`);
  writeFileSync(`${SOAK}/planned.jsonl`, d.planned.map((p) => `${JSON.stringify(p)}\n`).join(''));
  // The starts carry the journal's own time, which is now.
  writeFileSync(`${SOAK}/start.json`, JSON.stringify({ at: d.since, until: Date.now(), everyMin: 40 }));
}

const only = process.argv[3];
const desk = `${VAR}/db/desk`;
const units = ['cipherramp.target', 'cr-doctor.timer', 'cr-alert.timer', 'cr-soak.timer', 'cr-api', 'cr-payer', 'cr-watcher', 'cr-doctor.service', 'cr-alert.service'];
sh('systemctl', 'stop', ...units);
sh('cp', '-a', desk, `${desk}.aside`);
const bot = existsSync(TELEGRAM);
if (!bot) writeFileSync(TELEGRAM, `{"token":"${TOKEN}"}`);
let bad = 0;
const seen = new Set<string>();
const all = new Set<string>();
try {
  for (const [name, row, spoil, hours] of [['a clean day', '', () => {}] as (typeof CASES)[number], ...CASES]) {
    if (only && !name.includes(only)) continue;
    const day = clean(hours);
    spoil(day);
    plant(day);
    const verify = name === 'a clean day' || row === '`verify` passes';
    const r = spawnSync(process.execPath, ['--no-warnings', join(import.meta.dirname, '../src/soak.ts'), 'report', ...(verify ? [] : ['--no-verify'])], { encoding: 'utf8' });
    const table = r.stdout.split('\n').filter((l) => /^\| (pass|FAIL|look) /.test(l));
    const failed = table.filter((l) => l.startsWith('| FAIL')).map((l) => l.split(' | ')[1]!);
    if (name === 'a clean day') for (const l of table) if (l.startsWith('| pass')) all.add(l.split(' | ')[1]!);
    const rows = [row].flat();
    const ok = row === '' ? failed.length === 0 && r.status === 0 && table.length > 10 : failed.length === rows.length && rows.every((x) => failed.some((f) => f.includes(x))) && r.status === 1;
    if (ok && row) for (const f of failed) seen.add(f);
    if (!ok) bad++;
    console.log(`${ok ? 'ok   ' : 'WRONG'} ${name}: ${failed.length ? `FAIL on "${failed.join('", "')}"` : 'nothing failed'}`);
    if (!ok) console.log(r.stdout || r.stderr);
    if (name === 'a clean day') console.log(r.stdout);
  }
  const never = [...all].filter((r) => !seen.has(r));
  if (!only) {
    if (never.length || all.size === 0) bad++;
    console.log(never.length ? `WRONG rows that no case made fail: ${never.join('; ')}` : `${all.size ? 'ok   ' : 'WRONG'} each of the ${all.size} rows that can pass was made to fail`);
  }
} finally {
  if (!bot) rmSync(TELEGRAM);
  rmSync(desk, { recursive: true });
  renameSync(`${desk}.aside`, desk);
  rmSync(SOAK, { recursive: true, force: true });
  sh('systemctl', 'start', 'cipherramp.target', 'cr-doctor.timer', 'cr-alert.timer');
}
process.exit(bad ? 1 : 0);
