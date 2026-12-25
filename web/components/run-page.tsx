'use client';
import { useEffect } from 'react';
import { preload } from '../lib/fhe';
import { useDeps } from './deps';
import { Section, TrustList } from './sections';
import { LiveSlip, useRun } from './use-run';

export function RunPage({ id }: { id: string }) {
  const deps = useDeps();
  const { session, run } = useRun(deps);
  useEffect(() => {
    if (!session) return;
    void session.resume(id).then((mine) => {
      if (!mine) session.watch(id);
      else if (!deps?.mock) preload();
    });
  }, [session, id, deps]);
  return (
    <>
    <div className="column page">
      <h1 className="small-title">Run <span className="num">{id.slice(0, 8)}</span></h1>
      {session && deps && run.phase !== 'idle' ? <LiveSlip session={session} run={run} deps={deps} onAgain={() => { session.reset(); location.href = '/'; }} /> : <p>Asking the desk…</p>}
      {run.lost || run.phase === 'gone' ? <p><a href="/recorded">Watch a recorded real run →</a></p> : null}
    </div>
    <Section title="What you still have to trust" id="trust"><TrustList /></Section>
    </>
  );
}
