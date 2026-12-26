'use client';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { encode } from 'uqr';
import { clock, group, zec } from '../lib/format';
import { NOIR_BLOCKS } from '../lib/config';
import type { SlipModel } from '../lib/slip';
import { paymentUri, zingoCommand } from '../lib/zip321';
import { HandedNote, NoirButton, type NoirState, useNoir } from './noir';

/** A code as one path: dark squares on the paper, with the quiet zone of four squares that readers need. */
function QrCode({ text, label }: { text: string; label: string }) {
  const { size, path } = useMemo(() => {
    const { data, size } = encode(text, { ecc: 'M', border: 4 });
    let path = '';
    data.forEach((row, y) => row.forEach((dark, x) => dark && (path += `M${x} ${y}h1v1h-1z`)));
    return { size, path };
  }, [text]);
  return (
    <svg className="qr" viewBox={`0 0 ${size} ${size}`} role="img" aria-label={label} shapeRendering="crispEdges">
      <path d={path} fill="currentColor" />
    </svg>
  );
}

/** The whole value, readable and selectable, and a button that copies it. */
function Field({ name, value, children }: { name: string; value: string; children?: ReactNode }) {
  const [state, set] = useState<'' | 'Copied' | 'Select it by hand'>('');
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = async () => {
    set(await navigator.clipboard.writeText(value).then(() => 'Copied' as const, () => 'Select it by hand' as const));
    clearTimeout(timer.current);
    timer.current = setTimeout(() => set(''), 2500);
  };
  return (
    <div className="field" data-field={name}>
      <dt>{name}</dt>
      <dd>
        <code>{value}</code>
        {children}
        <button type="button" className="btn-line" onClick={() => void copy()} aria-label={`Copy ${name.toLowerCase()}`}>{state || 'Copy'}</button>
        <span className="sr" role="status">{state}</span>
      </dd>
    </div>
  );
}

/** docs/DESIGN-G2.md 4.1: the link, the same link as a QR code, and the three values by hand. */
export function PaymentRequest({ request: r, until }: { request: NonNullable<SlipModel['request']>; until: number | null }) {
  const latest = useRef(r);
  useEffect(() => {
    latest.current = r;
    return () => {
      latest.current = { ...r, state: 'over' }; // gone from the page: not to be paid any more
    };
  }, [r]);
  const noir = useNoir(r, () => latest.current.state === 'open' && latest.current.left! >= NOIR_BLOCKS && !latest.current.again && !latest.current.seen && latest.current.memo === r.memo);
  // The wallet here named this very transaction: it is the visitor's own, and another payment could only be a second one.
  if (r.seen && noir.handed?.state === 'sent' && noir.handed.txid?.toLowerCase() === r.seen.toLowerCase()) return <HandedNote noir={noir} payBy={r.payByHeight} left={r.left} />;
  const seen = r.seen ? <SeenNote /> : null;
  if (r.state === 'height-asked') {
    return (
      <>
        {seen}
        <HandedNote noir={noir} payBy={r.payByHeight} left="asked" />
        <p role="status">Looking up how much time is left to pay…</p>
      </>
    );
  }
  if (r.state !== 'open') {
    return (
      <>
        {seen}
        <HandedNote noir={noir} payBy={r.payByHeight} left={null} />
        <p className="stop" role="alert">
          <strong>Do not pay now.</strong>{' '}
          {r.state === 'over' ? `Too little time is left for ${r.again || r.seen ? 'another' : 'a'} payment to be mined before the last allowed block. ${r.seen ? 'If the one that was seen gets into no block in time, the' : r.again ? 'The' : 'If nothing was paid, the'} lock goes back to the desk by itself.` : null}
          {r.state === 'height-unknown' ? 'Your browser cannot see the current Zcash height, so it cannot tell how much time is left. It keeps asking.' : null}
          {r.state === 'desk-silent' ? 'The live desk is not answering. This page keeps asking.' : null}
          {r.state === 'desk-blind' ? 'The desk cannot see new Zcash blocks right now. This page keeps asking.' : null}
          {r.again ? null : ' If you have paid already, leave this order in your browser: the release does not need this page.'}
        </p>
      </>
    );
  }
  // Most likely it is the visitor's own, so the request is folded; it may be a stranger's, so it is still there.
  if (seen) {
    return (
      <>
        {seen}
        <HandedNote noir={noir} payBy={r.payByHeight} left={r.left} offer={false} />
        <details>
          <summary>The payment request again, only if you have not paid</summary>
          <Request request={r} until={until} />
        </details>
      </>
    );
  }
  // Something arrived that cannot release the order. Another payment is possible and not asked for.
  if (r.again) {
    return (
      <>
        {noir.handed?.state === 'asked' ? <HandedNote noir={noir} payBy={r.payByHeight} left={null} /> : null}
        <details>
          <summary>The payment request again, if you choose to pay the full amount</summary>
          <Request request={r} until={until} />
        </details>
      </>
    );
  }
  if (noir.handed && noir.handed.state !== 'back') {
    return (
      <>
        <HandedNote noir={noir} payBy={r.payByHeight} left={r.left} />
        <details>
          <summary>The payment request again, if the wallet did not send it</summary>
          <Request request={r} until={until} />
        </details>
      </>
    );
  }
  return <Request request={r} until={until} noir={noir} />;
}

/** A payment that is in no block yet. Whose it is, nobody can tell from here. */
function SeenNote() {
  return (
    <div className="stop" role="status">
      <p><strong>A payment for this order was seen on Zcash. It is in no block yet.</strong></p>
      <p><strong>If you have paid, or approved a payment in your wallet, do not pay again.</strong> The one that was seen is then most likely yours. A second payment releases nothing and is not refunded automatically.</p>
      <p>If you have not paid, somebody else sent it. Anybody can send a payment with the number of this order, and it may never get into a block. Then your order is still unpaid.</p>
    </div>
  );
}

function Request({ request: r, until, noir }: { request: NonNullable<SlipModel['request']>; until: number | null; noir?: NoirState }) {
  const uri = paymentUri(r);
  return (
    <>
      <p>
        <strong>
          Pay before Zcash block <span className="num">{group(r.payByHeight)}</span> ({r.left === 1 ? '1 block' : `${r.left} blocks`} left, about {Math.max(1, Math.floor((r.left! * 25) / 60))} minutes).
        </strong>{' '}
        Pay the exact amount, in one shielded payment, with this memo. Less, later or without the memo is not released and not refunded automatically.
      </p>
      {noir ? <NoirButton noir={noir} left={r.left!} /> : null}
      <p><a className="btn" href={uri}>Open in a Zcash wallet</a></p>
      <figure>
        <QrCode text={uri} label="QR code of the same payment request" />
        <figcaption>The same request as a QR code. Your wallet must be on Zcash testnet.</figcaption>
      </figure>
      <dl className="fields">
        <Field name="Address" value={r.payTo} />
        <Field name="Amount" value={zec(r.zatoshi)}> <span>test ZEC</span></Field>
        <Field name="Memo" value={r.memo} />
        <Field name="Command for zingo-cli" value={zingoCommand(r)} />
      </dl>
      <p className="fine">
        The current Zcash height comes through this site from a public Zcash server, because a browser cannot ask one directly.
        {until ? ` Your dollars stay locked for you until ${clock(until * 1000)} UTC.` : null} You can close this page after you have paid.
      </p>
    </>
  );
}
