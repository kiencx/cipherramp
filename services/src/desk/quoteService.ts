// Quote service and reserver: DESIGN sections 3, 4.7 and 6. Holds the reserver and quote-signer keys.
import { type Address, type Hex, isAddress, isAddressEqual, type LocalAccount, zeroAddress } from 'viem';
import type { Call, DeskChain, DeskInfo } from '../bsc/chain.ts';
import { decryptSoon, type Fhe } from '../bsc/fhe.ts';
import { QUOTE_DEFAULTS, ZERO_HANDLE } from '../core/constants.ts';
import { memoFor, payoutFor, type Quote, quoteDigest, random32, type SignedQuote, signQuote } from '../core/quote.ts';
import { errorText, sleep, waitFor } from '../core/util.ts';
import type { ZcashServer } from '../zcash/types.ts';
import type { DeskDb, OrderState } from './db.ts';
import { Outbox } from './outbox.ts';

export interface QuoteRequest {
  zatoshi: bigint;
  recipient: Address;
  checker: Address;
  wantsGas: boolean;
  payWindowBlocks?: number;
  lockSeconds?: number;
}
export interface QuoteServiceDeps {
  db: DeskDb;
  chain: DeskChain;
  server: Pick<ZcashServer, 'latest'>;
  fhe: Fhe;
  reserver: LocalAccount;
  quoteSigner: LocalAccount;
  payTo: string;
  usdMicrosPerZec?: bigint;
  onStep?: (label: string) => void;
  rebroadcastMs?: number;
  replaceAfterMs?: number;
  lostAfterMs?: number;
  /** H3: how long one reservation may hold up the others. */
  parkAfterMs?: number;
  pollMs?: number;
  /** How long one `reserve` call waits for its turn and its transaction. The taker needs 20 of the 30 minutes of a lock. */
  reserveTimeoutMs?: number;
  decryptTimeoutMs?: number;
  log?: (event: string, data?: Record<string, unknown>) => void;
}

/** The request itself is the problem: asking again cannot help. */
export class QuoteRefused extends Error {
  readonly blocked: boolean;
  constructor(message: string, blocked = false) {
    super(message);
    this.blocked = blocked;
  }
}

/** Why the desk makes no order for these addresses, or null. The contract refuses some of them, the others would pay the desk itself. */
export function unfit(info: DeskInfo, desk: Address, recipient: Address, checker: Address): string | null {
  if ([info.owner, info.reserver, info.settler, info.quoteSigner, desk, info.token].some((a) => isAddressEqual(a, recipient))) return 'the recipient is one of the desk addresses';
  return isAddressEqual(checker, info.token) ? 'the checker is the token' : null;
}

export class QuoteService {
  readonly #d: QuoteServiceDeps;
  readonly #outbox: Outbox;
  readonly #rate: bigint;

