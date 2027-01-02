'use client';
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { preload } from '../lib/fhe';
import { about, clock, date } from '../lib/format';
import type { FullStatus as Status } from '../lib/api';
import { isOver } from '@cipherramp/protocol/api';
import { useDeps } from './deps';
import { Glance } from './glance';
import type { Snapshot } from '../lib/run-session';
import { RunHere } from './more';
import { RecordedPanel } from './recorded';
import { LiveSlip, useRun } from './use-run';

type Seen = Status | 'asking' | 'silent';
/** The time of the last run, with its day when that is not today: "07:06 UTC" alone can lie in the future. */
export const lastAt = (at: number, now: number) => `${date(at) === date(now) ? '' : `${date(at)}, `}${clock(at)} UTC`;
const BELOW = 'Below is a recorded real run that you can verify yourself.';

/** Why there is no live run now, in the words of docs/DESIGN-G2.md 2.4. */
function whyNot(s: Seen, error: Snapshot['startError'], now: number): string | null {
  const full = (at: number | null) => `Live runs are full right now.${at ? ` Next free slot in about ${about((at - now) / 1000)}.` : ''} ${BELOW}`;
  if (error?.kind === 'visitor') return 'You have used today’s 3 live runs from this network. Below is a recorded real run.';
  if (error?.kind === 'open') return `This network has a live run that is not over. The next one can start when it is. ${BELOW}`;
  if (error?.kind === 'often') return `This network asks the desk too often. Wait a minute. ${BELOW}`;
  if (error?.kind === 'paused') return `Live runs are paused: ${error.reason ?? 'the desk is not ready'}. ${BELOW}`;
  if (error?.kind === 'global' || error?.kind === 'queueFull') return full(error.retryAt ?? (typeof s === 'object' ? s.nextSlotAt : null));
  if (s === 'silent' || error) return `The live desk is not answering. ${BELOW}`;
  if (s === 'asking' || s.mode === 'live') return null;
  return s.mode === 'full' ? full(s.nextSlotAt) : `Live runs are paused: ${s.reason ?? 'the desk is not ready'}. ${BELOW}`;
}

export function Home({ children }: { children?: ReactNode }) {
  const deps = useDeps();
  const { session, run } = useRun(deps);
  const [status, setStatus] = useState<Seen>('asking');
  const [replays, setReplays] = useState(0);
  const slip = useRef<HTMLDivElement | null>(null);
  const active = run.phase !== 'idle';
  const busy = active && run.phase !== 'stopped' && run.phase !== 'gone' && !(run.view && isOver(run.view.state));

  useEffect(() => {
    if (!deps || busy) return;
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    const ask = async () => {
      const s = await deps.api.status();
      if (stop) return;
      setStatus(s ?? 'silent');
      timer = setTimeout(() => void ask(), s ? 20_000 : 8_000);
    };
    void ask();
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [deps, busy]);
  // A reload goes on with this tab's run.
  useEffect(() => {
    void session?.resume();
  }, [session]);
  // The decryption code is large: fetched after the first paint, and only when a live run is possible.
  const live = typeof status === 'object' && status.mode === 'live';
  useEffect(() => {
    if (live && deps && !deps.mock) preload();
  }, [live, deps]);

  const start = useCallback(() => {
    if (!session) return;
    void session.start();
    requestAnimationFrame(() => slip.current?.scrollIntoView({ block: 'start' }));
  }, [session]);

  const now = typeof status === 'object' ? status.serverTime : Date.now();
  const reason = active ? null : whyNot(status, run.startError, now);
  const place = typeof status === 'object' && status.mode === 'full' && status.queue.waiting < status.queue.cap && !run.startError;
  return (
    <>
      <div className="hero">
        <div>
        <h1>
          Pay shielded ZEC. <span>Receive an encrypted dollar balance on any BNB Chain address. Gas included.</span>
        </h1>
        <p className="hero-line">{reason ? '' : 'Pay from Noir Wallet, or let our test wallet show you. '}Neither blockchain shows the amount.</p>
        {reason ? (
          <button type="button" className="btn" onClick={() => setReplays((n) => n + 1)}>Replay the recorded run</button>
        ) : (
          <button type="button" className="btn" disabled={!live || busy || !session} onClick={start}>Run a real testnet payment</button>
        )}
        {/* True of a live run only, so not said above a replay. */}
        {reason ? null : <p className="hero-note">No wallet and no ZEC needed. About 3 minutes. Our test wallet pays; your browser checks every step and decrypts the result. The seller, “the desk”, is our server and a contract on BNB Chain. It sells Zama’s confidential test dollars at a fixed demo rate.</p>}
        <p className="status" role="status">
          {reason ? 'Recorded run only' : busy ? 'Your run is on the slip below' : status === 'asking' ? 'Asking the desk…' : typeof status === 'object' ? (
            <>
              Live{status.lastRun ? ` · last run ${lastAt(status.lastRun.finishedAt, status.serverTime)}, released after ${status.lastRun.seconds} s` : ''} · {status.budget.hourLeft} live runs left this hour
            </>
          ) : null}
        </p>
        <p className="hero-links">
          <a href="/pay">Pay with Noir Wallet (testnet) →</a>
          <a href="/recorded#verify">Check a real payment yourself →</a>
        </p>
        <p className="hero-links">
          <a href="https://youtu.be/93hmcXhT-Vk" target="_blank" rel="noreferrer">Watch the video (2:46) ↗</a>
          <a href="/recorded">See a recorded run, no waiting →</a>
        </p>
        </div>
        <Glance />
      </div>
      <div ref={slip} className="slip-place">
        {active && session && deps ? (
          <div className="column">
            <LiveSlip session={session} run={run} deps={deps} onAgain={start} />
            {run.view && run.owned ? <p className="fine share">What others see of this run: <a href={`/run/${run.view.runId}`} target="_blank" rel="noopener">public view ↗</a></p> : null}
          </div>
        ) : null}
        {reason ? (
          <RecordedPanel
            reason={<>{reason} {place ? <button type="button" className="btn-line" onClick={start}>Hold my place</button> : null}</>}
            start={replays}
          />
        ) : null}
      </div>
      <RunHere value={active}>{children}</RunHere>
    </>
  );
}
