// Drives a `zwallet run` child process (path A of DESIGN 9.1; interface in zwallet/README.md).
import { type ChildProcess, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { createInterface } from 'node:readline';
import { safeText } from '../core/loop.ts';
import type { Scan, WalletInfo, WalletTx, WatchWallet } from './types.ts';

/** A wallet's note that a payment can be made from now, as far as `list` shows. */
export interface FreeNote {
  txid: string;
  zat: number;
}
export const freeNotes = (list: readonly WalletTx[]): FreeNote[] =>
  list.filter((t) => t.status === 'confirmed').flatMap((t) => t.received.filter((n) => n.pool === 'ironwood' && n.spend === 'unspent').map((n) => ({ txid: t.txid, zat: n.zat })));

export interface ZwalletOptions {
  bin: string;
  dir: string;
  server: string;
  minConf?: number;
  /** How long the process may take to open, and to answer one command, before it is killed (H6). */
  openMs?: number;
  answerMs?: number;
  /** Receives every raw output line of its stdout. The lines hold amounts and memos, never keys. */
  onLine?: (line: string) => void;
}
export interface Built {
  txid: string;
  expiryHeight: number | null;
}
/** A payment that failed. `never`: nothing left this machine. `unknown`: it may have reached the network. */
export class SendError extends Error {
  readonly broadcast: 'never' | 'unknown';
  constructor(message: string, broadcast: 'never' | 'unknown') {
    super(message);
    this.broadcast = broadcast;
  }
}
type Reply = { ev: string; id?: number; error?: string; broadcast?: string; [k: string]: unknown };

/** Events: `tx` (WalletTx), `gone` (txid), `scan` (Scan), `problem` (string), `stderr` (string), `exit`. Handlers run in output order. */
export class Zwallet extends EventEmitter implements WatchWallet {
  readonly #child: ChildProcess;
  #next = 1;
  readonly #waiting = new Map<number, { resolve: (r: Reply) => void; reject: (e: Error) => void }>();
  #info: WalletInfo | null = null;
  #scan: Scan = { height: 0, complete: false };
  #fatal: string | null = null;
  readonly #answerMs: number;
  readonly exited: Promise<number | null>;

  private constructor(o: ZwalletOptions) {
    super();
    const args = ['run', '--dir', o.dir, '--server', o.server, '--min-conf', String(o.minConf ?? 1)];
    this.#child = spawn(o.bin, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    this.#answerMs = o.answerMs ?? 180_000;
    this.#child.stdin!.on('error', () => {}); // the exit handler reports it
    this.#child.on('error', (e) => (this.#fatal = e.message));
    this.exited = new Promise((r) => this.#child.once('close', (code) => r(code)));
    void this.exited.then(() => {
      this.#scan = { ...this.#scan, complete: false };
      const why = new Error(`zwallet ended${this.#fatal ? `: ${this.#fatal}` : ''}`);
      for (const w of this.#waiting.values()) w.reject(why);
      this.#waiting.clear();
      this.emit('exit');
    });
    // What libraries and a panic print there can hold anything.
    createInterface({ input: this.#child.stderr! }).on('line', (line) => {
      const text = safeText(line);
      if (text && !this.emit('stderr', text)) process.stderr.write(`zwallet: ${text}\n`);
    });
    createInterface({ input: this.#child.stdout! }).on('line', (line) => {
      o.onLine?.(line);
      this.#onEvent(JSON.parse(line) as Reply);
    });
  }

  /** Handlers passed here miss nothing, not even what is printed right after `open`. */
  static async open(o: ZwalletOptions, on: Partial<Record<'tx' | 'gone' | 'scan' | 'problem' | 'stderr', (v: never) => void>> = {}): Promise<Zwallet> {
    const w = new Zwallet(o);
    for (const [name, f] of Object.entries(on)) w.on(name, f as (v: unknown) => void);
    // It waits up to 45 s for the lock of a process that is just ending.
    const timer = setTimeout(() => w.#giveUp('it did not open in time'), o.openMs ?? 120_000);
    await new Promise<void>((resolve, reject) => {
      w.once('open', resolve);
      void w.exited.then(() => reject(new Error(`zwallet did not open: ${w.#fatal ?? 'it exited'}`)));
    }).finally(() => clearTimeout(timer));
    return w;
  }

  #onEvent(e: Reply): void {
    switch (e.ev) {
      case 'open':
        this.#info = e.wallet as WalletInfo;
        this.emit('open');
        return;
      case 'tx':
        this.emit('tx', e.tx as WalletTx);
        return;
      case 'tx_gone':
        this.emit('gone', e.txid as string);
        return;
      case 'height':
        this.#scan = { height: (e.height as number | null) ?? 0, complete: e.complete === true };
        this.emit('scan', this.#scan);
        return;
      case 'sync_error':
      case 'save_error':
        this.emit('problem', `${e.ev}: ${e.error}`);
        return;
      case 'fatal':
        this.#fatal = String(e.error);
        return;
      case 'send_start':
        return;
    }
    const w = e.id === undefined ? undefined : this.#waiting.get(e.id);
    if (!w) return;
    this.#waiting.delete(e.id!);
    if (e.ev === 'send_failed') w.reject(new SendError(String(e.error), e.broadcast === 'never' ? 'never' : 'unknown'));
    else if (e.ev === 'error') w.reject(new Error(String(e.error)));
    else w.resolve(e);
  }

  #ask(cmd: string, body: Record<string, unknown> = {}): Promise<Reply> {
    const id = this.#next++;
    return new Promise((resolve, reject) => {
      if (this.#child.exitCode !== null || this.#child.signalCode !== null) return reject(new Error('zwallet is not running'));
      // A process that does not answer is ended: what it did in the end is read from its file by the next one.
      const timer = setTimeout(() => this.#giveUp(`no answer to ${cmd} within ${this.#answerMs / 1000} s`), this.#answerMs);
      const done = <T>(f: (v: T) => void) => (v: T) => (clearTimeout(timer), f(v));
      this.#waiting.set(id, { resolve: done(resolve), reject: done(reject) });
      this.#child.stdin!.write(`${JSON.stringify({ id, cmd, ...body })}\n`);
    });
  }
  #giveUp(why: string): void {
    this.#fatal ??= why;
    this.#child.kill('SIGKILL');
  }

  get info(): WalletInfo {
    return this.#info!;
  }
  get scan(): Scan {
    return this.#scan;
  }
  get pid(): number | undefined {
    return this.#child.pid;
  }
  async list(): Promise<WalletTx[]> {
    return (await this.#ask('list')).transactions as WalletTx[];
  }
  /** Confirmed Ironwood balance; notes tied up by an unmined payment are not in it. */
  async spendable(): Promise<number> {
    const b = (await this.#ask('balance')).balance as { ironwood?: { confirmed: number | null } };
    return b.ironwood?.confirmed ?? 0;
  }
  /** Signs a payment and saves it in the wallet file. Nothing is sent. */
  async build(to: string, zat: bigint, memo: string): Promise<Built> {
    const r = (await this.#ask('build', { to, zat: Number(zat), memo })).result as { txid: string; expiry_height: number | null };
    return { txid: r.txid, expiryHeight: r.expiry_height };
  }
  /** Sends a transaction made by `build`. */
  async broadcast(txid: string): Promise<void> {
    await this.#ask('broadcast', { txid });
  }
  /** Splits funds into several notes, so that payments need not wait for each other's change. */
  async split(to: string, zat: bigint, parts: number): Promise<string> {
    const outputs = Array.from({ length: parts }, () => ({ to, zat: Number(zat) }));
    return ((await this.#ask('send', { outputs })).result as { txid: string }).txid;
  }
  async quit(): Promise<void> {
    this.#child.stdin!.end();
    const timer = setTimeout(() => this.#giveUp('it did not end in time'), 30_000);
    await this.exited;
    clearTimeout(timer);
  }
  kill(): Promise<number | null> {
    this.#child.kill('SIGKILL');
    return this.exited;
  }
}
