'use client';
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../lib/api';
import { deskReader } from '../lib/chain';
import { bscTx, zcashTx } from '../lib/config';
import { openReader } from '../lib/fhe';
import { clock, date } from '../lib/format';
import { checksOf, type CheckResult, fromRecorded, lastStep, REPLAY_SPEED, runCheck, startOf } from '../lib/recorded';
import { EXAMPLE, recorded, RECORDED_FILE } from '../lib/recorded-run';
import { Copy, Out, Stamp } from './bits';
import { Slip } from './slip';

const at = startOf(recorded);
const CHECKS = checksOf(recorded);
export const RECORDED_LABEL = `RECORDED · ${date(at)} ${clock(at)} UTC · not happening now`;

function Verify() {
  const [results, set] = useState<CheckResult[] | null>(null);
  const [busy, setBusy] = useState(false);
  // The front page links straight to this button: before the page's code runs, a click on it would be lost.
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);
  const run = async () => {
    setBusy(true);
    set([]);
    // Always the real networks, also when the page runs against the mock.
    const deps = { chain: deskReader(), zcash: api, open: openReader };
    for (const c of CHECKS) {
      const r = await runCheck(c, recorded, deps);
      set((have) => [...(have ?? []), r]);
    }
    setBusy(false);
  };
  const next = busy ? CHECKS[results?.length ?? 0] : undefined;
  return (
    <div className="verify" id="verify">
      <h3>Verify it yourself</h3>
      <p>
        Your browser reads chain 97 through a public server, now, and compares it with <a href={RECORDED_FILE}>the recorded file</a>. Then it asks Zama’s network to decrypt the two amounts
        with the key below. A browser cannot ask a Zcash server, so this site asks a public one for you. Nothing comes from the desk’s machine.
      </p>
      <button type="button" className="btn-line" onClick={() => void run()} disabled={!ready || busy}>{busy ? 'Checking…' : 'Check it now'}</button>
      <ol role="status">
        {(results ?? []).map((r) => (
          <li key={r.id} data-check={r.id} data-state={r.state}>
            <b>{r.state === 'ok' ? 'Holds' : r.state === 'failed' ? 'Does not hold' : 'Not checked'}</b> {r.what}
            <span className="fine">{r.detail}</span>
          </li>
        ))}
      </ol>
      {next ? <p className="fine">Now: {next.what}…{next.id === 'amounts' ? ' The first time this loads Zama’s code.' : ''}</p> : null}
      <p>
        This order’s checker key is public on purpose, so that you can decrypt it. It reads the two amounts of this one order, and no money of ours is on its address. For a real order only the payer has it, and whoever gets a private receipt from the payer.
      </p>
      <p className="fine">
        Published demo checker key <Copy value={recorded.publicOnPurpose.demoCheckerKey} what="published demo checker key" /> of address <Copy value={recorded.quote.checker} what="checker address" />
      </p>
      <p><a className="tall" href={`/receipt${EXAMPLE}`}>See this order as a private receipt</a></p>
      <p>
        Not checked here: what the shielded payment carried and to whom (only the payer’s or the desk’s viewing key can show that), and the step times, which the desk and our recording program wrote down{recorded.onward ? ', and the amount of the last payment' : ''}.
        For <Out href="https://github.com/kiencx/cipherramp#check-a-real-order-yourself">one other order</Out> we published the payer’s viewing key too, so there you can check the ZEC as well, with a command.
        See the payment on the <Out href={zcashTx(recorded.payment.txid)}>Zcash explorer</Out>, and the <Out href={bscTx(recorded.reserve.tx)}>lock</Out> and
        the <Out href={bscTx(recorded.settle.tx)}>release</Out> on BscScan.
      </p>
    </div>
  );
}

/** Recorded mode, docs/DESIGN-G2.md 2.4. `start` counts the clicks on a replay button outside of this component. */
export function RecordedPanel({ reason, start = 0, lead }: { reason?: ReactNode; start?: number; lead?: ReactNode }) {
  const [ms, setMs] = useState<number | null>(null);
  const top = useRef<HTMLDivElement | null>(null);
  const replaying = ms !== null;
  const play = useCallback(() => {
    setMs(0);
    top.current?.scrollIntoView({ block: 'start' });
  }, []);
  useEffect(() => {
    if (start > 0) play();
  }, [start, play]);
  useEffect(() => {
    if (!replaying) return;
    const from = Date.now();
    const i = setInterval(() => {
      const next = (Date.now() - from) * REPLAY_SPEED;
      setMs(next > lastStep(recorded) ? null : next);
    }, 200);
    return () => clearInterval(i);
  }, [replaying, start]);
  const model = useMemo(() => fromRecorded(recorded, ms ?? Infinity), [ms]);
  const now = useCallback(() => at, []);
  return (
    <div className="recorded" ref={top}>
      <div className="recorded-bar">{RECORDED_LABEL}</div>
      <div className="column">
        {reason ? <p className="reason">{reason}</p> : null}
        {lead}
        <div className="replay">
          {replaying ? (
            <button type="button" className="btn-line" onClick={() => setMs(null)}>Show the whole slip</button>
          ) : lead === undefined ? null : (
            <button type="button" className="btn" onClick={play}>Replay the recorded run</button>
          )}
          {replaying ? <span className="num" aria-hidden>+{Math.round(ms / 1000)} s, at {REPLAY_SPEED}× speed</span> : null}
        </div>
        <Slip
          model={model} now={now} openReader={openReader} follow={replaying}
          receipt={{ onDownload: null, verify: `pnpm verify ${recorded.source}` }}
          head={<div className="rec-stamp"><Stamp text="RECORDED" big tilt={-4} /><p>{date(at)} · {clock(at)} UTC · not happening now</p></div>}
        />
        <Verify />
      </div>
    </div>
  );
}
