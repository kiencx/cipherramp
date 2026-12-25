// The 24-hour soak of DESIGN-G2 9.3, on the machine, as root.
//   cr-tool soak start --yes [--hours 24 --every 40]     one run every 40 minutes; each costs test BNB and test ZEC.
//                                                         Ends by itself after 24 hours
//   cr-tool soak fault <which>      watcher | api | zcash | reboot: waits for the right moment, does it, writes it down
//   cr-tool soak stop
//   cr-tool soak report [--no-verify]                     exit code 0 when 24 hours are over and no row says FAIL
// Everything measured comes from the journal (cr-doctor writes a line a minute) and from the databases, so a reboot
// loses nothing.
import { execFileSync } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { isIPv6 } from 'node:net';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { errorText, sleep } from '../../services/src/core/util.ts';
import { DeskDb } from '../../services/src/desk/db.ts';
import { listExceptions } from '../../services/src/desk/exceptions.ts';
import { hasPhrase } from './phrase.ts';
import { copyDatabase, DATABASES, deskFacts, type Name, NAMES, readJson, sh, VAR } from './machine.ts';

const DIR = `${VAR}/soak`;
const START = `${DIR}/start.json`;
const PLANNED = `${DIR}/planned.jsonl`;
const RECEIPTS = `${DIR}/receipts`;
const PACE = '/etc/systemd/system/cr-soak.timer.d/pace.conf';
const HOUR = 3_600_000;
/** cr-alert speaks after five minutes of silence. */
const BLOCK_S = 7 * 60;
/** systemd's own "Starting …" (SD_MESSAGE_UNIT_STARTING). A client that is killed leaves this and no result. */
const STARTING = '7d4958e842da4a758f6c1cdc7b36dcc5';

interface Soak {
  at: number;
  until: number;
  everyMin: number;
}
interface Planned {
  t: number;
  what: string;
}
type Line = { t: number; event: string; [k: string]: unknown };
const read = (...args: string[]) => execFileSync('journalctl', ['-q', '--no-pager', ...args], { encoding: 'utf8', maxBuffer: 1024 ** 3 });
const from = (ms: number) => ['--since', `@${Math.floor(ms / 1000)}`];
/** The journal lines of one of our programs. */
function journal(unit: string, since: number, until: number): Line[] {
  return read('-o', 'cat', '-u', unit, ...from(since)).split('\n').filter((l) => l.startsWith('{')).flatMap((l) => {
    try {
      return [JSON.parse(l) as Line];
    } catch {
      return [];
    }
  }).filter((l) => l.t >= since && l.t <= until);
}

