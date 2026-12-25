// One desk with a quote service and a watcher over the fakes.
import type { Hex } from 'viem';
import type { Quote } from '../../src/core/quote.ts';
import { DeskDb } from '../../src/desk/db.ts';
import { QuoteService, type QuoteRequest, type QuoteServiceDeps } from '../../src/desk/quoteService.ts';
import { Watcher, type WatcherDeps } from '../../src/desk/watcher.ts';
import { account, DESK_KEY, FakeDesk, FakeZcash, QUOTE_SIGNER, RESERVER, SETTLER } from './fakes.ts';

export const RECIPIENT = account(0xb1).address;
export const CHECKER = account(0xb2).address;

export async function bench(path = ':memory:', over: Partial<QuoteServiceDeps & WatcherDeps> = {}) {
  const chain = new FakeDesk();
  const zcash = new FakeZcash();
  const db = new DeskDb(path);
  const events: { event: string; [k: string]: unknown }[] = [];
  const log = (event: string, data = {}) => void events.push({ event, ...data });
  const newQuotes = () =>
    QuoteService.start({ db, chain, server: zcash, fhe: chain, reserver: RESERVER, quoteSigner: QUOTE_SIGNER, payTo: zcash.info.address, rebroadcastMs: 0, lostAfterMs: 0, pollMs: 0, log, ...over });
  const quotes = await newQuotes();
  const newWatcher = (onDb = db, more: Partial<WatcherDeps> = {}) =>
    Watcher.start({ db: onDb, wallet: zcash, server: zcash, chain, settler: SETTLER, fhe: chain, deskKey: DESK_KEY, log, rebroadcastMs: 0, lostAfterMs: 0, sweepMs: 0, receiptRetryMs: 0, ...over, ...more });
  let watcher = await newWatcher();
  const b = {
    chain, zcash, db, quotes, events, newQuotes, newWatcher,
    get watcher() {
      return watcher;
    },
    async restart() {
      watcher.stop();
      watcher = await newWatcher();
    },
    async quoted(r: Partial<QuoteRequest> = {}): Promise<Quote> {
      const s = await quotes.quote({ zatoshi: 20_000n, recipient: RECIPIENT, checker: CHECKER, wantsGas: true, ...r });
      return s.quote;
    },
    async reserved(r: Partial<QuoteRequest> = {}): Promise<Quote> {
      const q = await b.quoted(r);
      const state = await quotes.reserve(q.orderId);
      if (state !== 'RESERVED') throw new Error(`reserve ended in ${state}`);
      return q;
    },
    state: (q: { orderId: Hex }) => db.order(q.orderId)!.state,
    classes: () => db.payments().map((p) => p.class),
    /** One pass, and the receipts it began to read. */
    async tick() {
      await watcher.tick();
      await watcher.idle();
    },
    async ticks(n = 8) {
      for (let i = 0; i < n; i++) await b.tick();
    },
    /** Mines `n` empty Zcash blocks, one pass after each. */
    async blocks(n: number) {
      for (let i = 0; i < n; i++) {
        zcash.tip++;
        await b.tick();
      }
    },
  };
  return b;
}
export type Bench = Awaited<ReturnType<typeof bench>>;
