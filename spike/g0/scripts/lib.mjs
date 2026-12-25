// Shared helpers: paths, the zwallet child process, and small file utilities. No dependencies.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { EventEmitter } from 'node:events';
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
export const ROOT = resolve(here, '..');
// Wallets and the built binary live outside the repository.
export const LOCAL = process.env.CIPHERRAMP_LOCAL ?? resolve(ROOT, '../../../cipherramp-local');
export const BIN = process.env.ZWALLET_BIN ?? join(LOCAL, 'target/release/zwallet');
export const SERVER = process.env.LIGHTWALLETD ?? 'https://testnet.zec.rocks:443';
export const walletDir = (name) => join(LOCAL, 'wallets', name);

export function args(defaults) {
  const out = { ...defaults };
  const raw = process.argv.slice(2);
  for (let i = 0; i < raw.length; i += 2) {
    const key = raw[i].replace(/^--/, '');
    if (!(key in defaults) || raw[i + 1] === undefined) throw new Error(`unknown or empty option ${raw[i]}`);
    out[key] = typeof defaults[key] === 'number' ? Number(raw[i + 1]) : raw[i + 1];
  }
  return out;
}

export const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));
export function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.tmp`, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(`${path}.tmp`, path);
}
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A long-running `zwallet run` child. Emits every event by name, plus `event` for all of them. */
export class Wallet extends EventEmitter {
  #next = 1;
  #pending = new Map();
  height = null;
  synced = false;

  constructor(name, { minConf = 1, eventLog, server = SERVER } = {}) {
    super();
    this.child = spawn(BIN, ['run', '--dir', walletDir(name), '--server', server, '--min-conf', String(minConf)], {
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    this.exited = new Promise((r) => this.child.on('exit', (code, signal) => r({ code, signal })));
    createInterface({ input: this.child.stdout }).on('line', (line) => {
      const e = JSON.parse(line);
      if (eventLog) appendFileSync(eventLog, `${line}\n`);
      if (e.ev === 'height') {
        this.height = e.height;
        this.synced = e.complete;
      }
      const waiting = e.id !== undefined && e.ev !== 'send_start' && this.#pending.get(e.id);
      if (waiting) {
        this.#pending.delete(e.id);
        waiting(e);
      }
      this.emit(e.ev, e);
      this.emit('event', e);
    });
  }

  request(cmd, body = {}) {
    const id = this.#next++;
    return new Promise((res) => {
      this.#pending.set(id, res);
      this.child.stdin.write(`${JSON.stringify({ id, cmd, ...body })}\n`);
    });
  }

  /** Resolves on the next event that satisfies `test`. */
  until(name, test = () => true) {
    return new Promise((res) => {
      const on = (e) => {
        if (test(e)) {
          this.off(name, on);
          res(e);
        }
      };
      this.on(name, on);
    });
  }

  async ready() {
    if (!this.synced) await this.until('height', (e) => e.complete);
  }

  async quit() {
    this.child.stdin.write('{"cmd":"quit"}\n');
    return this.exited;
  }
}