// -- Faults
const plan = (what: string) => (appendFileSync(PLANNED, `${JSON.stringify({ t: Date.now(), what } satisfies Planned)}\n`), console.log(what));
/** Waits until one run of the desk is where `where` says, by looking and never by locking. */
async function when(what: string, where: string): Promise<void> {
  console.log(`waiting for a run ${what}`);
  for (const until = Date.now() + 50 * 60_000; Date.now() < until; await sleep(500)) {
    const db = new DatabaseSync(DATABASES.desk.path, { readOnly: true });
    const row = db.prepare(`SELECT run_id FROM runs WHERE finished_ms IS NULL AND ${where}`).get();
    db.close();
    if (row) return;
  }
  throw new Error('no such run within 50 minutes');
}
/** Not a clean stop: cr-alert then sees a restart nobody asked systemd for, and has to say so. */
const kill = (n: Name) => sh('systemctl', 'kill', '--kill-whom=main', '--signal=KILL', `cr-${n}`);
const TABLES = ['iptables', 'ip6tables'] as const;
const CHAIN = 'CR_SOAK';
const quietly = (cmd: string, ...args: string[]) => {
  try {
    sh(cmd, ...args);
  } catch {
    // it was not there
  }
};
function unblock(): void {
  for (const t of TABLES) {
    quietly(t, '-D', 'OUTPUT', '-j', CHAIN);
    quietly(t, '-F', CHAIN);
    quietly(t, '-X', CHAIN);
  }
}
const FAULTS: Record<string, () => Promise<void>> = {
  async watcher() {
    await when('whose payment has one confirmation', "json_extract(tape,'$.n')=1");
    plan('kill cr-watcher');
    kill('watcher');
  },
  async api() {
    await when('between its reservation and the payment', "state='RESERVED' AND pay_ms IS NULL");
    plan('kill cr-api');
    kill('api');
  },
  async zcash() {
    const u = new URL(deskFacts().lightwalletd);
    const port = u.port || '443';
    const host = u.hostname.replace(/^\[|\]$/g, '');
    const blocked = new Set<string>();
    /** The name can stand for several machines, of both kinds, and for others a minute later. */
    const block = async () => {
      for (const { address, family } of await lookup(host, { all: true })) {
        if (blocked.has(address)) continue;
        sh(family === 6 ? 'ip6tables' : 'iptables', '-A', CHAIN, '-p', 'tcp', '-d', address, '--dport', port, '-j', 'REJECT', '--reject-with', 'tcp-reset');
        blocked.add(address);
      }
    };
    /** A new connection, as a user without rights: what the services would see. */
    const reachable = () => {
      try {
        execFileSync('runuser', ['-u', 'cr-alert', '--', process.execPath, '--no-warnings', '--input-type=module', '-e',
          `const { Lightwalletd } = await import(${JSON.stringify(join(import.meta.dirname, '../../services/src/zcash/lightwalletd.ts'))}); await new Lightwalletd(process.argv[1]).latest(); process.exit(0);`,
          deskFacts().lightwalletd], { stdio: 'ignore', timeout: 20_000, cwd: '/' });
        return true;
      } catch {
        return false;
      }
    };
    if (!reachable()) throw new Error('the Zcash server cannot be reached now, without any fault of ours. Nothing was done');
    await when('that is being paid', "state IN ('PAYING','PAID','CONFIRMING')");
    unblock();
    // Taken away by systemd even when this terminal is closed meanwhile.
    quietly('systemctl', 'stop', 'cr-soak-unblock.timer');
    sh('systemd-run', '--collect', `--on-active=${BLOCK_S}`, '--unit=cr-soak-unblock', '/bin/sh', '-c', TABLES.map((t) => `${t} -D OUTPUT -j ${CHAIN}; ${t} -F ${CHAIN}; ${t} -X ${CHAIN}`).join('; '));
    for (const t of TABLES) {
      sh(t, '-N', CHAIN);
      sh(t, '-I', 'OUTPUT', '-j', CHAIN);
    }
    await block();
    if (reachable()) {
      unblock();
      throw new Error('the Zcash server still answers: the block does not work, so it was taken away and no fault was written down');
    }
    plan('block the Zcash server for 7 minutes');
    console.log(`blocked, and a new connection fails: ${[...blocked].join(', ')}. Keep this open; it follows the name to new addresses`);
    for (const until = Date.now() + (BLOCK_S - 20) * 1000; Date.now() < until; await sleep(5000)) await block().catch(() => {});
    console.log('over in a few seconds');
  },
  async reboot() {
    await when('that is being paid', "state IN ('PAYING','PAID','CONFIRMING')");
    plan('reboot');
    sh('systemctl', 'reboot');
  },
};
/**
 * What each fault is called in the plan, whose start it explains, what cr-alert has to say about it, and how soon; and the
 * other trouble it can cause for a while.
 */
