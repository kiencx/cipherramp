// Pays an order at most once, whatever fails on the way (review item R3) and however many callers ask for it.
//
// The dangers: a server accepts a transaction, the answer is lost, the wallet marks the payment `failed`, and a
// simple retry pays twice; or two calls for one order each find nothing paid and both pay. So the payer
//   1. handles an order under a lock that holds across processes sharing the database, and ends with its process;
//   2. writes down the signed transaction and only then sends it. After a crash or a try that failed it sends the same
//      one again, which cannot pay twice: once per block, while the server answers and the pay window is long enough. A
//      crash between signing and writing loses nothing: the wallet keeps what it signed, and it is found by its memo;
//   3. never pays an order again while an earlier transaction for it can still be mined: it looks the order's memo
//      up in the wallet and the txid up on the server, waits until every block up to the transaction's expiry
//      height has been scanned, and looks again;
//   4. gives up rather than pay when fewer than `minWindow` blocks are left before the quote's last height;
//   5. says `unknown` instead of waiting for ever when it cannot find out, also when the wallet is not fully scanned
//      and this database knows of no payment: the wallet may know of one;
//   6. signs and sends one payment at a time, so that two orders never compete for one note.
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { TAKER_LIMITS } from '../core/constants.ts';
import { memoFor } from '../core/quote.ts';
import type { PaymentRequest } from '../desk/taker.ts';
import { errorText, sleep } from '../core/util.ts';
import type { Scan, WalletTx, ZcashServer } from './types.ts';
import { type Built, SendError } from './zwallet.ts';

export interface PayingWallet {
  readonly scan: Scan;
  list(): Promise<WalletTx[]>;
  build(to: string, zat: bigint, memo: string): Promise<Built>;
  /** Sends what `build` signed, or sends it again after a try that failed. */
  broadcast(txid: string): Promise<void>;
}
export type PayResult =
  | { kind: 'paid'; txid: string; attempts: number; mined: boolean }
  /** Certain: no transaction for this order can be mined any more, and none was. */
  | { kind: 'not_paid'; why: string; attempts: number }
  /**
   * `txid`, or with null a payment nobody could look for, may have been mined or may still be, and there is no way to
   * tell now. Never pay again on this answer; a later call may know more.
   */
  | { kind: 'unknown'; why: string; txid: string | null; attempts: number }
  /** The time of this call is over and nothing is decided. Call again with the same request. */
  | { kind: 'pending'; txid: string | null; attempts: number };

interface Attempt {
  txid: string;
  /** Last height it can be mined at; 0: it never expires. Null only in rows written before the height was always known. */
  expiry: number | null;
}
type Fate = 'mined' | 'alive' | 'dead' | 'unanswered';
/** With the server's height, or null when it did not answer. */
type Look = { fate: Fate; tip: number | null };
type Say = (event: string, data?: Record<string, unknown>) => void;
export interface PayerOptions {
  minWindow?: number;
  pollMs?: number;
  /** How long the scan may stand still, or the server stay silent, before the call ends. Blocks can be minutes apart. */
  stallMs?: number;
  /** Test hook: called after each database write and each broadcast. */
  onStep?: (label: string) => void;
  log?: (event: string, data: Record<string, unknown>) => void;
}

/** Longest life zingolib gives a transaction, for the case that its expiry height is unknown. */
const MAX_EXPIRY_DELTA = 120;
const SQLITE_BUSY = 5;
const ORDER_ID = /^0x[0-9a-f]{64}$/;

export class Payer {
  readonly #path: string;
  readonly #sql: DatabaseSync;
  readonly #wallet: PayingWallet;
  readonly #server: Pick<ZcashServer, 'txHeight' | 'latest'>;
  readonly #o: Required<PayerOptions>;
  /** The last call for each order in this process. */
  readonly #turns = new Map<string, Promise<unknown>>();
  /** The payment that is being signed or sent, whatever its order. */
  #sending: Promise<unknown> | null = null;
  /** The height at which a transaction was last sent, or was tried to be. Kept between calls: a short one may be repeated often. */
  readonly #sentAt = new Map<string, number>();

