'use client';
import { type FocusEvent, type FormEvent, type MouseEvent, useEffect, useId, useRef, useState } from 'react';
import { getAddress, isAddress, isAddressEqual, zeroAddress } from 'viem';
import { DESK, OWN_ZAT, RATE, TOKEN } from '../lib/config';
import { preload } from '../lib/fhe';
import { about, bnb, clock, zec } from '../lib/format';
import { LIMITS } from '../lib/config';
import type { FullStatus as Status } from '../lib/api';
import { isOver } from '@cipherramp/protocol/api';
import type { Snapshot } from '../lib/run-session';
import { ownAmountError, ownPayout, parseZec } from '../lib/zip321';
import { useDeps } from './deps';
import { HandedContext, NoirSetup } from './noir';
import { Section, TrustList } from './sections';
import { LiveSlip, useRun } from './use-run';

export function addressError(text: string): string | null {
  const a = text.trim();
  if (!a) return 'Enter an address.';
  if (/^(u|z|t)(test|m|1|s|n)/i.test(a)) return 'That looks like a Zcash address. This field takes a BNB Chain address, 0x and 40 characters.';
  if (!/^0x[0-9a-f]{40}$/i.test(a)) return 'A BNB Chain address is 0x and 40 characters from 0 to 9 and a to f.';
  if (!isAddress(a)) return 'The capital letters of this address do not match its checksum. Copy it again.';
  if ([zeroAddress, DESK, TOKEN].some((x) => isAddressEqual(getAddress(a), x))) return 'Nobody could spend from this address. Enter one of your own.';
  return null;
}

/** Why no order can be started now. */
function whyNot(s: Status | 'asking' | 'silent', error: Snapshot['startError'], now: number): string | null {
  const full = (at: number | null) => `The desk is full right now.${at ? ` Next free slot in about ${about((at - now) / 1000)}.` : ''}`;
  if (error?.kind === 'visitor') return 'This network has used up its 3 orders for today.';
  if (error?.kind === 'open') return `This network has an order or a run that is not over. The next one can start when it is${error.retryAt ? `, by ${clock(error.retryAt)} UTC at the latest` : ''}.`;
  if (error?.kind === 'often') return 'This network asks the desk too often. Wait a minute.';
  if (error?.kind === 'paused') return `Orders are paused: ${error.reason ?? 'the desk is not ready'}.`;
  if (error?.kind === 'rejected') return 'The desk did not accept this order. Check the address and the amount.';
  if (error?.kind === 'global' || error?.kind === 'queueFull') return full(error.retryAt);
  if (error || s === 'silent') return 'The live desk is not answering. No order was started.';
  if (s === 'asking' || s.own.mode === 'live') return null;
  if (s.own.mode === 'paused') return `Orders are paused: ${s.own.reason ?? 'the desk is not ready'}.`;
  return full(s.own.nextSlotAt); // an order of one's own is never queued: the dollars are locked at once or not at all
}

function Remove({ onRemove, over }: { onRemove: () => void; over: boolean }) {
  const [sure, ask] = useState(false);
  if (!sure) return <button type="button" className="btn-line" onClick={() => (over ? onRemove() : ask(true))}>{over ? 'Remove this order and start another' : 'Remove this order from this browser'}</button>;
  return (
    <div role="alertdialog" aria-label="Remove this order?">
      <p>This page then forgets the checker key and cannot read the receipt any more. A private receipt link that you made still works. If you have paid, the release still goes to the address you entered.</p>
      <p className="pair">
        <button type="button" className="btn-line" onClick={onRemove}>Remove it</button>
        <button type="button" className="btn-line" autoFocus onClick={() => ask(false)}>Keep it</button>
      </p>
    </div>
  );
}

/** A field that comes filled in: entering it selects everything, so typing replaces it. A click inside it places the cursor, as usual. */
function useSelectOnEntry() {
  const entering = useRef(false);
  return {
    onFocus: (e: FocusEvent<HTMLInputElement>) => e.currentTarget.select(),
    onMouseDown: (e: MouseEvent<HTMLInputElement>) => { entering.current = document.activeElement !== e.currentTarget; },
    // Safari drops the selection when the button of the entering click is let go.
    onMouseUp: (e: MouseEvent<HTMLInputElement>) => { if (entering.current) e.preventDefault(); },
  };
}