  private constructor(d: QuoteServiceDeps) {
    this.#d = d;
    this.#rate = d.usdMicrosPerZec ?? QUOTE_DEFAULTS.usdMicrosPerZec;
    this.#outbox = new Outbox({
      db: d.db, chain: d.chain, role: 'reserver', account: d.reserver,
      onMined: (row) => d.log?.('reserve-mined', { orderId: row.orderId, tx: row.hash }),
      ...(d.onStep && { onStep: d.onStep }), ...(d.rebroadcastMs !== undefined && { rebroadcastMs: d.rebroadcastMs }),
      ...(d.replaceAfterMs !== undefined && { replaceAfterMs: d.replaceAfterMs }), ...(d.lostAfterMs !== undefined && { lostAfterMs: d.lostAfterMs }),
      parkAfterMs: d.parkAfterMs ?? 10 * 60_000,
    });
  }
  static async start(d: QuoteServiceDeps): Promise<QuoteService> {
    const info = await d.chain.info();
    if (!isAddressEqual(info.reserver, d.reserver.address)) throw new Error('this key is not the desk reserver');
    if (!isAddressEqual(info.quoteSigner, d.quoteSigner.address)) throw new Error('this key is not the desk quote signer');
    d.db.bindDesk(d.chain.desk);
    return new QuoteService(d);
  }

  /** The first encryption of a process loads Zama's public key, which can take half a minute. Call this at start. */
  async warmUp(): Promise<void> {
    await this.#d.fhe.encrypt(1n, this.#d.chain.desk);
  }

  /** Smallest zatoshi amount whose payout is at least `payout`. */
  zatoshiFor(payout: bigint): bigint {
    return (payout * 100_000_000n + this.#rate - 1n) / this.#rate;
  }

  /** `alongside` runs in the database transaction that stores the order. */
  async quote(r: QuoteRequest, alongside?: (orderId: Hex) => void): Promise<SignedQuote> {
    const { chain, db, server, payTo, quoteSigner } = this.#d;
    for (const a of [r.recipient, r.checker]) {
      if (!isAddress(a, { strict: false }) || isAddressEqual(a, zeroAddress)) throw new QuoteRefused('recipient and checker must be real addresses');
    }
    const [info, tip, now] = await Promise.all([chain.info(), server.latest(), chain.latestTimestamp()]);
    this.#assertOpen(info, r);
    const [recipientBlocked, deskBlocked] = await Promise.all([chain.isBlocked(r.recipient), chain.isBlocked(chain.desk)]);
    if (recipientBlocked) throw new QuoteRefused('the token does not accept transfers to this recipient', true);
    if (deskBlocked) throw new Error('the token does not accept transfers from the desk');
    const payout = payoutFor(r.zatoshi, this.#rate);
    if (payout <= 0n) throw new QuoteRefused('the amount is too small');
    if (payout > info.maxOrder) throw new QuoteRefused('the amount is above the desk limit per order');
    const orderId = random32();
    const quote: Quote = {
      orderId, recipient: r.recipient, checker: r.checker, token: info.token, payout, zatoshi: r.zatoshi, payTo,
      memo: memoFor(orderId), payByHeight: tip.height + (r.payWindowBlocks ?? QUOTE_DEFAULTS.payWindowBlocks),
      minConf: QUOTE_DEFAULTS.minConf, expiry: now + (r.lockSeconds ?? QUOTE_DEFAULTS.lockSeconds),
      drip: r.wantsGas ? info.gasDrip : 0n, salt: random32(),
    };
    const signed = await signQuote(quoteSigner, chain.desk, quote);
    db.insertOrder(signed, quoteDigest(chain.desk, quote), alongside);
    return signed;
  }

  #assertOpen(info: DeskInfo, { recipient, checker }: QuoteRequest): void {
    if (info.paused) throw new Error('the desk is paused');
    if (info.openOrders >= info.maxOpenOrders) throw new Error('the desk has too many open orders');
    const no = unfit(info, this.#d.chain.desk, recipient, checker);
    if (no) throw new QuoteRefused(no);
  }

  /**
   * Locks the payout on chain, then reads the lock back. Ends in RESERVED, NO_INVENTORY or RESERVE_FAILED. Calls
   * may run side by side: they take turns at sending. A call that does not get its turn in time throws, and the
   * order is still QUOTED; one whose transaction or lock takes too long throws, and `reserve` or `resume` goes on
   * with it later. `deadline` (ms since 1970) ends the call earlier; an order that was not sent by then never is. Of the
   * calls that wait for a turn, the one with the earliest deadline is next.
   */
  async reserve(orderId: Hex, deadline = Infinity): Promise<OrderState> {
    const { db, chain, fhe, log } = this.#d;
    const until = Math.min(deadline, Date.now() + (this.#d.reserveTimeoutMs ?? 5 * 60_000));
    const o = db.order(orderId);
    if (!o) throw new Error('unknown order');
    if (o.state === 'QUOTED') {
      const q = o.quote;
      // Before the turn: it takes seconds and needs no nonce.
      const { handle, proof } = await fhe.encrypt(q.payout, chain.desk);
      log?.('reserve-encrypted', { orderId });
      await this.#outbox.inTurn(async () => {
        const busy = 'the desk is busy with other reservations; try again';
        if (Date.now() > until) throw new Error(busy);
        await this.#finishTx(until, busy);
        if (db.order(orderId)!.state !== 'QUOTED') return; // another call for this order was faster
        const args: Extract<Call, { fn: 'reserve' }>['args'] = [orderId, q.recipient, q.checker, q.expiry, q.drip, o.digest, handle, proof];
        await this.#outbox.send(orderId, { fn: 'reserve', args }, (hash) => {
          if (Date.now() > until) throw new Error(busy); // signing took too long; nothing is stored, so nothing is sent
          db.setReserveTx(orderId, hash);
          db.setState(orderId, 'RESERVE_SENT');
        });
        await this.#finishTx(until);
      }, deadline);
    } else {
      // Asked again when the turn comes: by then the open transaction can be another order's, and waiting for that one
      // would leave this order no time to read its own lock.
      const mine = () => db.openOutbox('reserver')?.orderId === orderId;
      if (mine()) await this.#outbox.inTurn(async () => void (mine() && (await this.#finishTx(until))), deadline);
    }
    await this.#readLock(orderId);
    return db.order(orderId)!.state;
  }

  /**
   * Completes what was open when the process stopped, or what an earlier `reserve` gave up waiting for. What cannot
   * be completed now is logged and left as it is; the watcher expires it when its time is over.
   */
  async resume(): Promise<void> {
    const { db, log } = this.#d;
    const failed = (orderId: Hex | null) => (e: unknown) => log?.('resume-failed', { orderId, error: errorText(e) });
    await this.#outbox.inTurn(() => this.#finishTx(Date.now() + (this.#d.reserveTimeoutMs ?? 5 * 60_000))).catch(failed(null));
    await Promise.all(db.ordersIn('RESERVE_SENT').map((x) => this.#readLock(x.orderId).catch(failed(x.orderId))));
  }

  /** Follows the open transaction, whosever it is, until it is final. Only inside a turn. */
  async #finishTx(until: number, why = 'the reservation is not final yet; it goes on'): Promise<void> {
    const { db, log } = this.#d;
    for (;;) {
      const o = await this.#outbox.advance();
      if (o.kind === 'idle') return;
      if (o.kind === 'waiting') {
        if (Date.now() > until) throw new Error(why);
        await sleep(this.#d.pollMs ?? 500);
        continue;
      }
      const id = o.row.orderId;
      this.#outbox.close(o, () => {
        // The taker has not paid, so a new quote is the simple answer. Should a parked reservation be mined after all,
        // the watcher finds it (#sweepFailed).
        if (o.kind === 'done') {
          if (o.byUs) db.setReserveTx(id, o.row.hash);
        } else if (db.order(id)!.state === 'RESERVE_SENT') db.setState(id, 'RESERVE_FAILED');
        if (o.kind === 'parked') db.alarm(id, `a reservation was given up: ${o.why}. If it is mined later, its lock is found and released; a person should look at the reserver`);
      });
      log?.(`reserve-${o.kind}`, { orderId: id, tx: o.row.hash });
    }
  }

  /** Reads what was really locked. Does nothing for an order that is not waiting for that. */
  async #readLock(orderId: Hex): Promise<void> {
    const { db, chain, fhe, log } = this.#d;
    const waiting = () => db.order(orderId)!.state === 'RESERVE_SENT';
    if (!waiting() || db.openOutbox('reserver')?.orderId === orderId) return;
    const { payout } = db.order(orderId)!.quote;
    // As of a final block. An RPC node that lags behind may not have it for a moment.
    const { locked } = await waitFor('the reservation in a final block', 30_000, this.#d.pollMs ?? 500, async () => {
      const seen = await chain.order(orderId, true);
      return seen.locked !== ZERO_HANDLE && seen;
    });
    const value = await decryptSoon(fhe, locked, chain.desk, this.#d.decryptTimeoutMs ?? 60_000);
    const state = value === payout ? 'RESERVED' : 'NO_INVENTORY';
    const changed = db.write(`state-${state}`, () => {
      if (!waiting()) return false; // meanwhile read by another call, or expired by the watcher
      db.setLocked(orderId, value);
      db.setState(orderId, state);
      if (value !== 0n && state === 'NO_INVENTORY') db.alarm(orderId, 'the lock is neither zero nor the quoted payout');
      return true;
    });
    if (changed) log?.('order', { orderId, state });
  }
  get lastError(): string | null {
    return this.#outbox.lastError;
  }
}
