// Runs the watcher as its own operating system process and reads its event lines.
import { type ChildProcess, spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { REPO } from '../services/src/core/config.ts';

export interface WatcherEvent {
  t: number;
  event: string;
  [k: string]: unknown;
}

export class WatcherProcess {
  readonly events: WatcherEvent[] = [];
  readonly #child: ChildProcess;
  readonly #listeners = new Set<() => void>();
  readonly exited: Promise<void>;
  #ended = false;

  constructor(configPath: string, logPath: string) {
    const args = ['--no-warnings', join(REPO, 'services/src/cli/watcher.ts'), '--config', configPath];
    this.#child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'inherit'] });
    createInterface({ input: this.#child.stdout! }).on('line', (line) => {
      appendFileSync(logPath, `${line}\n`);
      this.events.push(JSON.parse(line) as WatcherEvent);
      for (const f of this.#listeners) f();
    });
    this.exited = new Promise((r) => this.#child.once('close', () => r()));
    void this.exited.then(() => {
      this.#ended = true;
      for (const f of this.#listeners) f();
    });
  }

  /** The first event, past or future, for which `test` holds. */
  until(what: string, timeoutMs: number, test: (e: WatcherEvent) => boolean): Promise<WatcherEvent> {
    return new Promise((resolve, reject) => {
      const done = (f: () => void) => {
        this.#listeners.delete(look);
        clearTimeout(timer);
        f();
      };
      const look = () => {
        const e = this.events.find(test);
        if (e) done(() => resolve(e));
        else if (this.#ended) done(() => reject(new Error(`the watcher ended before ${what}: ${JSON.stringify(this.events.at(-1))}`)));
      };
      const timer = setTimeout(() => done(() => reject(new Error(`no ${what} within ${timeoutMs / 1000} s`))), timeoutMs);
      this.#listeners.add(look);
      look();
    });
  }
  state = (orderId: string, state: string, timeoutMs: number) =>
    this.until(`order state ${state}`, timeoutMs, (e) => e.event === 'order' && e.orderId === orderId && e.state === state);

  async kill(): Promise<void> {
    this.#child.kill('SIGKILL');
    await this.exited;
  }
  async stop(): Promise<void> {
    if (!this.#ended) this.#child.kill('SIGTERM');
    await this.exited;
  }
}
