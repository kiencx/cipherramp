// The run table of cr-api, in the desk's database: DESIGN-G2 sections 6 and 7. Every change is one transaction.
import { createHmac, randomBytes } from 'node:crypto';
import type { Address, Hex } from 'viem';
import { type EventCode, isOver, type ProblemCode, type RunEvent, type RunState } from '../../../protocol/api.ts';
import type { DeskDb } from '../desk/db.ts';
import { type Bucket, type Level, levelAt, putBack, take, visitorNetwork } from './admission.ts';

export type Mode = 'demo' | 'own';
/** The Zcash block that holds the payment, as last reported to the visitor. */
export interface Tape {
  height: number;
  hash: string | null;
  /** Confirmations reported so far. */
  n: number;
}
export interface Run {
  runId: string;
  clientRunId: string;
  secretHash: Hex;
  mode: Mode;
  recipient: Address;
  checker: Address;
  zatoshi: bigint;
  wantsGas: boolean;
  visitor: string;
  day: string;
  /** False once it turned out to be no run at all, so that it does not use up the visitor's day. */
  counts: boolean;
  state: RunState;
  /** Since when it is in this state. */
  stateAt: number;
  createdAt: number;
  admittedAt: number | null;
  /** A reservation that is not final by then is given up. */
  reserveBy: number | null;
  orderId: Hex | null;
  reservedAt: number | null;
  reserveBlock: string | null;
  /** When the browser asked for the payment. */
  payAt: number | null;
  tape: Tape | null;
  settleBlock: string | null;
  dripFailed: boolean;
  releaseAt: number | null;
  problem: ProblemCode | null;
  finishedAt: number | null;
}
export type NewEvent = { code: EventCode; data?: RunEvent['data'] };

const SCHEMA = `
CREATE TABLE IF NOT EXISTS runs(
  run_id TEXT PRIMARY KEY, client_run_id TEXT NOT NULL UNIQUE, secret_hash TEXT NOT NULL, mode TEXT NOT NULL, recipient TEXT NOT NULL,
  checker TEXT NOT NULL, zatoshi TEXT NOT NULL, wants_gas INTEGER NOT NULL, visitor TEXT NOT NULL, day TEXT NOT NULL, counts INTEGER NOT NULL,
  state TEXT NOT NULL, state_ms INTEGER NOT NULL, created_ms INTEGER NOT NULL, admitted_ms INTEGER, reserve_by_ms INTEGER, order_id TEXT UNIQUE REFERENCES orders(order_id),
  reserved_ms INTEGER, reserve_block TEXT, pay_ms INTEGER, tape TEXT, settle_block TEXT, drip_failed INTEGER NOT NULL DEFAULT 0,
  release_ms INTEGER, problem TEXT, finished_ms INTEGER) STRICT;
CREATE INDEX IF NOT EXISTS runs_open ON runs(finished_ms) WHERE finished_ms IS NULL;
CREATE INDEX IF NOT EXISTS runs_visitor ON runs(visitor, day);
CREATE INDEX IF NOT EXISTS runs_named ON runs(day) WHERE visitor<>'';
CREATE TABLE IF NOT EXISTS run_events(
  run_id TEXT NOT NULL REFERENCES runs(run_id), seq INTEGER NOT NULL, at_ms INTEGER NOT NULL, code TEXT NOT NULL, data TEXT, PRIMARY KEY(run_id, seq)) STRICT;
CREATE TABLE IF NOT EXISTS given_back(run_id TEXT PRIMARY KEY REFERENCES runs(run_id)) STRICT;
CREATE TABLE IF NOT EXISTS buckets(name TEXT PRIMARY KEY, tokens REAL NOT NULL, at_ms INTEGER NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS salts(day TEXT PRIMARY KEY, salt BLOB NOT NULL) STRICT;
`;
type Row = Record<string, string | number | null>;
const DAY = 86_400_000;
export const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
export const nextDay = (ms: number): number => (Math.floor(ms / DAY) + 1) * DAY;

const COLUMN = {
  counts: 'counts', state: 'state', stateAt: 'state_ms', admittedAt: 'admitted_ms', reserveBy: 'reserve_by_ms', orderId: 'order_id', reservedAt: 'reserved_ms', reserveBlock: 'reserve_block',
  payAt: 'pay_ms', tape: 'tape', settleBlock: 'settle_block', dripFailed: 'drip_failed', releaseAt: 'release_ms', problem: 'problem', finishedAt: 'finished_ms',
} as const satisfies Partial<Record<keyof Run, string>>;
export type RunPatch = Partial<Pick<Run, keyof typeof COLUMN>>;
const plain = (v: unknown): string | number | null => (typeof v === 'boolean' ? Number(v) : v !== null && typeof v === 'object' ? JSON.stringify(v) : (v as string | number | null));

