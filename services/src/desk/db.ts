// The desk's SQLite database, shared by the quote process and the watcher (WAL, synchronous=FULL).
// Every change goes through write(), one transaction each, so the crash tests can stop the process after any of them.
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type { Hex } from 'viem';
import { orderIdInMemo, type Quote, quoteFromJson, quoteToJson, type SignedQuote } from '../core/quote.ts';
import { type NoteId, type Pool } from '../core/nullifier.ts';
import { toJson } from '../core/util.ts';

export type OrderState =
  | 'QUOTED' | 'RESERVE_SENT' | 'RESERVE_FAILED' | 'RESERVED' | 'NO_INVENTORY' | 'PAYMENT_SEEN' | 'CONFIRMED'
  | 'SETTLE_SENT' | 'SETTLED' | 'UNDERPAID' | 'EXPIRE_SENT' | 'EXPIRED';

/** DESIGN 9.3, plus EXACT and PENDING for notes that are fine and ORPHANED from 9.5. */
export type PaymentClass =
  | 'PENDING' | 'EXACT' | 'OVERPAID' | 'UNMATCHED' | 'SHORT' | 'LATE' | 'DUPLICATE' | 'UNFILLABLE' | 'MULTI' | 'ORPHANED';
export const EXCEPTIONS: readonly PaymentClass[] = ['UNMATCHED', 'SHORT', 'LATE', 'DUPLICATE', 'UNFILLABLE', 'MULTI', 'ORPHANED'];

export interface OrderRow {
  orderId: Hex;
  signed: SignedQuote;
  quote: Quote;
  digest: Hex;
  state: OrderState;
  reserveTx: Hex | null;
  lockedValue: bigint | null;
}
export interface PaymentRow extends NoteId {
  zat: bigint;
  memo: string | null;
  status: string;
  /** Set only while the transaction is mined. */
  height: number | null;
  /** The block it was first seen in at that height; R-W6 compares it with the server's answer before settling. */
  blockHash: string | null;
  orphaned: boolean;
  /** The contract said this note's nullifier is already used. */
  usedOnChain: boolean;
  class: PaymentClass | null;
  surplus: bigint | null;
}
export interface SettlementRow {
  orderId: Hex;
  note: NoteId | null;
  height: number | null;
  blockHash: string | null;
  nullifier: Hex | null;
  payKey: Hex | null;
  txHash: Hex | null;
  onChain: boolean;
  paid: bigint | null;
  finalCheck: 'final' | 'reorged_after_settle' | null;
}
export type Role = 'reserver' | 'settler';
export type Action = 'reserve' | 'settle' | 'expire';
export type OutboxState = 'signed' | 'done' | 'failed' | 'abandoned';
export interface OutboxRow {
  id: number;
  role: Role;
  orderId: Hex;
  action: Action;
  nonce: number;
  raw: Hex;
  hash: Hex;
  state: OutboxState;
  note: string | null;
  createdMs: number;
}
/** Bytes of an open row that a dearer version has replaced. They may still be the ones that are mined. */
export interface Replaced {
  raw: Hex;
  hash: Hex;
  /** When it was replaced. */
  atMs: number;
}

