// cr-payer: DESIGN-G2 sections 5.1, 6.3 and 7.5. Holds the payer wallet and pays the orders cr-api hands it.
//
// It does not trust cr-api: a job must pay the desk's own Zcash address, a limited amount, with the memo of its order,
// and only so many are taken per hour. A job is written down before it is answered, paid in the background, and paid
// at most once (zcash/payer.ts). No call here waits for a payment.
import { DatabaseSync } from 'node:sqlite';
import type { Hex } from 'viem';
import { TAKER_LIMITS } from '../core/constants.ts';
import type { Log } from '../core/loop.ts';
import { memoFor } from '../core/quote.ts';
import { errorText } from '../core/util.ts';
import type { PaymentRequest } from '../desk/taker.ts';
import type { Payer, PayResult, PayingWallet } from '../zcash/payer.ts';
import { type FreeNote, freeNotes } from '../zcash/zwallet.ts';

/** The most one demo payment sends, its fee, and with both the least a note must hold to pay one. */
export const MAX_JOB_ZAT = 60_000n;
export const FEE_ZAT = 2_000;
export const USABLE_NOTE = Number(MAX_JOB_ZAT) + FEE_ZAT;
export const MAX_JOBS_PER_HOUR = 30;
/** 7.5: keep eight notes; make new ones when fewer than five can pay. */
export const SPLIT_INTO = 8;
export const SPLIT_BELOW = 5;
/** Left out of the split for its own fee, which grows with the number of small notes it takes in. */
const SPLIT_FEE_ROOM = 100_000;
const SPLIT_RETRY_MS = 10 * 60_000;
/** The whole list is read on every new block, and so often in between. */
const LIST_EVERY_MS = 5_000;

/** `unknown` is not an end: it is asked again, because a later look at the chain can know more. */
export type JobState = 'accepted' | 'sent' | 'unknown' | 'mined' | 'not_paid';
export interface Job {
  orderId: Hex;
  state: JobState;
  txid: string | null;
  /** Why it was not paid, or why that is not known. */
  why: string | null;
  acceptedAt: number;
}
export interface JobRequest {
  orderId: Hex;
  to: string;
  zat: string;
  memo: string;
  payByHeight: number;
}
export type Accepted = { kind: 'new' | 'known'; job: Job } | { kind: 'refused' | 'conflict' | 'too-many' | 'not-ready'; why: string };
export interface PayerHealth {
  scan: { height: number; complete: boolean };
  /** Notes that can pay a demo run now, and everything that can be spent. */
  notes: number;
  spendable: number;
  /** Jobs that still have to be sent or mined. */
  open: number;
  splitting: boolean;
  /** cr-api may ask for a split: there are too few notes, and splitting can make more. */
  needsSplit: boolean;
}

export interface PayerWallet extends PayingWallet {
  split(to: string, zat: bigint, parts: number): Promise<string>;
}
export interface PayerServiceDeps {
  /** The payer's database; the job table lives beside the attempts. */
  db: string;
  payer: Pick<Payer, 'pay'>;
  wallet: PayerWallet;
  /** The payer's own address, and the only one it ever pays. */
  own: string;
  payTo: string;
  log: Log;
  now?: () => number;
  /** How long to wait before an `unknown` or a failed attempt to pay is looked at again. */
  retryMs?: number;
}

interface Row {
  order_id: Hex; pay_to: string; zat: string; memo: string; pay_by: number; state: JobState; txid: string | null; why: string | null; accepted_ms: number;
}
const toJob = (r: Row): Job => ({ orderId: r.order_id, state: r.state, txid: r.txid, why: r.why, acceptedAt: r.accepted_ms });

export class PayerService {
  readonly #d: PayerServiceDeps;
  readonly #sql: DatabaseSync;
  readonly #now: () => number;
  /** Orders that are being worked on in this process. */
  readonly #working = new Map<Hex, Promise<void>>();
  readonly #notBefore = new Map<Hex, number>();
  #split: { txid: string | null; at: number } | null = null;
  #splitNotBefore = 0;
  #notes: FreeNote[] = [];
  #listed = { height: -1, at: 0 };
  #stopped = false;

