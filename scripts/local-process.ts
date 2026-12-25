// The pieces of scripts/local.ts: programs that are started, waited for, started again and stopped, and a look at who
// has a file open.
import { type ChildProcess, execFileSync, spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync } from 'node:fs';
import { type AddressInfo, createServer } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { sleep } from '../services/src/core/util.ts';

export interface User {
  pid: string;
  command: string;
  file: string;
}
/** Processes that have one of these files open. A file that does not exist is used by nobody. */
export function usersOf(files: readonly string[]): User[] {
  const there = files.filter((f) => existsSync(f));
  if (!there.length) return [];
  const r = spawnSync('lsof', ['-F', 'pcn', '--', ...there], { encoding: 'utf8' });
  // It ends with 1 when nobody has them open. When it cannot be asked, nothing is known, which is no "no".
  if (r.error || (r.status !== 0 && r.stderr.trim() !== '')) throw new Error(`cannot find out who uses the files: ${r.error?.message ?? r.stderr.trim()}`);
  const out: User[] = [];
  let [pid, command] = ['', ''];
  for (const line of r.stdout.split('\n')) {
    if (line[0] === 'p') pid = line.slice(1);
    if (line[0] === 'c') command = line.slice(1);
    const file = line.slice(1);
    if (line[0] === 'n' && !out.some((u) => u.pid === pid && u.file === file)) out.push({ pid, command, file });
  }
  return out;
}
export const database = (path: string): string[] => [path, `${path}-wal`, `${path}-shm`];
export const walletLock = (dir: string): string => join(dir, 'zwallet.lock');

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer().once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}
export function portIsFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer().once('error', () => resolve(false));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
  });
}

/** A key and a certificate for 127.0.0.1, made for this start. The website accepts this one certificate and no other. */
export function makeCertificate(key: string, cert: string): void {
  const args = ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '30', '-subj', '/CN=cipherramp-local', '-addext', 'subjectAltName=IP:127.0.0.1'];
  execFileSync('openssl', [...args, '-keyout', key, '-out', cert], { stdio: 'ignore' });
}

export interface ProgramOptions {
  name: string;
  args: string[];
  env?: Record<string, string | undefined>;
  cwd?: string;
  log: string;
  say: (line: string) => void;
}
const AGAIN_AFTER_MS = 2_000;
const MOST_RESTARTS = 5;
const RESTARTS_WITHIN_MS = 10 * 60_000;
const STOP_MS = 40_000;

/** One program. When it ends by itself it is started again, as systemd does on the hosted machine, but not for ever. */
export class Program {
  readonly #o: ProgramOptions;
  #child: ChildProcess | null = null;
  #lines: string[] = [];
  #listeners = new Set<() => void>();
  #stopping = false;
  #restarts: number[] = [];
  readonly #onDead: () => void;

  constructor(o: ProgramOptions, onDead: () => void) {
    this.#o = o;
    this.#onDead = onDead;
  }
  get pid(): number | undefined {
    return this.#child?.pid;
  }
  start(): this {
    const { args, env, cwd, log } = this.#o;
    this.#lines = [];
    const child = spawn(process.execPath, args, { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    this.#child = child;
    const line = (l: string) => {
      appendFileSync(log, `${l}\n`, { mode: 0o600 });
      this.#lines.push(l);
      if (this.#lines.length > 1000) this.#lines.shift();
      for (const f of this.#listeners) f();
    };
    for (const s of [child.stdout!, child.stderr!]) createInterface({ input: s }).on('line', line);
    child.once('error', (e) => line(e.message));
    child.once('close', (code, signal) => this.#ended(code ?? signal));
    return this;
  }
  #ended(why: number | string | null): void {
    this.#child = null;
    for (const f of this.#listeners) f();
    if (this.#stopping) return;
    const { name, say, log } = this.#o;
    const now = Date.now();
    this.#restarts = [...this.#restarts.filter((t) => now - t < RESTARTS_WITHIN_MS), now];
    if (this.#restarts.length > MOST_RESTARTS) {
      say(`${name} ended again (${why}); see ${log}`);
      return this.#onDead();
    }
    // Ctrl-C reaches every program of the terminal at once, so one can end before this process is told to stop.
    setTimeout(() => {
      if (this.#stopping) return;
      say(`${name} ended (${why}); it is started again`);
      this.start();
    }, AGAIN_AFTER_MS);
  }
  /** The first line for which `test` gives something. Fails when that takes too long. */
  async until<T>(what: string, ms: number, test: (line: string) => T | null): Promise<T> {
    const end = Date.now() + ms;
    for (;;) {
      for (const l of this.#lines) {
        const found = test(l);
        if (found !== null) return found;
      }
      if (this.#stopping) throw new Error('stopped');
      if (Date.now() > end) throw new Error(`${this.#o.name}: no ${what} within ${ms / 1000} s; see ${this.#o.log}`);
      await new Promise<void>((resolve) => {
        const done = () => (clearTimeout(timer), this.#listeners.delete(done), resolve());
        const timer = setTimeout(done, 500);
        this.#listeners.add(done);
      });
    }
  }
  /** An event line of our own programs. */
  event = (name: string, ms: number): Promise<Record<string, unknown>> =>
    this.until(`"${name}"`, ms, (l) => {
      const e = l.startsWith('{') ? (JSON.parse(l) as Record<string, unknown>) : {};
      if (e.event === 'fatal') throw new Error(`${this.#o.name}: ${String(e.error)}`);
      return e.event === name ? e : null;
    });
  /** From now on its end is wanted. */
  noMore(): void {
    this.#stopping = true;
  }
  async stop(): Promise<void> {
    this.noMore();
    const child = this.#child;
    if (!child) return;
    child.kill('SIGCONT'); // one that was halted cannot end
    child.kill('SIGTERM');
    for (const end = Date.now() + STOP_MS; this.#child && Date.now() < end; ) await sleep(50);
    if (this.#child) {
      this.#o.say(`${this.#o.name} does not end; it is killed`);
      child.kill('SIGKILL');
    }
  }
}