  constructor(dbPath: string, wallet: PayingWallet, server: Pick<ZcashServer, 'txHeight' | 'latest'>, o: PayerOptions = {}) {
    if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
    this.#path = dbPath;
    this.#sql = new DatabaseSync(dbPath);
    // The timeout comes first: another process may be opening the same new file.
    this.#sql.exec(`PRAGMA busy_timeout=10000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS requests(order_id TEXT PRIMARY KEY, pay_to TEXT NOT NULL, zat TEXT NOT NULL, memo TEXT NOT NULL,
        pay_by INTEGER NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS attempts(txid TEXT PRIMARY KEY, memo TEXT NOT NULL, expiry INTEGER, at_ms INTEGER NOT NULL) STRICT;`);
    this.#wallet = wallet;
    this.#server = server;
    this.#o = {
      minWindow: o.minWindow ?? TAKER_LIMITS.minPayWindow, pollMs: o.pollMs ?? 1000, stallMs: o.stallMs ?? 15 * 60_000,
      onStep: o.onStep ?? (() => {}), log: o.log ?? (() => {}),
    };
  }
  close(): void {
    this.#sql.close();
  }

  // -- Records --------------------------------------------------------------------------------------------------

  attempts(memo: string): Attempt[] {
    return this.#sql.prepare('SELECT txid, expiry FROM attempts WHERE memo=? ORDER BY at_ms').all(memo) as unknown as Attempt[];
  }
  #remember(r: PaymentRequest): void {
    const { changes } = this.#sql.prepare('INSERT OR IGNORE INTO requests VALUES(?,?,?,?,?)').run(r.orderId, r.to, r.zat.toString(), r.memo, r.payByHeight);
    if (changes) return this.#o.onStep('db:request');
    const old = this.#sql.prepare('SELECT * FROM requests WHERE order_id=?').get(r.orderId)!;
    if (old.pay_to !== r.to || old.zat !== r.zat.toString() || old.memo !== r.memo || old.pay_by !== r.payByHeight) {
      throw new Error('this order was already requested with other terms');
    }
  }
  #record(memo: string, a: { txid: string; expiry: number }): void {
    const { changes } = this.#sql
      .prepare('INSERT INTO attempts VALUES(?,?,?,?) ON CONFLICT(txid) DO UPDATE SET expiry=excluded.expiry WHERE attempts.expiry IS NULL')
      .run(a.txid, memo, a.expiry, Date.now());
    if (changes) this.#o.onStep('db:attempt');
  }

  // -- One call per order at a time -----------------------------------------------------------------------------

  /**
   * Pays `r`, or finds the payment an earlier call made. With `untilMined` false it returns once the transaction
   * is with the network. Call it again after a crash with the same request. A call for an order that is being paid
   * waits for the other one and then answers from what that one did.
   *
   * The answer can take as long as a transaction can live, an hour or more. A caller that cannot wait gives `waitMs`
   * and gets `pending` once that is over.
   */
  async pay(request: PaymentRequest, untilMined = true, waitMs = Infinity): Promise<PayResult> {
    const r = { ...request, orderId: request.orderId.toLowerCase() as typeof request.orderId };
    if (!ORDER_ID.test(r.orderId)) throw new Error('not an order id'); // it names a file below
    // The desk goes by the memo, and so does everything below.
    if (r.memo !== memoFor(r.orderId)) throw new Error('the memo names another order');
    this.#remember(r);
    const until = Date.now() + waitMs;
    const before = this.#turns.get(r.orderId) ?? Promise.resolve();
    const run = before.then(async () => {
      const unlock = await this.#lock(r.orderId, until);
      if (!unlock) return this.#pending(r);
      try {
        const result = await this.#payAlone(r, untilMined, until);
        if (result.kind === 'not_paid' || (result.kind === 'paid' && result.mined)) for (const a of this.attempts(r.memo)) this.#sentAt.delete(a.txid);
        return result;
      } finally {
        unlock();
      }
    });
    const turn = run.catch(() => {});
    this.#turns.set(r.orderId, turn);
    void turn.then(() => this.#turns.get(r.orderId) === turn && this.#turns.delete(r.orderId));
    if (waitMs === Infinity) return run;
    // Also when the wallet or an earlier call hangs. What is under way goes on, still alone with this order.
    let timer: NodeJS.Timeout;
    const over = new Promise<PayResult>((resolve) => (timer = setTimeout(() => resolve(this.#pending(r)), waitMs)));
    return Promise.race([run, over]).finally(() => clearTimeout(timer));
  }
  #pending(r: PaymentRequest): PayResult {
    const attempts = this.attempts(r.memo);
    return { kind: 'pending', txid: attempts.at(-1)?.txid ?? null, attempts: attempts.length };
  }

  /**
   * An exclusive SQLite transaction on an empty file of the order's own. The operating system drops it when the
   * process ends in any way, so there is no lease that could run out while its holder is only slow. Null when another
   * process still holds it at `until`.
   */
  async #lock(orderId: string, until: number): Promise<(() => void) | null> {
    if (this.#path === ':memory:') return () => {};
    const folder = `${this.#path}.locks`;
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const file = new DatabaseSync(join(folder, orderId));
    try {
      file.exec('PRAGMA busy_timeout=0');
      for (let said = false; ; said = true) {
        try {
          file.exec('BEGIN EXCLUSIVE');
          return () => file.close();
        } catch (e) {
          if ((e as { errcode?: number }).errcode !== SQLITE_BUSY) throw e;
        }
        if (Date.now() >= until) {
          file.close();
          return null;
        }
        if (!said) this.#o.log('waiting-for-another-payer', { orderId });
        await sleep(this.#o.pollMs);
      }
    } catch (e) {
      file.close();
      throw e;
    }
  }

  // -- Paying ---------------------------------------------------------------------------------------------------

  async #payAlone(r: PaymentRequest, untilMined: boolean, until: number): Promise<PayResult> {
    const { minWindow, pollMs, stallMs } = this.#o;
    let blockedUntil = 0; // the wallet had no spendable note; try again on the next block
    let said = '';
    const say: Say = (event, data = {}) => {
      const key = event + JSON.stringify(data);
      if (key !== said) this.#o.log(event, { orderId: r.orderId, ...data });
      said = key;
    };
    const unknown = (why: string, attempts: Attempt[]): PayResult => ({ kind: 'unknown', why, txid: attempts.at(-1)?.txid ?? null, attempts: attempts.length });
    let scanned = { height: -1, at: Date.now() };
    let silentSince: number | null = null;

    for (let first = true; ; first = false) {
      if (!first) {
        if (Date.now() >= until) return this.#pending(r);
        await sleep(pollMs);
      }
      // Take the scan first: the list is then at least as new.
      const { height, complete } = this.#wallet.scan;
      if (complete && height !== scanned.height) scanned = { height, at: Date.now() };
      const stalled = Date.now() - scanned.at > stallMs;
      if (!complete && !stalled) continue;
      const inWallet = (await this.#wallet.list()).filter((t) => t.sent?.some((n) => n.memo === r.memo && BigInt(n.zat) === r.zat));
      // A transaction of unknown expiry was made at this height at the latest.
      const known = Math.max(height, scanned.height);
      for (const t of inWallet) this.#record(r.memo, { txid: t.txid, expiry: t.expiry_height ?? known + MAX_EXPIRY_DELTA });
      const attempts = this.attempts(r.memo);
      const status = new Map(inWallet.map((t) => [t.txid, t.status]));

      const mined = attempts.find((a) => status.get(a.txid) === 'confirmed');
      if (mined) return { kind: 'paid', txid: mined.txid, attempts: attempts.length, mined: true };
      // With no attempt on record too: this database may be new, and the wallet not yet at the block of an old payment.
      if (stalled) return unknown('the wallet has not scanned a new block for a long time', attempts);
      const onItsWay = attempts.find((a) => ['mempool', 'transmitted'].includes(status.get(a.txid) ?? '') && !this.#expired(a, height));
      if (onItsWay) {
        if (!untilMined) return { kind: 'paid', txid: onItsWay.txid, attempts: attempts.length, mined: false };
        if (onItsWay.expiry === 0 && height > r.payByHeight) return unknown('the payment never expires and is not mined yet', attempts);
        say('waiting-to-be-mined', { txid: onItsWay.txid });
        continue;
      }

      // Every attempt so far failed, was signed but perhaps not sent, or is unknown to this wallet. Each must be dead
      // before another one is made. The server may also know one as mined that the wallet does not, or not any more.
      const looks = new Map<string, Look>();
      for (const a of attempts) looks.set(a.txid, await this.#look(a, height));
      const fate = (a: Attempt) => looks.get(a.txid)!.fate;
      const landed = attempts.find((a) => fate(a) === 'mined');
      if (landed) return { kind: 'paid', txid: landed.txid, attempts: attempts.length, mined: true };
      const alive = attempts.filter((a) => fate(a) !== 'dead');
      if (alive.some((a) => fate(a) === 'unanswered')) {
        silentSince ??= Date.now();
        if (Date.now() - silentSince > stallMs) return unknown('the server has not answered for a long time', alive);
      } else silentSince = null;

      const left = r.payByHeight - height;
      if (alive.length) {
        const only = alive[0]!;
        // After an outage the server is ahead of the scan, and its height is the one that counts.
        const tip = Math.max(height, looks.get(only.txid)!.tip ?? 0);
        // Signed, and as far as the wallet knows not with the network. The same transaction cannot pay twice.
        const unsent = alive.length === 1 && ['calculated', 'failed'].includes(status.get(only.txid) ?? '');
        const inTime = unsent && r.payByHeight - tip >= minWindow && (only.expiry === 0 || tip < only.expiry!);
        if (inTime && fate(only) === 'alive' && tip > (this.#sentAt.get(only.txid) ?? -1)) {
          if (this.#sending) {
            await this.#sending; // then everything must be looked at again
            continue;
          }
          await this.#alone(() => this.#broadcast(only.txid, tip, say));
        } else if (alive.some((a) => !a.expiry) && left < 0) {
          return unknown('the transaction never expires, or its expiry height is not known, so it can still be mined', alive);
        } else say(inTime ? 'waiting-to-send-again' : 'waiting-for-expiry', { txid: alive.at(-1)!.txid });
        continue;
      }
      if (left < minWindow) return { kind: 'not_paid', why: `only ${left} blocks are left before the quote's last height`, attempts: attempts.length };
      if (height < blockedUntil) continue;

      if (this.#sending) {
        await this.#sending; // then everything must be looked at again
        continue;
      }
      await this.#alone(async () => {
        try {
          const built = await this.#wallet.build(r.to, r.zat, r.memo);
          this.#record(r.memo, { txid: built.txid, expiry: built.expiryHeight ?? height + MAX_EXPIRY_DELTA });
          await this.#broadcast(built.txid, height, say);
        } catch (e) {
          if (!(e instanceof SendError)) throw e;
          // Building sends nothing. The usual cause is that all funds wait for the change of another payment.
          say('cannot-build', { error: errorText(e) });
          blockedUntil = height + 1;
        }
      });
    }
  }

  /** Only while nothing else is signed or sent, tested in the same turn of the event loop. */
  async #alone(job: () => Promise<void>): Promise<void> {
    const run = job();
    const turn = run.catch(() => {}).then(() => void (this.#sending = null));
    this.#sending = turn;
    await turn;
    return run;
  }

  async #broadcast(txid: string, height: number, say: Say): Promise<void> {
    this.#sentAt.set(txid, height);
    try {
      await this.#wallet.broadcast(txid);
      say('sent', { txid });
    } catch (e) {
      if (!(e instanceof SendError)) throw e;
      say('send-outcome-unknown', { txid, error: errorText(e) });
    }
    this.#o.onStep('broadcast');
  }

  #expired(a: Attempt, scanned: number): boolean {
    return a.expiry !== null && a.expiry !== 0 && scanned > a.expiry;
  }
  /** `dead` only when it is certain: every block it could be in is scanned, and a server that has them all does not know it. */
  async #look(a: Attempt, scanned: number): Promise<Look> {
    try {
      const { height: tip } = await this.#server.latest(); // before the question, so that the answer is at least as new
      if ((await this.#server.txHeight(a.txid)) !== null) return { fate: 'mined', tip };
      return { fate: this.#expired(a, scanned) && this.#expired(a, tip) ? 'dead' : 'alive', tip };
    } catch {
      return { fate: 'unanswered', tip: null };
    }
  }
}
