'use client';
import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { IDLE, RunSession, type Snapshot, TIP_STALE_MS } from '../lib/run-session';
import { receiptLink } from '../lib/share';
import { fromSession, type Notice, noticeFor, receiptOf } from '../lib/slip';
import type { ReactNode } from 'react';
import type { Deps } from './deps';
import { Slip } from './slip';

const none = () => () => {};
const idle = () => IDLE;
/** `keep`: in localStorage, until the visitor removes it. Otherwise the keys die with the tab. */
export function useRun(deps: Deps | null, keep = false): { session: RunSession | null; run: Snapshot } {
  const session = useMemo(() => {
    if (!deps) return null;
    let storage: Storage | null = null;
    try {
      storage = keep ? window.localStorage : window.sessionStorage;
    } catch {
      // blocked by the browser: the run works without a reload
    }
    return new RunSession({ ...deps, storage, storageKey: `${deps.storageKey}${keep ? 'order' : 'run'}/1` });
  }, [deps, keep]);
  useEffect(() => () => session?.close(), [session]);
  useEffect(() => {
    if (!session || !keep) return;
    window.addEventListener('storage', session.reread); // the same order in another tab
    return () => window.removeEventListener('storage', session.reread);
  }, [session, keep]);
  const run = useSyncExternalStore(session?.subscribe ?? none, session?.snapshot ?? idle, idle);
  return { session, run };
}

function download(name: string, data: unknown) {
  const text = JSON.stringify(data, (_, v) => (typeof v === 'bigint' ? v.toString() : v), 2);
  const url = URL.createObjectURL(new Blob([`${text}\n`], { type: 'application/json' }));
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** The slip of a live run, with everything a visitor can do on it. */
export function LiveSlip({ session, run, deps, onAgain, head }: { session: RunSession; run: Snapshot; deps: Deps; onAgain: () => void; head?: ReactNode }) {
  const stale = TIP_STALE_MS / (deps.speed ?? 1);
  const model = fromSession(run, stale);
  const notice = noticeFor(run, session.now(), stale);
  const receipt = receiptOf(run, deps.mock);
  const link = () => {
    const shared = session.shared();
    return shared && receiptLink(window.location.origin, shared);
  };
  const act = (a: NonNullable<Notice['action']>) => {
    if (a === 'again') onAgain();
    if (a === 'retry-lock') void session.checkLock();
    if (a === 'retry-arrival') void session.checkArrival();
    if (a === 'retry-proof') void session.checkProof();
  };
  return (
    <Slip
      model={model} notice={notice} now={session.now} openReader={deps.openReader} mock={deps.mock} follow head={head}
      onAction={act} onLeaveQueue={() => void session.leaveQueue()} onSendOnward={() => void session.sendOnward()}
      receipt={run.owned ? { onDownload: receipt ? () => download(deps.mock ? 'MOCK-receipt.json' : 'receipt.json', receipt) : null, verify: 'pnpm verify receipt.json', link: run.arrival.state === 'ok' && run.view?.settle?.final ? link : null } : undefined}
    />
  );
}
