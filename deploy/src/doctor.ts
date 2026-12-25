// cr-doctor: every minute, as root, without a network. DESIGN-G2 section 5.5.
//   1. A service that runs but has not finished a pass for 90 s is killed; systemd starts it again. (H6)
//   2. Every hour both databases are copied.
//   3. What can be seen from here goes into one file for cr-alert, which has the network and no rights.
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isStale } from '../../services/src/core/loop.ts';
import { errorText, toJson, within } from '../../services/src/core/util.ts';
import { DeskDb, type OrderState, type WatcherReport } from '../../services/src/desk/db.ts';
import { listExceptions } from '../../services/src/desk/exceptions.ts';
import { payerClient } from '../../services/src/payer/socket.ts';
import type { PayerHealth } from '../../services/src/payer/service.ts';
import { backupNow, newestCopyAt } from './backup.ts';
import { log } from './log.ts';
import { alive, ALERT_STATE, askStatus, bytesUnder, copyDatabase, DATABASES, deskFacts, diskUsed, FACTS, type Name, NAMES, OPEN, readJson, RUN, sh, type Unit, unit, VAR } from './machine.ts';

/** A service may take so long to open its wallet and read the first blocks; the watcher waits up to 45 s for a lock alone. */
const START_GRACE_S = 240;
const BACKUP_EVERY_MS = 59 * 60_000;
/** As in ApiService: orders whose payout is not in the free inventory any more. */
const TAKEN: readonly OrderState[] = ['RESERVE_SENT', 'RESERVED', 'PAYMENT_SEEN', 'CONFIRMED', 'SETTLE_SENT', 'SETTLED', 'UNDERPAID', 'EXPIRE_SENT'];

export interface Facts {
  at: number;
  /** Null: the desk is switched off on purpose. */
  units: Record<Name, Unit> | null;
  /** Services this pass had to kill. */
  killed: Name[];
  status: { mode: string; reason: string | null; own: string; finished: number; medianSeconds: number | null } | { error: string } | null;
  payer: PayerHealth | null;
  watcher: WatcherReport | null;
  exceptions: { class: string; txid: string; pool: string; index: number; order: string | null }[];
  /** Payments left out of `exceptions`: this database has forgotten their orders, and the chain says that each was released. Whether by this payment or an earlier one, it cannot say. */
  settledElsewhere: number;
  /** Orders of this desk's database that hold dollars and have not ended. */
  orders: Record<string, OrderState>;
  alarms: { at: number; text: string }[];
  /** An estimate in base units, as cr-api makes it. */
  inventory: string | null;
  openRuns: number;
  disk: number;
  backup: { at: number | null; error: string | null };
  rebootRequired: boolean;
}

const on = sh('systemctl', 'show', 'cipherramp.target', '-p', 'ActiveState', '--value') === 'active';
const units = on ? (Object.fromEntries(NAMES.map((n) => [n, unit(`cr-${n}`)])) as Record<Name, Unit>) : null;
const killed: Name[] = [];
for (const n of NAMES) {
  const u = units?.[n];
  if (!u || u.state !== 'active' || u.up < START_GRACE_S || !isStale(alive(n))) continue;
  // It hangs, so there is nothing to ask it. SIGKILL is safe at any moment (T-A3, T-W12); its wallet is another process,
  // which sees the end, saves, and ends by itself.
  sh('systemctl', 'kill', '--kill-whom=main', '--signal=KILL', `cr-${n}`);
  killed.push(n);
  log('killed-stale', { unit: `cr-${n}` });
}

const backup: Facts['backup'] = { at: newestCopyAt(), error: null };
if (existsSync(DATABASES.desk.path) && Date.now() - (backup.at ?? 0) > BACKUP_EVERY_MS) {
  try {
    log('backup', { name: await backupNow() });
    backup.at = newestCopyAt();
  } catch (e) {
    backup.error = errorText(e);
    log('backup-failed', { error: backup.error });
  }
}

/**
 * Orders of UNMATCHED payments that are Settled on chain. This program has no network, so cr-alert asks, and leaves the
 * answer in its own file. Of two payments for one order only one can have been released, so then both stay in the list.
 */
