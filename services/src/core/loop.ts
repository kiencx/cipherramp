// The main loop of every hosted process: DESIGN-G2 sections 5.5 and 9.1 (H6). One pass after the other; after each the
// file `<name>.alive` is touched. A pass that hangs leaves the file to grow old, and cr-doctor restarts the process.
import { closeSync, mkdirSync, openSync, statSync, utimesSync } from 'node:fs';
import { dirname } from 'node:path';
import { errorText, sleep } from './util.ts';

export type Log = (event: string, data?: Record<string, unknown>) => void;

/** Public names of things. Only what looks like one is written. */
const IDS: Record<string, RegExp> = { orderId: /^0x[0-9a-f]{64}$/i, tx: /^0x[0-9a-f]{64}$/i, txid: /^[0-9a-f]{64}$/i, runId: /^[0-9a-f]{32}$/, address: /^u(test)?1[0-9a-z]+$/ };
/** Everything else a line may hold. Text among it, whoever wrote it, goes through `safeText`. */
const FIELDS: readonly string[] = ['state', 'mode', 'status', 'result', 'problem', 'what', 'why', 'error', 'text', 'height', 'orphaned', 'retryAt', 'inMempool', 'parts', 'port'];
const MAX_TEXT = 300;

/**
 * Free text without what could be a secret or could say who paid what: keys, seeds, Zcash addresses, memos, network
 * addresses and amounts. Short words, codes, heights and the host of a URL stay, so a failure can still be told.
 */
export function safeText(text: string): string {
  return text
    .slice(0, 5000)
    // Colours and other control characters
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    // A URL can carry a key in its name, path or query.
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)(?:[^\s/@]*@)?([^\s/?#"'<>)]*)[^\s"'<>)]*/gi, '$1$2')
    // Twelve words or more of a seed's kind in a row
    .replace(/\b[a-z]{3,8}(?:[\s,]+[a-z]{3,8}){11,}\b/gi, '[words]')
    // Keys, hashes, addresses, viewing keys, tokens; also in base64
    .replace(/(?:0x)?[0-9a-f]{16,}/gi, '[hex]')
    .replace(/[A-Za-z0-9+_=-]{32,}|[A-Za-z0-9+/_=-]{44,}/g, '[long]')
    .replace(/\b(?:utest|uview|uviewtest|u|ztestsapling|zs|zxviews|zxviewtestsapling|tm|t1|t3)1?[0-9a-z]{20,}/gi, '[address]')
    .replace(/\b(?!127\.0\.0\.1\b)\d{1,3}(?:\.\d{1,3}){3}\b/g, '[ip]')
    .replace(/(?<![\w:])(?:[0-9a-f]{0,4}:){3,7}[0-9a-f]{0,4}(?![\w:])/gi, '[ip]')
    .replace(/\b\d[\d_.,]*(?=\s*(?:zat|zec|taz|bnb|tbnb|wei|gwei|usd|cusd)\w*\b)/gi, '[n]')
    .replace(/\b(have|has|need|needs|required|requires|available|amount|value|balance|payout|zat|zatoshis?|spend|fee)(\W{1,4}(?:of |is |only )?)\d[\d_.,]*/gi, '$1$2[n]')
    // A sum of ZEC, dollars or BNB without any word about it. Durations have fewer digits, versions a second dot.
    .replace(/(?<![\w.])\d+\.\d{3,}(?![\w.]*\.\d)/g, '[n]')
    .trim().slice(0, MAX_TEXT);
}

/** The fields of a line that may be written. */
export function allowed(data: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) {
    if (k in IDS) out[k] = typeof v === 'string' && IDS[k]!.test(v) ? v : null;
    else if (!FIELDS.includes(k)) continue;
    else if (v === null || typeof v === 'number' || typeof v === 'boolean') out[k] = v;
    else out[k] = safeText(typeof v === 'string' ? v : 'not a text');
  }
  return out;
}

/** A JSON line, as it is given: for cr-doctor and the soak client in `deploy/`, whose report reads their own fields back. */
export const jsonLog: Log = (event, data = {}) =>
  void process.stdout.write(`${JSON.stringify({ t: Date.now(), event, ...data }, (_, v) => (typeof v === 'bigint' ? v.toString() : v))}\n`);
/** The one logger of cr-api, cr-watcher and cr-payer, for journald. Only known fields come out (DESIGN-G2 5.5). */
export const serviceLog: Log = (event, data = {}) => jsonLog(event, allowed(data));

