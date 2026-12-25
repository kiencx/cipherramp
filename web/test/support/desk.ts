// A run session wired to the mock desk without a browser, with a storage that a second session can open again.
import { makeApi } from '../../lib/api';
import { RunSession, type SessionDeps, type Snapshot } from '../../lib/run-session';
import { mockWorld } from '../../mock/client';
import { COOKIE, type Scenario } from '../../mock/scenarios';
import { handle } from '../../mock/server';

const SPEED = 40;
interface Sent {
  url: string;
  init: RequestInit;
}
export function desk(scenario: Scenario, opts: { speed?: number; loseAnswer?: (n: number, s: Sent) => boolean; alter?: (url: string, body: Record<string, any>) => Record<string, any> } = {}) {
  const { speed = SPEED } = opts;
  const sent: Sent[] = [];
  const store = new Map<string, string>();
  const fetcher = async (url: string, init: RequestInit = {}) => {
    const s = { url, init };
    sent.push(s);
    const headers = new Headers(init.headers);
    headers.set('cookie', `${COOKIE}=${encodeURIComponent(`${scenario}|${speed}`)}`);
    const r = await handle(new Request(`http://mock${url}`, { ...init, headers, signal: null }), new URL(`http://mock${url}`).pathname.split('/').slice(2));
    if (opts.loseAnswer?.(sent.length, s)) throw new TypeError('the answer was lost');
    return opts.alter ? Response.json(opts.alter(url, await r.json()), { status: r.status }) : r;
  };
  const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) };
  const open = (more: Partial<SessionDeps> = {}) => new RunSession({ api: makeApi(fetcher), ...mockWorld(fetcher), storage, speed, ...more });
  const pays = () => sent.filter((s) => s.url.endsWith('/pay')).length;
  return { open, sent, store, pays, fetcher };
}
export async function until(s: RunSession, done: (x: Snapshot) => boolean, ms = 15_000): Promise<Snapshot> {
  const end = Date.now() + ms;
  while (!done(s.snapshot())) {
    if (Date.now() > end) throw new Error(`stuck: ${JSON.stringify(s.snapshot(), (_, v) => (typeof v === 'bigint' ? String(v) : v)).slice(0, 900)}`);
    await new Promise((r) => setTimeout(r, 15));
  }
  return s.snapshot();
}
export const settled = (x: Snapshot) => x.arrival.state === 'ok' && x.view?.state === 'SETTLED';
