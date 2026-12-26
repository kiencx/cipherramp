// cr-api over the fakes, with a wallet that pays into the fake Zcash chain. Time stands still unless a test moves it.
import { randomBytes } from 'node:crypto';
import { type Hex, sha256 } from 'viem';
import { vi } from 'vitest';
import type { CreateRun, RunView } from '../../../protocol/api.ts';
import { type ApiDeps, ApiService } from '../../src/api/service.ts';
import type { Accepted, Job, JobRequest, PayerHealth } from '../../src/payer/service.ts';
import type { PayerClient } from '../../src/payer/socket.ts';
import { bench, CHECKER, RECIPIENT } from './bench.ts';
import type { FakeZcash } from './fakes.ts';

/** cr-payer reduced to what cr-api sees. A job is broadcast at once unless `holds`. */
export class FakePayer implements PayerClient {
  readonly jobs = new Map<string, Job>();
  readonly requests: JobRequest[] = [];
  readonly zcash: FakeZcash;
  up = true;
  holds = false;
  refuses: Accepted | null = null;
  splits = 0;
  over: Partial<PayerHealth> = {};
  constructor(zcash: FakeZcash) {
    this.zcash = zcash;
  }
  #ask() {
    if (!this.up) throw new Error('connect ENOENT');
  }
  async accept(j: JobRequest): Promise<Accepted> {
    this.#ask();
    this.requests.push(j);
    if (this.refuses) return this.refuses;
    const old = this.jobs.get(j.orderId);
    if (old) return { kind: 'known', job: old };
    this.jobs.set(j.orderId, { orderId: j.orderId, state: 'accepted', txid: null, why: null, acceptedAt: 0 });
    if (!this.holds) this.send(j);
    return { kind: 'new', job: this.jobs.get(j.orderId)! };
  }
  send(j: JobRequest): void {
    const t = this.zcash.add([{ memo: j.memo, zat: BigInt(j.zat) }], null, j.orderId.slice(2));
    this.jobs.set(j.orderId, { ...this.jobs.get(j.orderId)!, state: 'sent', txid: t.txid });
  }
  async job(id: string) {
    this.#ask();
    return this.jobs.get(id) ?? null;
  }
  async health(): Promise<PayerHealth> {
    this.#ask();
    return { scan: { height: this.zcash.tip, complete: true }, notes: 8, spendable: 10_000_000, open: 0, splitting: false, needsSplit: false, ...this.over };
  }
  async split() {
    this.splits++;
  }
}

export const START = 1_800_000_000_000;
export interface Visitor {
  secret: Hex;
  ip: string;
  body: CreateRun;
}
let visitors = 0;
export function visitor(over: Partial<CreateRun> = {}, ip = `10.0.${++visitors >> 8}.${visitors & 255}`): Visitor {
  const secret: Hex = `0x${randomBytes(32).toString('hex')}`;
  return {
    secret, ip,
    body: { clientRunId: randomBytes(16).toString('hex'), runSecretHash: sha256(secret), mode: 'demo', recipient: RECIPIENT, checker: CHECKER, zatoshi: '30000', wantsGas: true, ...over },
  };
}

export async function apiBench(over: Partial<ApiDeps> = {}, S = 20, path?: string) {
  vi.useFakeTimers({ toFake: ['Date'], now: START });
  const b = await bench(path);
  b.chain.maxSettlesPerHour = S;
  const payer = new FakePayer(b.zcash);
  const balances = { reserver: 10n ** 17n, settler: 10n ** 17n, desk: 10n ** 17n };
  const relayer = { works: true, reads: true, trial: false, probe: async () => {} };
  const make = () =>
    new ApiService({
      db: b.db, chain: b.chain, quotes: b.quotes, payer, server: b.zcash, relayer, payTo: b.zcash.info.address, inventory: { free: 500_000_000n, at: 0 }, log: (event, data) => void b.events.push({ event, ...data }),
      balance: async (a) => (a === b.chain.desk ? balances.desk : a === (await b.chain.info()).settler ? balances.settler : balances.reserver),
      ...over,
    });
  let api = make();
  const t = {
    ...b, payer, balances, relayer,
    get api() {
      return api;
    },
    async restart() {
      await api.idle();
      api.stop();
      api = make();
      await t.go(3);
    },
    /** `n` seconds, one pass of both processes in each. */
    async go(n = 1) {
      for (let i = 0; i < n; i++) {
        vi.setSystemTime(Date.now() + 1000);
        b.chain.time = Math.floor(Date.now() / 1000);
        for (const tx of b.zcash.txs.values()) b.watcher.onTx(structuredClone(tx)); // the wallet reports every change
        await b.tick().catch(() => {});
        b.watcher.publish();
        await api.pass();
        await api.idle();
      }
    },
    /** Without the passes in between: nothing polls, nothing works. */
    skip(ms: number) {
      vi.setSystemTime(Date.now() + ms);
      b.chain.time = Math.floor(Date.now() / 1000);
    },
    create(v: Visitor): { status: number; id: string; body: unknown } {
      const a = api.create(v.body, v.ip);
      return { status: a.status, id: (a.body as { runId?: string }).runId ?? '', body: a.body };
    },
    view(id: string, v: Visitor | null = null, after = 0): RunView {
      return (api.get(id, after, v?.secret ?? null).body as { view: RunView }).view;
    },
    status() {
      return api.status().body as Extract<ReturnType<ApiService['status']>['body'], { backend: 'up' }>;
    },
    /** What the run really is, whoever may know it. */
    state: (id: string) => (b.db.sql.prepare('SELECT state FROM runs WHERE run_id=?').get(id) as { state: string }).state,
    /** Until the run is in one of these states. */
    async until(id: string, ...states: string[]) {
      for (let i = 0; !states.includes(t.state(id)); i++) {
        if (i > 400) throw new Error(`still ${t.state(id)}`);
        await t.go();
      }
    },
    /** The payment of this run is mined, and `more` blocks after it. */
    mine(id: string, more = 2, height = b.zcash.tip + 1) {
      b.zcash.set(b.db.order(t.view(id).orderId!)!.orderId.slice(2), 'confirmed', height);
      b.zcash.tip = Math.max(b.zcash.tip, height + more);
    },
    codes: (id: string, v: Visitor | null = null) => t.view(id, v).events.map((e) => e.code),
  };
  await t.go(2);
  return t;
}
export type ApiBench = Awaited<ReturnType<typeof apiBench>>;
