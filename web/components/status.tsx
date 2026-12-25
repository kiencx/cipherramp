'use client';
import { type ReactNode, useCallback, useEffect, useState } from 'react';
import type { FullStatus } from '../lib/api';
import { bscAddress, bscTx, DESK, zcashTx } from '../lib/config';
import { bnb, clock, date, short } from '../lib/format';
import type { Accounts, Probe } from '../lib/health';
import { useDeps } from './deps';
import { Out } from './bits';

type Seen<T> = { state: 'asking' } | { state: 'ok'; value: T; ms: number } | { state: 'down' };
async function timed<T>(ask: () => Promise<T>): Promise<Seen<T>> {
  const t = performance.now();
  try {
    return { state: 'ok', value: await ask(), ms: performance.now() - t };
  } catch {
    return { state: 'down' };
  }
}
const Mark = ({ s }: { s: Seen<unknown>['state'] }) => <b className={`mark mark-${s}`}>{s === 'ok' ? 'Up' : s === 'down' ? 'No answer' : 'Asking'}</b>;
const Row = ({ s, name, children }: { s: Seen<unknown>['state']; name: string; children?: ReactNode }) => (
  <li data-state={s}><Mark s={s} /><span>{name}</span><span className="num">{children}</span></li>
);
const MODE = { live: 'live: a run starts at once', full: 'full: a run waits for a slot', paused: 'paused' } as const;

export function StatusPage() {
  const deps = useDeps();
  const [desk, setDesk] = useState<Seen<FullStatus>>({ state: 'asking' });
  const [probes, setProbes] = useState<Record<string, Seen<string>>>({});
  const [accounts, setAccounts] = useState<Seen<Accounts>>({ state: 'asking' });
  const [at, setAt] = useState<number | null>(null);
  const list: Probe[] = deps?.health.probes ?? [];
  const ask = useCallback(() => {
    if (!deps) return;
    setDesk({ state: 'asking' });
    setProbes({});
    setAccounts({ state: 'asking' });
    setAt(Date.now());
    void timed(async () => {
      const s = await deps.api.status();
      if (!s) throw new Error('no answer');
      return s;
    }).then(setDesk);
    for (const p of deps.health.probes) void timed(p.ask).then((r) => setProbes((have) => ({ ...have, [p.id]: r })));
    void timed(deps.health.accounts).then(setAccounts);
  }, [deps]);
  useEffect(ask, [ask]);

  const s = desk.state === 'ok' ? desk.value : null;
  const recent = s?.recent;
  return (
    <div className="column page status-page">
      <h1 className="small-title">Status</h1>
      <p>Asked by your browser {at ? `at ${clock(at, true)} UTC by its own clock` : 'now'}. Everything but the desk’s own report is read from public services.</p>
      <p><button type="button" className="btn-line" onClick={ask} disabled={!deps}>Ask again</button></p>

      <h2>Services</h2>
      <ul className="probes" aria-live="polite">
        <Row s={desk.state} name="The desk’s own machine">{desk.state === 'ok' ? `${Math.round(desk.ms)} ms` : null}</Row>
        {list.map((p) => {
          const r = probes[p.id] ?? { state: 'asking' as const };
          return <Row key={p.id} s={r.state} name={p.name}>{r.state === 'ok' ? `${r.value}, ${Math.round(r.ms)} ms` : null}</Row>;
        })}
      </ul>

      <h2>The desk’s report</h2>
      {s ? (
        <dl className="rows">
          <div><dt>One-button runs</dt><dd>{MODE[s.mode]}{s.mode === 'paused' && s.reason ? `: ${s.reason}` : ''}</dd></div>
          <div><dt>Orders of /pay</dt><dd>{s.own.mode === 'full' ? 'full: /pay says when the next order can begin' : MODE[s.own.mode]}{s.own.mode === 'paused' && s.own.reason ? `: ${s.own.reason}` : ''}</dd></div>
          <div><dt>Left this hour</dt><dd className="num">{s.budget.hourLeft}</dd></div>
          <div><dt>Left today</dt><dd className="num">{s.budget.dayLeft}</dd></div>
          <div><dt>Queue</dt><dd><span className="num">{s.queue.running}</span> running, <span className="num">{s.queue.waiting}</span> of <span className="num">{s.queue.cap}</span> places taken</dd></div>
        </dl>
      ) : <p>{desk.state === 'asking' ? 'Asking…' : 'The live desk is not answering, so there is no report.'}</p>}

      <h2>Gas, read from BNB Chain</h2>
      {accounts.state === 'ok' ? (
        <>
          <dl className="rows">
            {accounts.value.gas.map((g) => (
              <div key={g.name}>
                <dt>{g.name}</dt>
                <dd><b className="num">{Number(bnb(g.wei)).toFixed(4)}</b> tBNB, {g.use} <Out className="tx" href={bscAddress(g.address)}>{short(g.address)} ↗</Out></dd>
              </div>
            ))}
            <div><dt>Contract</dt><dd>{accounts.value.paused ? 'paused: it takes no new orders' : 'open'}, <span className="num">{accounts.value.openOrders}</span> orders open</dd></div>
          </dl>
          <p className="fine">The desk’s stock of dollars is a ciphertext, so it is not shown here.</p>
        </>
      ) : <p>{accounts.state === 'asking' ? 'Asking…' : 'BNB Chain testnet did not answer your browser.'}</p>}

      <h2>Finished runs</h2>
      {recent ? (
        <>
          <p>
            <b className="num">{recent.finished}</b> one-button runs finished.{' '}
            {recent.runs.length ? <>The last ones{recent.medianSeconds !== null ? <>, half of them within <b className="num">{recent.medianSeconds} s</b></> : null}:</> : null}
          </p>
          <ol className="runs">
            {recent.runs.map((r) => (
              <li key={r.runId}>
                <a href={`/run/${r.runId}`}>{date(r.finishedAt)} {clock(r.finishedAt)} UTC</a>
                <span className="num">{r.seconds} s</span>
                <span><Out href={bscTx(r.reserveTx)}>lock ↗</Out> <Out href={zcashTx(r.txid)}>payment ↗</Out> <Out href={bscTx(r.settleTx)}>release ↗</Out></span>
              </li>
            ))}
          </ol>
        </>
      ) : <p>The desk does not report its finished runs now. Every lock and release is on <Out href={bscAddress(DESK)}>BscScan ↗</Out>.</p>}
    </div>
  );
}