/** An error nobody caught ends the process, as without this; but Node would print it as it is, with all that is in it. */
export function logCrashes(log: Log = serviceLog): void {
  process.on('uncaughtException', (e) => {
    log('fatal', { error: errorText(e) });
    process.exit(1);
  });
}

export const TOUCH_EVERY_MS = 10_000;
/**
 * A pass may go without a sign of life for this long. Every single question to the network inside one gives up well before; a pass with many
 * questions, each of them slow, shows with `progress` that it goes on.
 */
export const STALE_AFTER_MS = 90_000;

/** `target`, telling `done` whenever one of its asynchronous methods has ended, with or without an answer. */
export function reporting<T extends object>(target: T, done: () => void): T {
  return new Proxy(target, {
    get(t, key) {
      const v: unknown = Reflect.get(t, key, t);
      if (typeof v !== 'function') return v;
      return (...args: unknown[]) => {
        const r: unknown = v.apply(t, args);
        if (r instanceof Promise) void r.then(done, done);
        return r;
      };
    },
  });
}

export function touch(path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  closeSync(openSync(path, 'a'));
  const now = new Date();
  utimesSync(path, now, now);
}
/** For cr-doctor. A file that is not there counts as stale: the process never came as far as its first pass. */
export function isStale(path: string, now = Date.now(), afterMs = STALE_AFTER_MS): boolean {
  try {
    return now - statSync(path).mtimeMs > afterMs;
  } catch {
    return true;
  }
}

export interface LoopOptions {
  pass: () => Promise<void>;
  everyMs: number;
  /** Null: no file is kept, as in the scripts. */
  alive: string | null;
  log: Log;
}
export class Loop {
  readonly #o: LoopOptions;
  #stopping = false;
  #wake = () => {};
  #touched = 0;

  constructor(o: LoopOptions) {
    this.#o = o;
  }
  /** Begins the next pass now. */
  wake(): void {
    this.#wake();
  }
  stop(): void {
    this.#stopping = true;
    this.#wake();
  }
  /** A sign of life: a pass ended, or something inside one did. Never from work beside the passes, which would hide one that hangs. */
  progress(): void {
    const { alive } = this.#o;
    if (!alive || Date.now() - this.#touched < TOUCH_EVERY_MS) return;
    touch(alive);
    this.#touched = Date.now();
  }
  get stopping(): boolean {
    return this.#stopping;
  }
  /** Ends after `stop`. A pass that throws is logged, and the next one tries again: a server or RPC is down. */
  async run(): Promise<void> {
    const { pass, everyMs, log } = this.#o;
    let said = '';
    while (!this.#stopping) {
      const woken = new Promise<void>((r) => (this.#wake = r));
      try {
        await pass();
        said = '';
      } catch (e) {
        const error = errorText(e);
        if (error !== said) log('pass-failed', { error });
        said = error;
      }
      this.progress();
      if (!this.#stopping) await Promise.race([woken, sleep(everyMs)]);
    }
  }
}

/**
 * Notices a wallet process that lives but no longer follows the chain: the server has been more than `behind` blocks
 * ahead of it for `afterMs`. The process then ends, and a new one opens the wallet again.
 */
export class WalletGuard {
  readonly #scan: () => { height: number; complete: boolean };
  readonly #server: { latest(): Promise<{ height: number }> };
  readonly #afterMs: number;
  readonly #behind: number;
  #goodAt = Date.now();
  #askedAt = 0;
  #asking = false;
  constructor(scan: () => { height: number; complete: boolean }, server: { latest(): Promise<{ height: number }> }, { afterMs = 10 * 60_000, behind = 3 } = {}) {
    this.#scan = scan;
    this.#server = server;
    this.#afterMs = afterMs;
    this.#behind = behind;
  }
  /**
   * Whether the wallet is stuck. Asks the server beside the pass, at most every half minute, so that one that hangs
   * holds up nothing; one that does not answer accuses nobody.
   */
  stuck(): boolean {
    if (!this.#asking && Date.now() - this.#askedAt >= 30_000) void this.#ask();
    return Date.now() - this.#goodAt > this.#afterMs;
  }
  async #ask(): Promise<void> {
    this.#asking = true;
    this.#askedAt = Date.now();
    const tip = await this.#server.latest().catch(() => null);
    const { height, complete } = this.#scan();
    if (!tip || (complete && height >= tip.height - this.#behind)) this.#goodAt = Date.now();
    this.#asking = false;
  }
}