export class RunStore {
  readonly db: DeskDb;
  /** What was deleted may still be in the log file: after a deletion, and at the start, as the last process may have ended before. */
  #logFull = true;
  constructor(db: DeskDb) {
    this.db = db;
    const first = !db.sql.prepare("SELECT 1 FROM sqlite_master WHERE name='given_back'").get();
    if (!first) db.sql.exec(SCHEMA);
    // The release before this table let the tokens of ended orders come back with time alone; they do not come back again.
    else db.write('schema', () => db.sql.exec(`${SCHEMA}INSERT INTO given_back SELECT run_id FROM runs WHERE mode='own' AND finished_ms IS NOT NULL;`));
    db.sql.exec('PRAGMA secure_delete=ON;'); // a deleted salt is overwritten in the file; the log beside it: forgetVisitors
  }
  #all(sql: string, ...args: (string | number)[]): Row[] {
    return this.db.sql.prepare(sql).all(...args) as Row[];
  }
  #run(r: Row): Run {
    return {
      runId: r.run_id as string, clientRunId: r.client_run_id as string, secretHash: r.secret_hash as Hex, mode: r.mode as Mode, recipient: r.recipient as Address,
      checker: r.checker as Address, zatoshi: BigInt(r.zatoshi as string), wantsGas: r.wants_gas === 1, visitor: r.visitor as string, day: r.day as string, counts: r.counts === 1,
      state: r.state as RunState, stateAt: r.state_ms as number, createdAt: r.created_ms as number, admittedAt: r.admitted_ms as number | null, reserveBy: r.reserve_by_ms as number | null, orderId: r.order_id as Hex | null,
      reservedAt: r.reserved_ms as number | null, reserveBlock: r.reserve_block as string | null, payAt: r.pay_ms as number | null,
      tape: r.tape === null ? null : (JSON.parse(r.tape as string) as Tape), settleBlock: r.settle_block as string | null, dripFailed: r.drip_failed === 1,
      releaseAt: r.release_ms as number | null, problem: r.problem as ProblemCode | null, finishedAt: r.finished_ms as number | null,
    };
  }
  run(id: string): Run | null {
    const r = this.#all('SELECT * FROM runs WHERE run_id=?', id)[0];
    return r ? this.#run(r) : null;
  }
  byClientId(id: string): Run | null {
    const r = this.#all('SELECT * FROM runs WHERE client_run_id=?', id)[0];
    return r ? this.#run(r) : null;
  }
  /** Runs that are not over, the oldest first: for those that wait, the order of the queue. */
  open(): Run[] {
    return this.#all('SELECT * FROM runs WHERE finished_ms IS NULL ORDER BY created_ms, rowid').map((r) => this.#run(r));
  }
  ofVisitor(names: string[], day: string): { open: Run | null; today: (m: Mode) => number } {
    const marks = names.map(() => '?').join(',');
    const open = this.#all(`SELECT * FROM runs WHERE visitor IN (${marks}) AND finished_ms IS NULL LIMIT 1`, ...names)[0];
    const n = (m: Mode) => (this.#all(`SELECT count(*) AS n FROM runs WHERE visitor IN (${marks}) AND day=? AND mode=? AND counts=1`, ...names, day, m)[0] as { n: number }).n;
    return { open: open ? this.#run(open) : null, today: n };
  }
  /** Runs that were called done before the watcher read that less than the quote had arrived. */
  settledShort(): Run[] {
    return this.#all("SELECT r.* FROM orders o JOIN runs r ON r.order_id=o.order_id WHERE o.state='UNDERPAID' AND r.state='SETTLED'").map((r) => this.#run(r));
  }
  /** Own-wallet orders that were let in since then and still have their token: open ones, and those that ended without a release. */
  ownWithToken(since: number): Run[] {
    return this.#all("SELECT * FROM runs WHERE mode='own' AND admitted_ms>=? AND state<>'SETTLED' AND run_id NOT IN (SELECT run_id FROM given_back)", since).map((r) => this.#run(r));
  }
  /** Own-wallet orders that somebody may still pay, or has paid. */
  openOwn(): Run[] {
    return this.#all("SELECT * FROM runs WHERE mode='own' AND finished_ms IS NULL AND run_id NOT IN (SELECT run_id FROM given_back)").map((r) => this.#run(r));
  }
  /** Finished one-button runs, the newest first. */
  settled(limit: number): Run[] {
    return this.#all("SELECT * FROM runs WHERE mode='demo' AND state='SETTLED' ORDER BY finished_ms DESC LIMIT ?", limit).map((r) => this.#run(r));
  }
  settledCount(): number {
    return (this.#all("SELECT count(*) AS n FROM runs WHERE mode='demo' AND state='SETTLED'")[0] as { n: number }).n;
  }

  events(id: string, after = 0): RunEvent[] {
    return this.#all('SELECT * FROM run_events WHERE run_id=? AND seq>? ORDER BY seq', id, after).map((r) => ({
      seq: r.seq as number, at: r.at_ms as number, code: r.code as EventCode, ...(r.data !== null && { data: JSON.parse(r.data as string) }),
    }));
  }

  // Everything below is called inside db.write().
  insert(r: Pick<Run, 'runId' | 'clientRunId' | 'secretHash' | 'mode' | 'recipient' | 'checker' | 'zatoshi' | 'wantsGas' | 'visitor' | 'day' | 'createdAt'>): void {
    this.db.sql
      .prepare(
        `INSERT INTO runs(run_id,client_run_id,secret_hash,mode,recipient,checker,zatoshi,wants_gas,visitor,day,counts,state,state_ms,created_ms)
         VALUES(?,?,?,?,?,?,?,?,?,?,1,'QUEUED',?,?)`,
      )
      .run(r.runId, r.clientRunId, r.secretHash, r.mode, r.recipient, r.checker, r.zatoshi.toString(), r.wantsGas ? 1 : 0, r.visitor, r.day, r.createdAt, r.createdAt);
  }
  /** A run that enters another state gets its time, and one that is over its end. */
  update(run: Run, patch: RunPatch, events: NewEvent[], now: number): void {
    const p: RunPatch = { ...patch };
    if (p.state !== undefined && p.state !== run.state) {
      p.stateAt = now;
      if (isOver(p.state)) p.finishedAt = now;
    }
    const keys = Object.keys(p) as (keyof RunPatch)[];
    if (keys.length) {
      this.db.sql.prepare(`UPDATE runs SET ${keys.map((k) => `${COLUMN[k]}=?`).join(', ')} WHERE run_id=?`).run(...keys.map((k) => plain(p[k])), run.runId);
    }
    for (const e of events) {
      this.db.sql
        .prepare('INSERT INTO run_events(run_id,seq,at_ms,code,data) VALUES(?, (SELECT coalesce(max(seq),0)+1 FROM run_events WHERE run_id=?), ?,?,?)')
        .run(run.runId, run.runId, now, e.code, e.data ? JSON.stringify(e.data) : null);
    }
  }

  level(name: Mode, b: Bucket, now: number): Level {
    const r = this.#all('SELECT * FROM buckets WHERE name=?', name)[0];
    return levelAt(b, r ? { tokens: r.tokens as number, at: r.at_ms as number } : null, now);
  }
  /** Takes a token, or changes nothing and says false. */
  takeToken(name: Mode, b: Bucket, now: number): boolean {
    const l = take(this.level(name, b, now));
    if (!l) return false;
    this.#setLevel(name, l);
    return true;
  }
  /**
   * Once per run, also after a restart: the row says that it was done. The brim is lower by the orders that are still out:
   * the bucket refilled behind them, and with their tokens it would hold more than one capacity in the end.
   */
  giveBack(run: Run, b: Bucket, now: number): void {
    if (!this.db.sql.prepare('INSERT OR IGNORE INTO given_back VALUES(?)').run(run.runId).changes) return;
    this.#setLevel(run.mode, putBack(b, this.level(run.mode, b, now), this.openOwn().length));
  }
  #setLevel(name: Mode, l: Level): void {
    this.db.sql.prepare('INSERT INTO buckets VALUES(?,?,?) ON CONFLICT(name) DO UPDATE SET tokens=excluded.tokens, at_ms=excluded.at_ms').run(name, l.tokens, l.at);
  }

  /**
   * Forgets who asked: the salts and names of the days that are over. Those of yesterday stay only while a run of
   * yesterday is open, so that its visitor cannot begin another beside it. Not inside write(). To be called again and
   * again: the log file, which has older copies, can be emptied only at a moment when no other process uses it.
   */
  forgetVisitors(now: number): void {
    this.#forget(now);
    if (this.#logFull) this.#logFull = !this.db.emptyLog();
  }
  #forget(now: number): void {
    const [today, yesterday] = [dayOf(now), dayOf(now - DAY)];
    const open = this.#all('SELECT 1 FROM runs WHERE finished_ms IS NULL AND day=? LIMIT 1', yesterday).length > 0;
    const first = open ? yesterday : today;
    if (!this.#all("SELECT 1 FROM salts WHERE day<? UNION ALL SELECT 1 FROM runs WHERE visitor<>'' AND day<? LIMIT 1", first, first).length) return;
    this.db.write('forget', () => {
      this.db.sql.prepare('DELETE FROM salts WHERE day<?').run(first);
      this.db.sql.prepare("UPDATE runs SET visitor='' WHERE visitor<>'' AND day<?").run(first);
    });
    this.#logFull = true;
  }
  /** The visitor's name of today, and that of yesterday while its salt is there. Not inside write(). */
  visitorNames(ip: string, now: number): [string, ...string[]] {
    const today = dayOf(now);
    const salts = () => new Map(this.#all('SELECT day, salt FROM salts').map((r) => [r.day as string, r.salt as unknown as Uint8Array]));
    let have = salts();
    if (!have.has(today)) {
      this.db.write('salt', () => this.db.sql.prepare('INSERT OR IGNORE INTO salts VALUES(?,?)').run(today, randomBytes(32)));
      have = salts();
    }
    const network = visitorNetwork(ip);
    return [today, dayOf(now - DAY)].flatMap((d) => (have.has(d) ? [createHmac('sha256', have.get(d)!).update(network).digest('hex').slice(0, 32)] : [])) as [string, ...string[]];
  }
}
