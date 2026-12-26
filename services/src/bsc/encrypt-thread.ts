// Encryption on a thread of its own, for a process that has to answer others meanwhile: Zama's library computes for
// seconds without a break, and three orders that began together kept cr-api silent for 19 s (soak of 25 December 2026).
//
// One thread and one encryption at a time, first come, first served: a second thread would load Zama's key and library
// once more, and the machine is small. Encrypting needs only the address of the account. Its key stays with the thread that
// decrypts and signs.
import { Worker } from 'node:worker_threads';
import type { Address } from 'viem';
import { type Encrypted, ENCRYPT_MS, type Fhe } from './fhe.ts';

export interface ThreadData {
  address: Address;
  rpcUrl: string;
  simulated: boolean;
}
export interface Asked {
  id: number;
  value: bigint;
  contract: Address;
}
export type Answered = { id: number; done: Encrypted } | { id: number; error: string };

interface Job extends Asked {
  resolve: (e: Encrypted) => void;
  reject: (e: Error) => void;
  /** Ends the wait of the caller, whether its turn has come or not. */
  limit: NodeJS.Timeout;
}

export class EncryptThread implements Pick<Fhe, 'encrypt' | 'close'> {
  readonly #data: ThreadData;
  readonly #file: URL;
  readonly #ms: number;
  #worker: Worker | null = null;
  readonly #waiting: Job[] = [];
  #now: { job: Job; limit: NodeJS.Timeout } | null = null;
  #ids = 0;
  #closed = false;

  constructor(data: ThreadData, o: { file?: URL; limitMs?: number } = {}) {
    // Named one by one: whatever else the caller's object holds stays here.
    this.#data = { address: data.address, rpcUrl: data.rpcUrl, simulated: data.simulated };
    this.#file = o.file ?? new URL('./encrypt-worker.ts', import.meta.url);
    this.#ms = o.limitMs ?? ENCRYPT_MS;
  }

  encrypt(value: bigint, contract: Address): Promise<Encrypted> {
    if (this.#closed) return Promise.reject(new Error('the encryption thread is closed'));
    return new Promise((resolve, reject) => {
      const job: Job = { id: ++this.#ids, value, contract, resolve, reject, limit: setTimeout(() => this.#late(job), this.#ms) };
      this.#waiting.push(job);
      this.#next();
    });
  }
  /** Ends the thread, also in the middle of an encryption, and every wait. */
  close(): void {
    this.#closed = true;
    const left = [...(this.#now ? [this.#now.job] : []), ...this.#waiting.splice(0)];
    this.#stop();
    for (const job of left) this.#end(job, () => job.reject(new Error('the encryption thread is closed')));
  }

  #next(): void {
    if (this.#now || this.#closed) return;
    const job = this.#waiting.shift();
    if (!job) return void this.#worker?.unref(); // an idle thread does not keep a process alive
    // Its own time begins now. A thread that does not come back within it hangs, and the next job gets a new one.
    this.#now = { job, limit: setTimeout(() => this.#lost(`an encryption took longer than ${this.#ms / 1000} s`), this.#ms) };
    try {
      const w = (this.#worker ??= this.#start());
      w.ref();
      w.postMessage({ id: job.id, value: job.value, contract: job.contract } satisfies Asked);
    } catch (e) {
      this.#lost(`the encryption thread did not start: ${(e as Error).message}`);
    }
  }
  #start(): Worker {
    const w = new Worker(this.#file, { workerData: this.#data, name: 'encrypt' });
    const mine = () => this.#worker === w;
    w.on('message', (a: Answered) => {
      if (!mine() || this.#now?.job.id !== a.id) return;
      const { job } = this.#now;
      this.#free();
      this.#end(job, () => ('done' in a ? job.resolve(a.done) : job.reject(new Error(a.error))));
      this.#next();
    });
    w.on('error', (e) => mine() && this.#lost(`the encryption thread failed: ${e.message}`));
    w.on('exit', () => mine() && this.#lost('the encryption thread ended'));
    return w;
  }
  /** The caller has waited long enough. A thread that is working on it goes on: it may be about to be done with loading the key. */
  #late(job: Job): void {
    const i = this.#waiting.indexOf(job);
    if (i >= 0) this.#waiting.splice(i, 1);
    this.#end(job, () => job.reject(new Error(`an encryption took longer than ${this.#ms / 1000} s`)));
  }
  /** Gives the thread up. The job it had fails; the next one begins on a new thread. */
  #lost(why: string): void {
    const job = this.#now?.job;
    this.#stop();
    if (job) this.#end(job, () => job.reject(new Error(why)));
    this.#next();
  }
  #stop(): void {
    const w = this.#worker;
    this.#worker = null;
    this.#free();
    void w?.terminate();
  }
  #free(): void {
    clearTimeout(this.#now?.limit);
    this.#now = null;
  }
  #end(job: Job, tell: () => void): void {
    clearTimeout(job.limit);
    tell(); // after `#late` the caller has its answer already, and this changes nothing
  }
}

/** Encrypts on a thread of its own and decrypts where `fhe` does. */
export function encryptThread(fhe: Fhe, data: ThreadData): Fhe {
  const thread = new EncryptThread(data);
  return {
    encrypt: (value, contract) => thread.encrypt(value, contract),
    decrypt: (handle, contract) => fhe.decrypt(handle, contract),
    close() {
      thread.close();
      fhe.close();
    },
  };
}