/** Why a paid and confirmed order is not being released, other than the hourly limit. */
export type Hold = 'recipient_blocked' | 'desk_blocked' | 'no_gas' | 'refused';
/** `bnb`: the RPC of BNB Chain. `zcash`: the public Zcash server. `wallet`: the process of the watch wallet. */
export type Failing = 'bnb' | 'zcash' | 'wallet' | 'other';
export interface WatcherReport {
  atMs: number;
  scan: { height: number; complete: boolean };
  /** When a pass last came to its end: it judged every payment and did what followed. Until a process has one, its start. */
  passedAtMs: number;
  /** What the last pass was at when it failed. Null when it did not. */
  failing: Failing | null;
  /** Unix seconds: until then the contract's hourly limit is used up. */
  limitedUntil: number | null;
  holds: Record<string, Hold>;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS orders(
  order_id TEXT PRIMARY KEY, desk TEXT NOT NULL, quote_json TEXT NOT NULL, sig TEXT NOT NULL, digest TEXT NOT NULL,
  state TEXT NOT NULL, reserve_tx TEXT, locked_value TEXT, created_ms INTEGER NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS payments(
  txid TEXT NOT NULL, pool TEXT NOT NULL, idx INTEGER NOT NULL, zat TEXT NOT NULL, memo TEXT, status TEXT NOT NULL,
  height INTEGER, block_hash TEXT, orphaned INTEGER NOT NULL DEFAULT 0, used_on_chain INTEGER NOT NULL DEFAULT 0,
  class TEXT, surplus TEXT, first_seen_ms INTEGER NOT NULL, order_id TEXT REFERENCES orders(order_id),
  PRIMARY KEY(txid, pool, idx)) STRICT;
CREATE TABLE IF NOT EXISTS settlements(
  order_id TEXT PRIMARY KEY REFERENCES orders(order_id), txid TEXT, pool TEXT, idx INTEGER, height INTEGER,
  block_hash TEXT, nullifier TEXT UNIQUE, pay_key TEXT, tx_hash TEXT, on_chain INTEGER NOT NULL DEFAULT 0, paid TEXT,
  final_check TEXT, UNIQUE(txid, pool, idx)) STRICT;
CREATE TABLE IF NOT EXISTS outbox(
  id INTEGER PRIMARY KEY, role TEXT NOT NULL, order_id TEXT NOT NULL, action TEXT NOT NULL, nonce INTEGER NOT NULL,
  raw_tx TEXT NOT NULL, tx_hash TEXT NOT NULL, state TEXT NOT NULL, note TEXT, created_ms INTEGER NOT NULL) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS outbox_one_open_per_role ON outbox(role) WHERE state = 'signed';
CREATE TABLE IF NOT EXISTS replaced(
  tx_hash TEXT PRIMARY KEY, outbox_id INTEGER NOT NULL REFERENCES outbox(id), raw_tx TEXT NOT NULL, at_ms INTEGER NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS swept(order_id TEXT PRIMARY KEY REFERENCES orders(order_id), at_ms INTEGER NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS alarms(id INTEGER PRIMARY KEY, at_ms INTEGER NOT NULL, order_id TEXT, text TEXT NOT NULL) STRICT;
-- A pass reads the rows that are still open, through these, so that it does not grow with the number of finished orders.
CREATE INDEX IF NOT EXISTS orders_state ON orders(state);
CREATE INDEX IF NOT EXISTS payments_memo ON payments(lower(substr(memo,1,68)));
CREATE INDEX IF NOT EXISTS payments_no_hash ON payments(height) WHERE height IS NOT NULL AND block_hash IS NULL;
CREATE INDEX IF NOT EXISTS settlements_unread ON settlements(on_chain) WHERE paid IS NULL;
CREATE INDEX IF NOT EXISTS settlements_unchecked ON settlements(height) WHERE final_check IS NULL AND txid IS NOT NULL;
CREATE INDEX IF NOT EXISTS outbox_nonce ON outbox(role, nonce);
CREATE INDEX IF NOT EXISTS alarms_order ON alarms(order_id);
`;

type Row = Record<string, string | number | null>;
const big = (v: unknown): bigint | null => (v === null || v === undefined ? null : BigInt(v as string));

/** How long a statement waits for another process that is writing. */
const BUSY_MS = 10_000;

export class DeskDb {
  readonly sql: DatabaseSync;
  readonly #onStep: (label: string) => void;

  constructor(path: string, onStep: (label: string) => void = () => {}) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.sql = new DatabaseSync(path);
    this.#onStep = onStep;
    this.sql.exec(`PRAGMA busy_timeout=${BUSY_MS}; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;`);
    this.sql.exec(SCHEMA);
  }
  close(): void {
    this.sql.close();
  }

  write<T>(label: string, fn: () => T): T {
    this.sql.exec('BEGIN IMMEDIATE');
    let out: T;
    try {
      out = fn();
      this.sql.exec('COMMIT');
    } catch (e) {
      this.sql.exec('ROLLBACK');
      throw e;
    }
    this.#onStep(`db:${label}`);
    return out;
  }
  /**
   * Moves everything from the log file (`-wal`) into the database file and empties it, so that no older copy of a deleted
   * row is left in it. False when another process is just reading or writing: this one does not wait for it, because a
   * checkpoint that waits keeps the others from writing. Not inside write().
   */
  emptyLog(): boolean {
    this.sql.exec('PRAGMA busy_timeout=0');
    try {
      return this.#all('PRAGMA wal_checkpoint(TRUNCATE)')[0]!.busy === 0;
    } finally {
      this.sql.exec(`PRAGMA busy_timeout=${BUSY_MS}`);
    }
  }
  #all(sql: string, ...args: SQLInputValue[]): Row[] {
    return this.sql.prepare(sql).all(...args) as Row[];
  }
  #run(sql: string, ...args: SQLInputValue[]): void {
    this.sql.prepare(sql).run(...args);
  }
  /** Rows changed since this connection opened; the replay test compares it. */
  changes(): number {
    return (this.#all('SELECT total_changes() AS n')[0] as { n: number }).n;
  }

  /** Binds the file to one desk. A database used with another desk would mix nullifiers. */
  bindDesk(desk: string): void {
    const got = this.#all("SELECT value FROM meta WHERE key='desk'")[0]?.value;
    if (got === undefined) this.write('bind', () => this.#run("INSERT INTO meta VALUES('desk', ?)", desk.toLowerCase()));
    else if (got !== desk.toLowerCase()) throw new Error(`this database belongs to desk ${got}, not ${desk}`);
  }

  /** What the watcher last said about itself. cr-api reads it; the database is their only channel. */
  watcherReport(): WatcherReport | null {
    const v = this.#all("SELECT value FROM meta WHERE key='watcher'")[0]?.value;
    return v === undefined ? null : (JSON.parse(v as string) as WatcherReport);
  }
  saveWatcherReport(r: WatcherReport): void {
    this.write('watcher-report', () => this.#run("INSERT INTO meta VALUES('watcher', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", JSON.stringify(r)));
  }

  // -- orders
  /** `alongside` writes in the same transaction, so that nothing can come between the two. */
  insertOrder(signed: SignedQuote, digest: Hex, alongside: (orderId: Hex) => void = () => {}): void {
    this.write('order', () => {
      this.#run(
        "INSERT INTO orders(order_id, desk, quote_json, sig, digest, state, created_ms) VALUES(?,?,?,?,?,'QUOTED',?)",
        signed.quote.orderId, signed.desk, toJson(quoteToJson(signed.quote)), signed.signature, digest, Date.now(),
      );
      alongside(signed.quote.orderId);
    });
  }
  #order(r: Row): OrderRow {
    const quote = quoteFromJson(JSON.parse(r.quote_json as string));
    return {
      orderId: r.order_id as Hex, quote, digest: r.digest as Hex, state: r.state as OrderState,
      signed: { desk: r.desk as Hex, quote, signature: r.sig as Hex },
      reserveTx: r.reserve_tx as Hex | null, lockedValue: big(r.locked_value),
    };
  }
  order(id: Hex): OrderRow | null {
    const r = this.#all('SELECT * FROM orders WHERE order_id=?', id.toLowerCase())[0];
    return r ? this.#order(r) : null;
  }
  orders(): OrderRow[] {
    return this.#all('SELECT * FROM orders ORDER BY created_ms, order_id').map((r) => this.#order(r));
  }
  ordersIn(...states: OrderState[]): OrderRow[] {
    return this.#all(`SELECT * FROM orders WHERE state IN (${states.map(() => '?').join(',')}) ORDER BY created_ms, order_id`, ...states).map((r) => this.#order(r));
  }
  hasOrderIn(state: OrderState): boolean {
    return this.#all('SELECT 1 FROM orders WHERE state=? LIMIT 1', state).length > 0;
  }
  /** Sum of the quoted payouts by state, of the orders made at `ms` or later. */
  payoutsSince(ms: number): [OrderState, bigint][] {
    return this.#all("SELECT state, CAST(sum(CAST(json_extract(quote_json,'$.payout') AS INTEGER)) AS TEXT) AS n FROM orders WHERE created_ms>=? GROUP BY state", ms)
      .map((r) => [r.state as OrderState, BigInt(r.n as string)]);
  }
  /** Call inside write(). */
  setState(id: Hex, state: OrderState): void {
    this.#run('UPDATE orders SET state=? WHERE order_id=?', state, id);
  }
  /** Failed reservations of which it is not yet certain that they can never be on chain. */
  unsweptFailures(): Hex[] {
    return this.#all("SELECT order_id FROM orders WHERE state='RESERVE_FAILED' AND order_id NOT IN (SELECT order_id FROM swept)").map((r) => r.order_id as Hex);
  }
  setSwept(id: Hex): void {
    this.#run('INSERT OR IGNORE INTO swept VALUES(?,?)', id, Date.now());
  }
  setReserveTx(id: Hex, hash: Hex): void {
    this.#run('UPDATE orders SET reserve_tx=? WHERE order_id=?', hash, id);
  }
  setLocked(id: Hex, value: bigint): void {
    this.#run('UPDATE orders SET locked_value=? WHERE order_id=?', value.toString(), id);
  }

  // -- payments
  #payment(r: Row): PaymentRow {
    return {
      txid: r.txid as string, pool: r.pool as Pool, index: r.idx as number, zat: BigInt(r.zat as string),
      memo: r.memo as string | null, status: r.status as string, height: r.height as number | null,
      blockHash: r.block_hash as string | null, orphaned: r.orphaned === 1, usedOnChain: r.used_on_chain === 1,
      class: r.class as PaymentClass | null, surplus: big(r.surplus),
    };
  }
  payments(): PaymentRow[] {
    return this.#all('SELECT * FROM payments ORDER BY first_seen_ms, txid, idx').map((r) => this.#payment(r));
  }
  paymentsFor(orderId: Hex): PaymentRow[] {
    return this.#all('SELECT * FROM payments WHERE lower(substr(memo,1,68))=? ORDER BY first_seen_ms, txid, idx', `cr1:${orderId.slice(2)}`)
      .map((r) => this.#payment(r)).filter((p) => orderIdInMemo(p.memo) === orderId);
  }
  paymentsOf(txid: string): PaymentRow[] {
    return this.#all('SELECT * FROM payments WHERE txid=? ORDER BY first_seen_ms, txid, idx', txid).map((r) => this.#payment(r));
  }
  /** Mined ones whose block is not known by its hash yet. */
  paymentsWithoutHash(): PaymentRow[] {
    return this.#all('SELECT * FROM payments WHERE height IS NOT NULL AND block_hash IS NULL ORDER BY first_seen_ms, txid, idx').map((r) => this.#payment(r));
  }
  /** Transactions the wallet has not dropped, as far as is recorded. */
  liveTxids(): string[] {
    return this.#all("SELECT DISTINCT txid FROM payments WHERE status<>'gone'").map((r) => r.txid as string);
  }
  countPayments(status: string): number {
    return (this.#all('SELECT count(*) AS n FROM payments WHERE status=?', status)[0] as { n: number }).n;
  }
  payment(n: NoteId): PaymentRow | null {
    const r = this.#all('SELECT * FROM payments WHERE txid=? AND pool=? AND idx=?', n.txid, n.pool, n.index)[0];
    return r ? this.#payment(r) : null;
  }
  savePayment(p: PaymentRow): void {
    this.#run(
      `INSERT INTO payments(txid,pool,idx,zat,memo,status,height,block_hash,orphaned,used_on_chain,class,surplus,first_seen_ms)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(txid,pool,idx) DO UPDATE SET zat=excluded.zat, memo=excluded.memo, status=excluded.status,
         height=excluded.height, block_hash=excluded.block_hash, orphaned=excluded.orphaned,
         used_on_chain=excluded.used_on_chain, class=excluded.class, surplus=excluded.surplus`,
      p.txid, p.pool, p.index, p.zat.toString(), p.memo, p.status, p.height, p.blockHash, p.orphaned ? 1 : 0,
      p.usedOnChain ? 1 : 0, p.class, p.surplus?.toString() ?? null, Date.now(),
    );
  }

  // -- settlements
  #settlement(r: Row): SettlementRow {
    return {
      orderId: r.order_id as Hex,
      note: r.txid === null ? null : { txid: r.txid as string, pool: r.pool as Pool, index: r.idx as number },
      height: r.height as number | null, blockHash: r.block_hash as string | null, nullifier: r.nullifier as Hex | null,
      payKey: r.pay_key as Hex | null, txHash: r.tx_hash as Hex | null, onChain: r.on_chain === 1, paid: big(r.paid),
      finalCheck: r.final_check as SettlementRow['finalCheck'],
    };
  }
  settlements(): SettlementRow[] {
    return this.#all('SELECT * FROM settlements').map((r) => this.#settlement(r));
  }
  /** On chain, but what the recipient received has not been read yet. */
  unreadSettlements(): SettlementRow[] {
    return this.#all('SELECT * FROM settlements WHERE on_chain=1 AND paid IS NULL ORDER BY rowid').map((r) => this.#settlement(r));
  }
  /** Those whose payment is in this block or an older one, and was not looked up a last time. */
  uncheckedSettlements(height: number): SettlementRow[] {
    return this.#all('SELECT * FROM settlements WHERE final_check IS NULL AND txid IS NOT NULL AND height<=? ORDER BY height', height).map((r) => this.#settlement(r));
  }
  settlement(id: Hex): SettlementRow | null {
    const r = this.#all('SELECT * FROM settlements WHERE order_id=?', id)[0];
    return r ? this.#settlement(r) : null;
  }
  /** Links a note to an order. Throws if either is already linked (R-W7). Call inside write(). */
  link(s: Omit<SettlementRow, 'paid' | 'finalCheck'>): void {
    this.#run(
      'INSERT INTO settlements(order_id,txid,pool,idx,height,block_hash,nullifier,pay_key,tx_hash,on_chain) VALUES(?,?,?,?,?,?,?,?,?,?)',
      s.orderId, s.note?.txid ?? null, s.note?.pool ?? null, s.note?.index ?? null, s.height, s.blockHash, s.nullifier,
      s.payKey, s.txHash, s.onChain ? 1 : 0,
    );
    if (s.note) {
      this.#run('UPDATE payments SET order_id=? WHERE txid=? AND pool=? AND idx=?', s.orderId, s.note.txid, s.note.pool, s.note.index);
    }
  }
  unlink(id: Hex): void {
    this.#run('UPDATE payments SET order_id=NULL WHERE order_id=?', id);
    this.#run('DELETE FROM settlements WHERE order_id=?', id);
  }
  /** The hash that was mined, when it is not the one that was sent first. */
  setSettleTx(id: Hex, hash: Hex): void {
    this.#run('UPDATE settlements SET tx_hash=? WHERE order_id=?', hash, id);
  }
  settledOnChain(id: Hex): void {
    this.#run('UPDATE settlements SET on_chain=1 WHERE order_id=?', id);
  }
  setPaid(id: Hex, paid: bigint): void {
    this.#run('UPDATE settlements SET paid=? WHERE order_id=?', paid.toString(), id);
  }
  setFinalCheck(id: Hex, result: 'final' | 'reorged_after_settle'): void {
    this.#run('UPDATE settlements SET final_check=? WHERE order_id=?', result, id);
  }

  // -- outbox
  #outbox(r: Row): OutboxRow {
    return {
      id: r.id as number, role: r.role as Role, orderId: r.order_id as Hex, action: r.action as Action,
      nonce: r.nonce as number, raw: r.raw_tx as Hex, hash: r.tx_hash as Hex, state: r.state as OutboxState, note: r.note as string | null,
      createdMs: r.created_ms as number,
    };
  }
  outbox(role?: Role): OutboxRow[] {
    return this.#all('SELECT * FROM outbox ORDER BY id').map((r) => this.#outbox(r)).filter((r) => !role || r.role === role);
  }
  openOutbox(role: Role): OutboxRow | null {
    const r = this.#all("SELECT * FROM outbox WHERE role=? AND state='signed'", role)[0];
    return r ? this.#outbox(r) : null;
  }
  /** The first nonce that no finished transaction of ours has used, as far as our own records say. */
  nonceAfterOurs(role: Role): number {
    const r = this.#all("SELECT nonce FROM outbox WHERE role=? AND ((state='done' AND note IS NULL) OR state='failed') ORDER BY nonce DESC LIMIT 1", role)[0];
    return r ? (r.nonce as number) + 1 : 0;
  }
  /** Bytes with this nonce that were given up. */
  abandonedWith(role: Role, nonce: number): Hex[] {
    return this.#all("SELECT raw_tx FROM outbox WHERE role=? AND nonce=? AND state='abandoned'", role, nonce).map((r) => r.raw_tx as Hex);
  }
  addOutbox(r: Omit<OutboxRow, 'id' | 'state' | 'note' | 'createdMs'>): void {
    this.#run(
      "INSERT INTO outbox(role,order_id,action,nonce,raw_tx,tx_hash,state,created_ms) VALUES(?,?,?,?,?,?,'signed',?)",
      r.role, r.orderId, r.action, r.nonce, r.raw, r.hash, Date.now(),
    );
  }
  /** `r` holds the bytes that count now: the ones that were mined, if any were. */
  closeOutbox(r: Pick<OutboxRow, 'id' | 'raw' | 'hash'>, state: Exclude<OutboxState, 'signed'>, note: string | null = null): void {
    this.#run('UPDATE outbox SET state=?, note=?, raw_tx=?, tx_hash=? WHERE id=?', state, note, r.raw, r.hash, r.id);
  }
  /** Puts dearer bytes in the place of the ones `r` has. Call inside write(). */
  replaceOutbox(r: OutboxRow, raw: Hex, hash: Hex): void {
    this.#run('INSERT INTO replaced(tx_hash, outbox_id, raw_tx, at_ms) VALUES(?,?,?,?)', r.hash, r.id, r.raw, Date.now());
    this.#run('UPDATE outbox SET raw_tx=?, tx_hash=? WHERE id=?', raw, hash, r.id);
  }
  /** Newest first. */
  replaced(id: number): Replaced[] {
    return this.#all('SELECT * FROM replaced WHERE outbox_id=? ORDER BY rowid DESC', id).map((r) => ({ raw: r.raw_tx as Hex, hash: r.tx_hash as Hex, atMs: r.at_ms as number }));
  }

  alarm(orderId: Hex | null, text: string): void {
    this.#run('INSERT INTO alarms(at_ms, order_id, text) VALUES(?,?,?)', Date.now(), orderId, text);
  }
  /** The same alarm for the same order is recorded once. */
  alarmOnce(orderId: Hex, text: string): boolean {
    if (this.#all('SELECT 1 FROM alarms WHERE order_id=? AND text=? LIMIT 1', orderId, text).length) return false;
    this.write('alarm', () => this.alarm(orderId, text));
    return true;
  }
  alarms(): { at_ms: number; order_id: string | null; text: string }[] {
    return this.#all('SELECT at_ms, order_id, text FROM alarms ORDER BY id') as never;
  }
}
