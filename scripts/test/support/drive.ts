// Drives the real code of scripts/spend against the simulated chain of world.ts.
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Hex, LocalAccount } from 'viem';
import { expect } from 'vitest';
import { type AppId, STEPS } from '../../spend/apps.ts';
import type { Order } from '../../spend/order.ts';
import { runSpend } from '../../spend/run.ts';
import { Secrets } from '../../spend/secrets.ts';
import { State } from '../../spend/state.ts';
import { helperOf, Killed, World } from './world.ts';

export const SITE = 'https://site.test';
export const folder = (name: string) => mkdtempSync(join(tmpdir(), `spend-${name}-`));

export interface Bench {
  world: World;
  app: AppId;
  dir: string;
  out: string;
  helper: { account: LocalAccount; key: Hex } | null;
  order: Order;
  /** Every line that would have been printed, by all starts. */
  said: string[];
  /** Milliseconds; only `sleep` moves it. */
  clock: number;
}
export function bench(app: AppId, change: Parameters<World['order']>[0] = {}): Bench {
  const world = new World();
  return { world, app, dir: join(folder('state'), 'run'), out: folder('out'), helper: app === 'conclave' ? helperOf(world) : null, order: world.order(change), said: [], clock: Date.UTC(2026, 11, 29) };
}
/** One start of the script. `dies`: the process ends when this many operations have begun or ended. */
export async function start(b: Bench, dies = Infinity): Promise<{ path: string; operations: number }> {
  let n = 0;
  const dead = () => n > dies;
  const live = () => {
    if (dead()) throw new Killed('killed');
  };
  b.world.watch = () => {
    n++;
    live();
  };
  const secrets = new Secrets();
  const state = State.open(b.dir, b.app, SITE);
  const save = state.save.bind(state);
  state.save = () => (live(), save());
  try {
    const path = await runSpend({
      app: b.app, client: b.world.client(), zama: b.world.zama(), state, secrets, site: SITE, order: b.order, helper: b.helper, out: b.out, now: () => b.clock,
      say: (event, more) => (live(), void b.said.push(secrets.clean(JSON.stringify({ event, ...more }, (_, v) => (typeof v === 'bigint' ? String(v) : v))))),
      sleep: async (ms) => (live(), void (b.clock += ms)),
    });
    return { path, operations: n };
  } finally {
    b.world.watch = () => {};
    if (!dead()) state.close(); // a killed process leaves its lock behind
  }
}
/** Every key the run made or was given. */
export function keysOf(b: Bench): Hex[] {
  const s = JSON.parse(readFileSync(join(b.dir, 'state.json'), 'utf8')) as { session: string; payeeKey: Hex | null };
  const k = JSON.parse(s.session) as Record<string, Hex>;
  return [k.recipientKey!, k.checkerKey!, k.runSecret!, ...(s.payeeKey ? [s.payeeKey] : []), ...(b.helper ? [b.helper.key] : [])];
}
/** The website of the simulated world: open, unless told otherwise. */
export const status = (mode = 'live') => async () => new Response(JSON.stringify({ mode, reason: null, budget: { hourLeft: 11, dayLeft: 40 } }), { status: 200 });
/** Every step is on the chain once, and nobody ever signed a second transaction for one. */
export function eachOnce(b: Bench, path: string): void {
  const { steps } = (JSON.parse(readFileSync(path, 'utf8')) as { elsewhere: { steps: { id: string; tx: string }[] } }).elsewhere;
  expect(steps.map((s) => s.id)).toEqual(STEPS[b.app].map((s) => s.id));
  expect([...new Set(b.world.sentRaw)].sort()).toEqual(steps.map((s) => s.tx).sort());
  expect(b.world.orders.size).toBe(1);
}
/** Kills a run at every operation of this part and starts it again. The parts are files, so that they run side by side. */
export async function killAtEach(app: AppId, part: number, parts: number, fewest: number): Promise<void> {
  const { operations } = await start(bench(app));
  expect(operations).toBeGreaterThan(fewest);
  for (let n = part; n < operations; n += parts) {
    const b = bench(app);
    await expect(start(b, n), `killed at ${n}`).rejects.toThrow();
    eachOnce(b, (await start(b)).path);
  }
}
