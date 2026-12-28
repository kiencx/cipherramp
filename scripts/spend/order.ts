// One order through the public website, made by the website's own code (web/lib) as in scripts/record-run.ts, with Node in
// the place of the browser. It leaves out the last step of a visitor, "Pay with it": the gas is for the other app.
// The session keeps its keys in the state folder, so a break does not lose the order and does not make a second one.
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { type Hex, type LocalAccount } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { LIVE_RPC, REPO } from '../../services/src/core/config.ts';
import { zamaFhe } from '../../services/src/bsc/fhe.ts';
import { toJson } from '../../services/src/core/util.ts';
import { type Deps, Stop } from './once.ts';
import type { Secrets } from './secrets.ts';
import type { State } from './state.ts';

export type Order = (d: Pick<Deps, 'say' | 'sleep' | 'now'> & { state: State; secrets: Secrets }) => Promise<Record<string, unknown>>;

/** The keys of a stored session: all are secrets, and that of the recipient is the new address. */
export function sessionKeys(session: string): { recipient: LocalAccount; all: Hex[] } {
  const s = JSON.parse(session) as { recipientKey: Hex; checkerKey: Hex; runSecret: Hex; onward?: { key: Hex } };
  return { recipient: privateKeyToAccount(s.recipientKey), all: [s.recipientKey, s.checkerKey, s.runSecret, ...(s.onward ? [s.onward.key] : [])] };
}

interface Asked {
  pay: string;
  lock: { state: string };
  arrival: { state: string };
  proof: { state: string };
}
/** Asks again for what a slow server did not answer. Once the payment was asked for, the order may have left `Reserved`; the check that
 *  belongs before a payment would then refuse a good order, so the one for afterwards is used. */
export function askAgain(session: Record<'checkLock' | 'checkLockAfterwards' | 'checkArrival' | 'checkProof', () => unknown>, s: Asked): void {
  if (s.lock.state === 'unavailable') void (s.pay === 'no' ? session.checkLock() : session.checkLockAfterwards());
  if (s.arrival.state === 'unavailable') void session.checkArrival();
  if (s.proof.state === 'unavailable') void session.checkProof();
}
/** What to do when the order did not end well. After the payment was asked for, the dollars may be at an address whose only key is in the folder. */
export const advice = (s: Pick<Asked, 'pay'>): string =>
  s.pay === 'no' ? 'Run the same command once more; if the order is over and was not paid, begin again with a new --state folder' : 'The payment was asked for, so the dollars may still come or be there: run the same command with the same --state again, and look at the order on chain before you begin another';

export const webOrder = (site: string): Order => async ({ state, secrets, say, sleep, now }) => {
  // web/lib is written for a bundler: no file endings, and protocol/ under its package name. The same as in scripts/record-run.ts.
  registerHooks({
    resolve(what, context, next) {
      const shared = /^@cipherramp\/protocol\/(\w+)$/.exec(what)?.[1];
      if (shared) return next(pathToFileURL(join(REPO, 'protocol', `${shared}.ts`)).href, context);
      return next(/^\.\.?\//.test(what) && !/\.\w+$/.test(what) ? `${what}.ts` : what, context);
    },
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const lib = (name: string): Promise<any> => import(pathToFileURL(join(REPO, 'web/lib', `${name}.ts`)).href);
  const [{ makeApi }, { deskReader }, { RunSession }, { receiptOf }] = await Promise.all(['api', 'chain', 'run-session', 'slip'].map(lib));

  let stored = state.data.session;
  const learn = () => {
    if (!state.data.session) return;
    stored = state.data.session;
    secrets.add(...sessionKeys(stored).all);
  };
  learn();
  const storage = state.storage;
  const session = new RunSession({
    api: makeApi((url: string, init?: RequestInit) => fetch(site.replace(/\/$/, '') + url, init)),
    chain: deskReader(),
    storage: { ...storage, setItem: (k: string, v: string) => (storage.setItem(k, v), learn()) },
    openReader: async (key: Hex) => zamaFhe(privateKeyToAccount(key), LIVE_RPC, false),
    openSender: async () => {
      throw new Error('this order makes no payment of its own');
    },
  });
  let last = '';
  session.subscribe(() => {
    const s = session.snapshot();
    const line = `${s.view?.state ?? s.phase}, quote ${s.quote.state}, lock ${s.lock.state}, balance ${s.arrival.state}, payment ${s.proof.state}`;
    if (line !== last) say('order', { now: line });
    last = line;
  });
  try {
    if (stored) {
      say('order', { now: 'going on with the order of this folder' });
      await session.resume();
    } else await session.start();
    let s = session.snapshot();
    if (s.startError) {
      // The website's code forgets a run that was not taken. The desk may have it, and knows it again by its id; a refused one can be asked for again.
      if (stored) storage.setItem('', stored);
      throw new Stop(`the desk took no order: ${s.startError.kind}${s.startError.reason ? `, ${s.startError.reason}` : ''}${s.startError.retryAt ? `, next one at ${new Date(s.startError.retryAt).toISOString()}` : ''}`);
    }
    const good = (...x: { state: string }[]) => x.every(({ state }) => state === 'ok');
    let retried = now();
    for (const until = now() + 60 * 60_000; now() < until; await sleep(500)) {
      s = session.snapshot();
      if (s.view?.state === 'SETTLED' && good(s.quote, s.lock, s.arrival, s.proof)) {
        const receipt = receiptOf(s, false);
        if (!receipt || s.arrival.what !== 'balance') throw new Stop('the website has no receipt with a balance for this order');
        return JSON.parse(toJson(receipt)) as Record<string, unknown>;
      }
      if (['idle', 'stopped', 'gone'].includes(s.phase) || ['NO_INVENTORY', 'NOT_PAID', 'ABANDONED', 'EXPIRED', 'FAILED'].includes(s.view?.state)) break;
      if ([s.lock, s.arrival, s.proof].some((x: { state: string }) => x.state === 'refused')) break;
      // A server that is slow: the session itself stops asking after 20 seconds.
      if (now() - retried > 15_000) {
        retried = now();
        askAgain(session, s);
      }
    }
    const why = [...s.quote.failed, ...s.lock.failed].map((f: { field: string; why: string }) => `${f.field}: ${f.why}`).concat([s.arrival.why, s.proof.why].filter(Boolean)).join('; ');
    throw new Stop(`the order did not end with dollars that a visitor can confirm: ${s.view?.state ?? s.phase}, quote ${s.quote.state}, lock ${s.lock.state}, balance ${s.arrival.state}, payment ${s.proof.state}${why && ` (${why})`}. ${advice(s)}`);
  } finally {
    session.close();
  }
};