  constructor(d: PayerServiceDeps) {
    this.#d = d;
    this.#now = d.now ?? Date.now;
    this.#sql = new DatabaseSync(d.db);
    this.#sql.exec(`PRAGMA busy_timeout=10000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS jobs(order_id TEXT PRIMARY KEY, pay_to TEXT NOT NULL, zat TEXT NOT NULL, memo TEXT NOT NULL, pay_by INTEGER NOT NULL,
        state TEXT NOT NULL, txid TEXT, why TEXT, accepted_ms INTEGER NOT NULL) STRICT;`);
  }
  /** Ends the work on jobs; what is open goes on in the next process. */
  stop(): void {
    this.#stopped = true;
  }
  close(): void {
    this.stop();
    this.#sql.close();
  }

  #row(orderId: string): Row | null {
    return (this.#sql.prepare('SELECT * FROM jobs WHERE order_id=?').get(orderId) as unknown as Row | undefined) ?? null;
  }
  #open(): Row[] {
    return this.#sql.prepare("SELECT * FROM jobs WHERE state NOT IN ('mined','not_paid') ORDER BY accepted_ms, rowid").all() as unknown as Row[];
  }
  job(orderId: string): Job | null {
    const r = this.#row(orderId.toLowerCase());
    return r && toJob(r);
  }

  /** Why this job is not one the desk's own service would send, or null. */
  #wrong(j: JobRequest): string | null {
    if (typeof j !== 'object' || j === null) return 'not a job';
    if (typeof j.orderId !== 'string' || !/^0x[0-9a-f]{64}$/.test(j.orderId)) return 'not an order id';
    if (j.to !== this.#d.payTo) return 'another address than the one of the desk';
    if (typeof j.zat !== 'string' || !/^[1-9]\d{0,9}$/.test(j.zat) || BigInt(j.zat) > MAX_JOB_ZAT) return `the amount is not between 1 and ${MAX_JOB_ZAT} zatoshi`;
    if (j.memo !== memoFor(j.orderId)) return 'the memo does not name this order';
    if (!Number.isSafeInteger(j.payByHeight) || j.payByHeight < 1) return 'the last height is not a height';
    return null;
  }

  /** Writes the job down; `tick` pays it. The same job again gives the same answer. */
  accept(j: JobRequest): Accepted {
    const why = this.#wrong(j);
    if (why) return { kind: 'refused', why };
    const old = this.#row(j.orderId);
    if (old) {
      const same = old.pay_to === j.to && old.zat === j.zat && old.memo === j.memo && old.pay_by === j.payByHeight;
      return same ? { kind: 'known', job: toJob(old) } : { kind: 'conflict', why: 'this order was already sent with other terms' };
    }
    const { height, complete } = this.#d.wallet.scan;
    // A window that never ends would let a payment hang about for ever. Without a scan nobody knows how long it is.
    if (!complete) return { kind: 'not-ready', why: 'the wallet is being scanned; try again' };
    if (j.payByHeight > height + TAKER_LIMITS.maxPayWindow + TAKER_LIMITS.serverLag) return { kind: 'refused', why: 'the last height is too far away' };
    const now = this.#now();
    const { n } = this.#sql.prepare('SELECT count(*) AS n FROM jobs WHERE accepted_ms > ?').get(now - 3_600_000) as { n: number };
    if (n >= MAX_JOBS_PER_HOUR) return { kind: 'too-many', why: `${MAX_JOBS_PER_HOUR} payments were accepted in the last hour` };
    this.#sql.prepare("INSERT INTO jobs VALUES(?,?,?,?,?,'accepted',NULL,NULL,?)").run(j.orderId, j.to, j.zat, j.memo, j.payByHeight, now);
    this.#d.log('job-accepted', { orderId: j.orderId });
    return { kind: 'new', job: this.job(j.orderId)! };
  }

  /** One look: starts what is open and not being worked on, and follows a split. Waits for no payment. */
  async tick(): Promise<void> {
    if (this.#stopped) return;
    for (const r of this.#open()) {
      if (this.#working.has(r.order_id) || this.#now() < (this.#notBefore.get(r.order_id) ?? 0)) continue;
      const work = this.#work(r)
        .catch((e) => {
          this.#notBefore.set(r.order_id, this.#now() + (this.#d.retryMs ?? 30_000));
          this.#d.log('job-interrupted', { orderId: r.order_id, error: errorText(e) });
        })
        .finally(() => this.#working.delete(r.order_id));
      this.#working.set(r.order_id, work);
    }
    const { height, complete } = this.#d.wallet.scan;
    if (!complete || (height === this.#listed.height && this.#now() - this.#listed.at < LIST_EVERY_MS)) return;
    this.#listed = { height, at: this.#now() };
    const list = await this.#d.wallet.list();
    this.#notes = freeNotes(list);
    if (this.#split?.txid) {
      const t = list.find((x) => x.txid === this.#split!.txid);
      if (t?.status === 'confirmed' || (t?.status === 'failed' && (t.expiry_height ?? 0) < height)) {
        this.#d.log('split-ended', { txid: t.txid, status: t.status });
        this.#split = null;
      }
    }
    if (this.#split && this.#now() - this.#split.at > 30 * 60_000) this.#split = null; // a stuck split must not close the desk
  }
  /** For tests and an orderly end. */
  async settled(): Promise<void> {
    await Promise.all(this.#working.values());
  }

  async #work(r: Row): Promise<void> {
    const request: PaymentRequest = { orderId: r.order_id, to: r.pay_to, zat: BigInt(r.zat), memo: r.memo, payByHeight: r.pay_by };
    // First until it is with the network, so that the visitor sees it; then until it is mined.
    const sent = await this.#d.payer.pay(request, false);
    this.#record(r.order_id, sent);
    if (sent.kind === 'paid' && !sent.mined) this.#record(r.order_id, await this.#d.payer.pay(request));
  }
  #record(orderId: Hex, p: PayResult): void {
    if (this.#stopped || p.kind === 'pending') return;
    const state: JobState = p.kind === 'paid' ? (p.mined ? 'mined' : 'sent') : p.kind;
    this.#sql.prepare('UPDATE jobs SET state=?, txid=?, why=? WHERE order_id=?').run(state, 'txid' in p ? p.txid : null, 'why' in p ? p.why : null, orderId);
    if (state === 'unknown') this.#notBefore.set(orderId, this.#now() + (this.#d.retryMs ?? 30_000));
    this.#d.log('job', { orderId, state, ...('txid' in p && { txid: p.txid }) });
  }

  // -- Notes (7.5) ----------------------------------------------------------------------------------------------

  #usable = () => this.#notes.filter((n) => n.zat >= USABLE_NOTE).length;
  #spendable = () => this.#notes.reduce((sum, n) => sum + n.zat, 0);
  /** How many notes a split could make now. */
  #parts = () => Math.min(SPLIT_INTO, Math.floor((this.#spendable() - SPLIT_FEE_ROOM) / USABLE_NOTE));

  health(): PayerHealth {
    const usable = this.#usable();
    const { height, complete } = this.#d.wallet.scan;
    return {
      scan: { height, complete }, notes: usable, spendable: this.#spendable(), open: this.#open().filter((r) => r.state !== 'unknown').length, splitting: this.#split !== null,
      needsSplit: complete && this.#split === null && usable < SPLIT_BELOW && this.#parts() > usable && this.#now() >= this.#splitNotBefore,
    };
  }
  /**
   * One transaction to the payer's own address with equal outputs. cr-api asks for it when no run needs the wallet; new
   * runs wait until it is confirmed. False when there is nothing to do or a payment is open.
   */
  async split(): Promise<boolean> {
    const h = this.health();
    if (!h.needsSplit || h.open > 0 || this.#stopped) return false;
    const parts = this.#parts();
    const each = Math.floor((this.#spendable() - SPLIT_FEE_ROOM) / parts);
    const split = { txid: null as string | null, at: this.#now() };
    this.#split = split;
    this.#splitNotBefore = split.at + SPLIT_RETRY_MS;
    try {
      split.txid = await this.#d.wallet.split(this.#d.own, BigInt(each), parts);
      this.#d.log('split-sent', { txid: split.txid, parts });
      return true;
    } catch (e) {
      // It pays only ourselves, so a second one after a lost answer costs a fee and nothing else.
      this.#split = null;
      this.#d.log('split-failed', { error: errorText(e) });
      return false;
    }
  }
}