function settledOnChain(): Set<string> {
  try {
    return new Set((readJson<{ settled?: unknown[] }>(ALERT_STATE).settled ?? []).filter((x): x is string => typeof x === 'string' && /^0x[0-9a-f]{64}$/.test(x)));
  } catch {
    return new Set(); // not there yet
  }
}
/** Reads a copy, so that nothing here can hold up or change the desk's own database. */
async function fromDatabase(): Promise<Pick<Facts, 'watcher' | 'exceptions' | 'settledElsewhere' | 'alarms' | 'inventory' | 'openRuns' | 'orders'>> {
  const none = { watcher: null, exceptions: [], settledElsewhere: 0, alarms: [], inventory: null, openRuns: 0, orders: {} };
  if (!existsSync(DATABASES.desk.path)) return none;
  const dir = mkdtempSync(join(tmpdir(), 'doctor-'));
  try {
    await copyDatabase(DATABASES.desk.path, join(dir, 'desk.db'));
    const db = new DeskDb(join(dir, 'desk.db'));
    const { inventory } = deskFacts();
    const by = new Map(db.payoutsSince(inventory.at));
    const runs = db.sql.prepare("SELECT name FROM sqlite_master WHERE name='runs'").get();
    const all = listExceptions(db).map((r) => ({ class: r.class, txid: r.txid, pool: r.pool, index: r.index, order: r.order }));
    const settled = settledOnChain();
    const exceptions = all.filter((e) => !(e.class === 'UNMATCHED' && e.order && settled.has(e.order.toLowerCase()) && all.filter((x) => x.order === e.order).length === 1));
    const out = {
      watcher: db.watcherReport(),
      exceptions, settledElsewhere: all.length - exceptions.length,
      orders: Object.fromEntries(db.ordersIn(...OPEN).map((o) => [o.orderId, o.state])),
      alarms: db.alarms().map((a) => ({ at: a.at_ms, text: a.text })),
      inventory: TAKEN.reduce((left, s) => left - (by.get(s) ?? 0n), BigInt(inventory.free)).toString(),
      openRuns: runs ? (db.sql.prepare('SELECT count(*) AS n FROM runs WHERE finished_ms IS NULL').get() as { n: number }).n : 0,
    };
    db.close();
    return out;
  } finally {
    rmSync(dir, { recursive: true });
  }
}
const database = await fromDatabase().catch((e) => {
  log('database-unreadable', { error: errorText(e) });
  return { watcher: null, exceptions: [], settledElsewhere: 0, alarms: [{ at: Date.now(), text: `the desk's database cannot be read: ${errorText(e)}` }], inventory: null, openRuns: 0, orders: {} };
});
const status: Facts['status'] = !on ? null : await askStatus().then(
  (s) => ({ mode: s.mode, reason: s.reason, own: s.own.mode, finished: s.recent.finished, medianSeconds: s.recent.medianSeconds }),
  (e) => ({ error: errorText(e) }),
);
const payer = on ? await within(5000, 'cr-payer', payerClient(`${RUN}/payer/payer.sock`).health()).catch(() => null) : null;

const facts: Facts = { at: Date.now(), units, killed, status, payer, ...database, disk: diskUsed(VAR), backup, rebootRequired: existsSync('/run/reboot-required') };
writeFileSync(FACTS, toJson(facts), { mode: 0o640 });
chmodSync(FACTS, 0o640);
// The journal keeps one line a minute: enough to see later what the machine looked like.
const mb = (n: number) => Math.round(n / 1048576);
log('facts', {
  mode: status === null ? 'off' : 'mode' in status ? status.mode : 'silent', openRuns: facts.openRuns, openOrders: Object.keys(facts.orders).length, exceptions: facts.exceptions.length, alarms: facts.alarms.length, disk: Math.round(facts.disk * 100),
  usedMb: mb(bytesUnder(VAR) + bytesUnder('/var/log/journal')), mb: units && Object.fromEntries(NAMES.map((n) => [n, mb(units[n].own)])), restarts: units && Object.fromEntries(NAMES.map((n) => [n, units[n].restarts])),
  active: units && Object.fromEntries(NAMES.map((n) => [n, Number(units[n].state === 'active')])),
  load: Number(readFileSync('/proc/loadavg', 'utf8').split(' ')[0]),
});
process.exit();