const EXPECTED: { plan: string; starts: readonly Name[]; told: RegExp; withinMin: number; causes: RegExp }[] = [
  { plan: 'kill cr-watcher', starts: ['watcher'], told: /cr-watcher was restarted/, withinMin: 5, causes: /^(cr-watcher|the button is paused)\b/ },
  { plan: 'kill cr-api', starts: ['api'], told: /cr-api was restarted/, withinMin: 5, causes: /^cr-api\b/ },
  { plan: 'block the Zcash server for 7 minutes', starts: [], told: /PROBLEM: the Zcash testnet server/, withinMin: 10, causes: /^(the Zcash testnet server|the button is paused)\b/ },
  { plan: 'reboot', starts: NAMES, told: /the machine was started again/, withinMin: 10, causes: /^(cr-(watcher|payer|api|doctor)|the button is paused)\b/ },
];
/** Trouble that a fault causes begins within so long of it, and is over so long after it began. */
const CAUSED_MS = 15 * 60_000;
const OVER_MS = 20 * 60_000;

// -- Report
/** `ok` null: for a person to look at. */
type Row = [ok: boolean | null, what: string, seen: string];
async function report(verify: boolean): Promise<{ text: string; good: boolean }> {
  const { at: since, until: end, everyMin } = readJson<Soak>(START);
  const until = Math.min(Date.now(), end);
  const over = Date.now() >= end;
  const hours = (until - since) / HOUR;
  const facts0 = deskFacts();
  const planned = (existsSync(PLANNED) ? readFileSync(PLANNED, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as Planned) : []).filter((p) => p.t >= since);
  const facts = journal('cr-doctor', since, until).filter((l) => l.event === 'facts');
  const rows: Row[] = [];
  const row = (ok: boolean | null, what: string, seen: string) => void rows.push([ok, what, seen]);

  const short = end - since < 24 * HOUR - 60_000;
  row(short ? false : over ? true : null, 'the soak lasts 24 hours', `${hours.toFixed(1)} h${short ? ': SHORT' : over ? '' : ' so far'}`);

  // -- Runs. A client that was killed has a start and no result: it counts, as failed.
  const begun = read('-o', 'short-unix', `MESSAGE_ID=${STARTING}`, 'UNIT=cr-soak.service', ...from(since)).split('\n').filter(Boolean).map((l) => Number(l.split(' ')[0]) * 1000).filter((t) => t >= since && t < until).length;
  const going = sh('systemctl', 'show', 'cr-soak.service', '-p', 'ActiveState', '--value') === 'activating' ? 1 : 0;
  const started = begun - going;
  const clients = journal('cr-soak', since, Date.now()).filter((l) => l.event === 'run');
  const good = clients.filter((c) => c.ok === true).length;
  const due = Math.floor(hours * 60 / everyMin + 0.01);
  const slack = Math.floor(due / 18);
  row(due > 0 && started >= due && good >= due - slack && started - good <= slack, `runs released with every check of the visitor green: ${due - slack} of ${due} at least`, `${good} of ${started} started${started > clients.length ? `; ${started - clients.length} ended without a result` : ''}`);
  for (const c of clients.filter((x) => x.ok !== true)) row(null, 'a run that ended otherwise: were its words true?', `${c.runId ?? '-'} ${c.state ?? c.refused ?? '-'} ${c.problem ?? ''} ${Array.isArray(c.why) ? c.why.join('; ') : c.why ?? ''}`);

  // -- Money
  const copy = `${DIR}/desk.db`;
  await copyDatabase(DATABASES.desk.path, copy);
  const db = new DeskDb(copy);
  const all = (sql: string, ...a: (number | string)[]) => db.sql.prepare(sql).all(...a) as Record<string, string | number>[];
  const states = all('SELECT state, count(*) AS n FROM runs WHERE created_ms>=? GROUP BY state ORDER BY n DESC', since);
  const times = all("SELECT finished_ms-created_ms AS ms FROM runs WHERE state='SETTLED' AND created_ms>=? ORDER BY ms", since).map((r) => Math.round(Number(r.ms) / 1000));
  // By the memo, not by `order_id`: only the first payment of an order is ever linked to it.
  const paidTwice = all("SELECT lower(substr(memo,1,68)) AS m FROM payments WHERE memo LIKE 'cr1:%' AND status<>'gone' AND first_seen_ms>=? GROUP BY m HAVING count(*)>1", since).length;
  row(paidTwice === 0, 'orders paid twice', String(paidTwice));
  const releasedTwice = all("SELECT order_id FROM outbox WHERE action='settle' AND state='done' AND created_ms>=? GROUP BY order_id HAVING count(*)>1", since).length;
  row(releasedTwice === 0, 'orders released twice', String(releasedTwice));
  const recent = new Set(all('SELECT DISTINCT txid FROM payments WHERE first_seen_ms>=?', since).map((r) => r.txid));
  const odd = listExceptions(db).filter((e) => recent.has(e.txid));
  row(odd.length === 0, 'payments that need a person', odd.length === 0 ? '0' : odd.map((e) => `${e.class} ${e.txid.slice(0, 12)}`).join(', '));
  const alarms = db.alarms().filter((a) => a.at_ms >= since);
  row(alarms.length === 0, 'alarms', alarms.length === 0 ? '0' : alarms.map((a) => a.text).join('; '));
  db.close();
  rmSync(copy);
  const ours = NAMES.flatMap((n) => journal(`cr-${n}`, since, until).map((l) => ({ ...l, n })));
  const limited = ours.filter((l) => l.event === 'rate-limited').length;
  row(limited === 0, 'releases held up by the hourly limit', String(limited));

  // -- Receipts
  const receipts = existsSync(RECEIPTS) ? readdirSync(RECEIPTS) : [];
  if (verify) {
    const sim = facts0.chain === 'sim';
    const failed = receipts.filter((f) => {
      try {
        execFileSync('runuser', ['-u', 'cr-alert', '--', process.execPath, '--no-warnings', join(import.meta.dirname, '../../services/src/cli/verify.ts'), join(RECEIPTS, f), ...(sim ? ['--rpc', facts0.rpcUrl] : [])], {
          stdio: 'ignore', cwd: '/', timeout: 120_000, env: { ...process.env, LIGHTWALLETD: facts0.lightwalletd },
        });
        return false;
      } catch {
        return true;
      }
    });
    row(good > 0 && failed.length === 0 && receipts.length === good, '`verify` passes on the receipt of each released run', `${receipts.length - failed.length} of ${good}${failed.length ? `; failed: ${failed.join(', ')}` : ''}`);
  } else row(null, '`verify` on the receipts', `not run; ${receipts.length} are there`);

  // -- The machine
  const median = (a: number[]) => a.sort((x, y) => x - y)[Math.floor(a.length / 2)] ?? NaN;
  for (const n of NAMES) {
    const mb = (a: number, z: number) => median(facts.filter((f) => f.t >= a && f.t < z && f.mb).map((f) => (f.mb as Record<string, number>)[n]!));
    const [a, z] = [mb(since + HOUR / 2, since + 1.5 * HOUR), mb(until - HOUR, until + 1)];
    const top = Math.max(0, ...facts.filter((f) => f.mb).map((f) => (f.mb as Record<string, number>)[n]!));
    // 0 is a service that did not run for most of that hour, and no number is no answer; neither is a small one.
    row(hours < 3 ? null : a > 0 && z > 0 && z <= a * 1.2, `memory of cr-${n}: last hour within 20% of the first`, `${a} -> ${z} MB, most ${top} MB`);
  }
  const grown = facts.length ? Number(facts.at(-1)!.usedMb) - Number(facts[0]!.usedMb) : NaN;
  row(grown < 100, 'growth of our files and the journal under 100 MB', `${Math.round(grown)} MB`);
  // Every start that succeeds leaves one "ready". Those the plan does not explain were nobody's wish; one too few hangs.
  // A service that dies before it is ready leaves none, but systemd counts it (cr-doctor's `restarts`). That number
  // goes back to 0 with a start on purpose.
  const starts = NAMES.map((n) => {
    const plans = planned.filter((p) => EXPECTED.find((x) => x.plan === p.what)?.starts.includes(n));
    const counts = facts.filter((f) => f.restarts).map((f) => (f.restarts as Record<string, number>)[n]!);
    const again = counts.slice(1).reduce((sum, c, i) => sum + (c >= counts[i]! ? c - counts[i]! : c), 0);
    return { n, seen: ours.filter((l) => l.n === n && l.event === 'ready').length, wanted: plans.length, again, killed: plans.filter((p) => p.what === `kill cr-${n}`).length };
  });
  row(starts.every((s) => s.seen === s.wanted && s.again <= s.killed), 'services started as often as the plan wants, and no more', starts.map((s) => `${s.n} ${s.seen} (planned ${s.wanted}), by systemd ${s.again} (planned ${s.killed})`).join('; '));
  const last = facts.at(-1);
  const up = NAMES.filter((n) => last && Number((last.mb as Record<string, number> | null)?.[n]) > 0 && (last.active as Record<string, number> | null | undefined)?.[n] !== 0);
  const age = last ? Math.round((until - last.t) / 1000) : NaN;
  row(up.length === NAMES.length && !['off', 'silent'].includes(String(last!.mode)) && age < 180, 'all three services run at the end', `${up.join(', ') || 'none'}; button ${last?.mode ?? '-'}; seen ${age} s before the end`);
  const seenAt = [since, ...facts.map((f) => f.t), until];
  const gap = Math.max(...seenAt.slice(1).map((t, i) => t - seenAt[i]!));
  row(gap < 300_000, 'longest silence of cr-doctor under 5 minutes (a reboot takes one to three)', `${Math.round(gap / 1000)} s`);
  const missing = EXPECTED.filter((x) => !planned.some((p) => p.what === x.plan)).map((x) => x.plan);
  row(missing.length === 0 ? true : over ? false : null, 'all four faults were made', missing.length ? `missing: ${missing.join('; ')}` : 'yes');
  const said = journal('cr-alert', since, Date.now()).filter((l) => l.event === 'alert');
  const untold = planned.filter((p) => {
    const x = EXPECTED.find((e) => e.plan === p.what)!;
    return !said.some((l) => l.t >= p.t && l.t <= p.t + x.withinMin * 60_000 && x.told.test(String(l.text)));
  });
  row(untold.length === 0, 'cr-alert said something about each of them in time', untold.length ? `silent about: ${untold.map((p) => p.what).join('; ')}` : `${planned.length} of ${planned.length}`);
  // What a fault causes is told while it lasts or soon after (the longest is the block of seven minutes), and ends.
  const words = (l: Line) => String(l.text).replace(/^(PROBLEM|STILL \(.*?\)|OVER after [^:]*|ALARM): /, '');
  /** What it is about, without the numbers and reasons that change meanwhile. */
  const about = (l: Line) => words(l).split(/[:(]/)[0]!.trim();
  const caused = (l: Line) => String(l.text).startsWith('PROBLEM')
    && planned.some((p) => l.t >= p.t && l.t <= p.t + CAUSED_MS && EXPECTED.find((x) => x.plan === p.what)!.causes.test(words(l)))
    && said.some((o) => String(o.text).startsWith('OVER') && o.t > l.t && o.t <= l.t + OVER_MS && about(o) === about(l));
  const trouble = said.filter((l) => l.t <= until && /^(PROBLEM|STILL|ALARM)\b/.test(String(l.text)) && !caused(l));
  row(trouble.length === 0, 'no trouble told by cr-alert but what the faults cause, and that ends within 20 minutes', trouble.length ? `${trouble.length}: ${[...new Set(trouble.map((l) => String(l.text).slice(0, 120)))].slice(0, 5).join('; ')}` : '0');
  // It ends every pass with a line. One can take 90 s, and it begins 50 s after a start of the machine.
  const passes = [since, ...journal('cr-alert', since, until).filter((l) => l.event === 'pass').map((l) => l.t), until];
  const quiet = Math.max(...passes.slice(1).map((t, i) => t - passes[i]!));
  row(quiet < 6 * 60_000, 'longest silence of cr-alert under 6 minutes', `${Math.round(quiet / 1000)} s`);
  const unsent = journal('cr-alert', since, Date.now()).filter((l) => l.event === 'telegram-failed').length;
  row(existsSync(`${VAR}/keys/alert/telegram.json`) ? unsent === 0 : null, 'messages that Telegram did not take', existsSync(`${VAR}/keys/alert/telegram.json`) ? String(unsent) : 'no bot is set up');
  row(null, 'minutes with the button paused', `${facts.filter((f) => f.mode === 'paused').length} of ${facts.length}`);

  // -- T-O2: no secret of this machine anywhere in its journal, and no visitor's address in what the services write.
  // The rest of the journal names addresses rightly: sshd its guests, sudo the options of `cr-tool client`.
  const secrets = execFileSync('find', [`${VAR}/keys`, '-name', '*.key', '-type', 'f'], { encoding: 'utf8' }).trim().split('\n').filter((f) => f && !f.endsWith('tls.key')).map((f) => readFileSync(f, 'utf8').trim().replace(/^0x/, '').toLowerCase());
  const bot = `${VAR}/keys/alert/telegram.json`;
  const token = existsSync(bot) ? readJson<{ token?: string }>(bot).token?.toLowerCase() : undefined;
  const text = read('-o', 'cat', ...from(since)).toLowerCase();
  const found = [...secrets, ...(token ? [token] : [])].filter((s) => text.includes(s)).length + (text.match(/uview[a-z]*1?[0-9a-z]{40,}|"seed"|mnemonic/g)?.length ?? 0) + text.split('\n').filter(hasPhrase).length
    // One word a line, too: the journal of each of ours in one piece.
    + [...NAMES.map((n) => `cr-${n}`), 'cr-soak', 'cr-doctor', 'cr-alert'].filter((u) => hasPhrase(read('-o', 'cat', '-u', u, ...from(since)).toLowerCase())).length;
  row(secrets.length >= 5 && found === 0, 'no key, viewing key, seed phrase or bot token in the journal', `${found}; ${secrets.length} keys looked for${token ? ' and the token' : ''}`);
  const services = read('-o', 'cat', ...NAMES.flatMap((n) => ['-u', `cr-${n}`]), ...from(since));
  const v4 = (services.match(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g) ?? []).filter((a) => a !== '127.0.0.1' && a !== '0.0.0.0');
  const v6 = (services.match(/(?<![\w:.])[0-9a-f:]*:[0-9a-f:]*:[0-9a-f:]*(?![\w:])/gi) ?? []).filter((a) => isIPv6(a) && a !== '::' && a !== '::1');
  row(v4.length + v6.length === 0, 'no address of a visitor in the journal of the three services', String(v4.length + v6.length));

  const failed = rows.filter(([ok]) => ok === false).length;
  return {
    good: failed === 0 && over,
    text: [
      `# Soak, ${new Date(since).toISOString()} to ${new Date(until).toISOString()} (${hours.toFixed(1)} h)${short ? ': SHORT' : over ? '' : ': NOT FINISHED'}`, '',
      `${failed === 0 ? (over ? 'No row failed.' : 'No row has failed so far.') : `${failed} ROW(S) FAILED.`} Desk ${facts0.desk}, ${facts0.chain}. Release ${readFileSync(join(import.meta.dirname, '../../RELEASE'), 'utf8').trim()}.`,
      `All runs by state: ${states.map((s) => `${s.state} ${s.n}`).join(', ') || 'none'}. Seconds to release: median ${times.length ? median([...times]) : '-'}, longest ${times.at(-1) ?? '-'}.`,
      `Faults: ${planned.map((p) => `${new Date(p.t).toISOString().slice(11, 16)} ${p.what}`).join('; ') || 'none'}.`, '',
      '| | What | Seen |', '|---|---|---|', ...rows.map(([ok, what, seen]) => `| ${ok === null ? 'look' : ok ? 'pass' : 'FAIL'} | ${what} | ${seen.replaceAll('|', '/').replaceAll('\n', ' ')} |`), '',
      'By hand: the burst of 14 starts, the own-wallet order, the messages on the phone, the outside monitor.',
    ].join('\n'),
  };
}

function start(args: string[]): void {
  const at = (name: string, otherwise: number) => (args.includes(name) ? Number(args[args.indexOf(name) + 1]) : otherwise);
  const [hours, everyMin] = [at('--hours', 24), at('--every', 40)];
  if (!(hours > 0 && hours <= 72) || !(Number.isInteger(everyMin) && everyMin >= 1)) throw new Error('--hours is up to 72, --every whole minutes');
  const runs = Math.floor(hours * 60 / everyMin);
  if (!args.includes('--yes')) throw new Error(`${runs} runs: on the live desk about ${(runs * 0.012 / 36).toFixed(3)} tBNB (twice that with a drip of 0.0005) and ${(runs * 1.7 / 36).toFixed(1)} M zat, of which most comes back with a sweep. Add --yes`);
  if (sh('systemctl', 'show', 'cr-soak.timer', '-p', 'ActiveState', '--value') === 'active') throw new Error('a soak is running; cr-tool soak stop first');
  if (existsSync('/run/reboot-required')) throw new Error('an update waits for a reboot, which would come by itself during the soak. First: sudo reboot');
  rmSync(RECEIPTS, { recursive: true, force: true });
  rmSync(PLANNED, { force: true });
  mkdirSync(RECEIPTS, { recursive: true, mode: 0o755 });
  sh('chown', 'cr-alert:cr-alert', RECEIPTS);
  mkdirSync(join(PACE, '..'), { recursive: true });
  writeFileSync(PACE, `[Timer]\nOnActiveSec=\nOnUnitActiveSec=\nOnActiveSec=10\nOnUnitActiveSec=${everyMin}min\n`);
  sh('systemctl', 'daemon-reload');
  const now = Date.now();
  writeFileSync(START, JSON.stringify({ at: now, until: now + hours * HOUR, everyMin } satisfies Soak));
  sh('systemctl', 'enable', '--now', 'cr-soak.timer');
  console.log(`started: ${runs} runs, until ${new Date(now + hours * HOUR).toISOString()}, when it ends by itself`);
}
function stop(): void {
  sh('systemctl', 'disable', '--now', 'cr-soak.timer');
  rmSync(PACE, { force: true });
  if (existsSync(START)) {
    const s = readJson<Soak>(START);
    if (s.until > Date.now()) writeFileSync(START, JSON.stringify({ ...s, until: Date.now() }));
  }
}

const [what, ...args] = process.argv.slice(2);
try {
  if (what === 'start') start(args);
  else if (what === 'stop') (stop(), console.log('stopped'));
  // ExecCondition of cr-soak.service: whether another run is due.
  else if (what === 'due') {
    if (Date.now() < readJson<Soak>(START).until) process.exit(0);
    stop();
    process.exit(1);
  } else if (what === 'fault' && args[0] && FAULTS[args[0]]) await FAULTS[args[0]]!();
  else if (what === 'report') {
    const { text, good } = await report(args[0] !== '--no-verify');
    writeFileSync(`${DIR}/report.md`, `${text}\n`);
    console.log(text);
    process.exit(good ? 0 : 1);
  } else throw new Error('cr-tool soak start --yes | fault watcher|api|zcash|reboot | stop | report');
} catch (e) {
  console.error(errorText(e));
  process.exit(2);
}
process.exit();