export function PayPage() {
  const selectOnEntry = useSelectOnEntry();
  const deps = useDeps();
  const { session, run } = useRun(deps, true);
  const [status, setStatus] = useState<Status | 'asking' | 'silent'>('asking');
  const [looked, setLooked] = useState(false);
  const [address, setAddress] = useState('');
  const [amount, setAmount] = useState('0.0005');
  const [tried, setTried] = useState(false);
  const id = useId();
  const active = run.phase !== 'idle';

  useEffect(() => {
    if (!session) return;
    void session.resume().finally(() => setLooked(true));
    setLooked(true);
  }, [session]);
  useEffect(() => {
    if (!deps || active) return;
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    const ask = async () => {
      const s = await deps.api.status();
      if (stop) return;
      setStatus(s ?? 'silent');
      if (s && !deps.mock) preload();
      timer = setTimeout(() => void ask(), s ? 20_000 : 8_000);
    };
    void ask();
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [deps, active]);

  const orderId = run.signed?.quote.orderId;
  const zatoshi = parseZec(amount);
  const badAddress = addressError(address);
  const badAmount = ownAmountError(amount, zatoshi);
  const reason = whyNot(status, run.startError, typeof status === 'object' ? status.serverTime : Date.now());
  const closed = typeof status !== 'object' || (reason !== null && run.startError === null);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setTried(true);
    if (badAddress || badAmount || zatoshi === null) {
      document.getElementById(badAddress ? `${id}-to` : `${id}-zec`)?.focus();
      return;
    }
    if (session && !closed) void session.start({ recipient: getAddress(address.trim()), zatoshi });
  };
  const over = Boolean(run.view && isOver(run.view.state)) || run.phase === 'stopped';
  return (
    <>
      <div className="column page">
        <h1 className="small-title">Pay to my own address</h1>
        <p>
          You pay testnet ZEC from your own shielded wallet. The encrypted dollars go to any BNB Chain address you name. Your browser checks the lock before it shows you what to pay.
        </p>
        {active && session && deps ? (
          <div className="order">
            <HandedContext value={orderId ? { handed: run.handed, hand: (a) => session.hand(orderId, a), answered: (a, h) => session.answered(orderId, a, h) } : null}>
              <LiveSlip session={session} run={run} deps={deps} onAgain={() => session.reset()} />
            </HandedContext>
            <p className="fine">
              This browser keeps the checker key and the quote until you remove them, so you can close the page and come back.
              {run.view ? <> Others who have the link see <a href={`/run/${run.view.runId}`} target="_blank" rel="noopener">the public view ↗</a>.</> : null}
            </p>
            <Remove over={over} onRemove={() => { session.reset(); setTried(false); }} />
          </div>
        ) : looked ? (
          <form className="order order-form" onSubmit={submit} noValidate>
            <label htmlFor={`${id}-to`}>BNB Chain address that receives the dollars</label>
            <input
              id={`${id}-to`} value={address} onChange={(e) => setAddress(e.currentTarget.value)} placeholder="0x…" autoComplete="off" autoCapitalize="none" spellCheck={false}
              aria-invalid={tried && badAddress !== null} aria-describedby={`${id}-to-note`}
            />
            <p className="fine" id={`${id}-to-note`}>{tried && badAddress ? <strong role="alert">{badAddress}</strong> : 'Yours, a hardware wallet’s or a friend’s. What is released there cannot be called back.'}</p>
            <label htmlFor={`${id}-zec`}>Amount in test ZEC</label>
            <input
              id={`${id}-zec`} value={amount} onChange={(e) => setAmount(e.currentTarget.value)} {...selectOnEntry} inputMode="decimal" autoComplete="off"
              aria-invalid={badAmount !== null} aria-describedby={`${id}-zec-note`}
            />
            <p className="fine" id={`${id}-zec-note`}>
              {badAmount ? <strong role="alert">{badAmount}</strong> : `From ${zec(BigInt(OWN_ZAT.min))} to ${zec(BigInt(OWN_ZAT.max))}.`}
            </p>
            <p className="deal" aria-live="polite">
              {zatoshi !== null && !badAmount ? <><b className="num">{zec(zatoshi)}</b> test ZEC → <b className="num">{ownPayout(zatoshi)}</b> cUSDCMock</> : ' '}
            </p>
            <p className="fine">Fixed demo rate: {String(RATE / 1_000_000n)} per ZEC. {bnb(LIMITS.gasDrip)} tBNB for gas comes with it.</p>
            <NoirSetup />
            <button type="submit" className="btn" disabled={closed || !session}>Lock the dollars and show me what to pay</button>
            <p className="status" role="status">
              {reason ?? (status === 'asking' ? 'Asking the desk…' : 'Nothing is paid by this button.')}
            </p>
            {reason ? <p><a className="tall" href="/recorded">Watch a recorded real run →</a></p> : null}
          </form>
        ) : null}
      </div>
      <Section title="What you still have to trust" id="trust"><TrustList /></Section>
    </>
  );
}
