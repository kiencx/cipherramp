'use client';
import { createContext, useContext, useEffect, useRef, useState } from 'react';
import { NOIR_BLOCKS } from '../lib/config';
import { group } from '../lib/format';
import type { Handed, Noir, Outcome, Said } from '../lib/noir';
import { findNoir, payWithNoir, saidAbout } from '../lib/noir';
import type { Request } from '../lib/zip321';

/** Given by /pay, where the order is this browser's own. Without it there is no button. */
export const HandedContext = createContext<{
  handed: Handed | null;
  hand: (attempt: string) => boolean;
  answered: (attempt: string, h: Handed | null) => void;
} | null>(null);

function said(o: Outcome): string | null {
  if (o.kind === 'declined') return 'You declined in Noir Wallet. Nothing was sent.';
  if (o.kind === 'mainnet') return 'Noir Wallet is not on Zcash testnet. Turn on Testnet Mode under Settings, Developer Settings. Nothing was sent.';
  if (o.kind === 'closed') return 'When the wallet was connected, this order could not be paid safely any more: too few blocks were left, a payment for it had been seen, or the height or the desk could not be read. This click sent nothing.';
  if (o.kind === 'pending') return 'Noir Wallet still shows an earlier request of this site. Decline it there, then try again. This click sent nothing.';
  if (o.kind === 'already') return 'This order was handed to the wallet from another tab, or removed there, or this browser could not note it down. This click sent nothing.';
  if (o.kind === 'failed') return `Noir Wallet could not do this: ${o.why}. This click sent nothing.`;
  return o.kind === 'unknown' ? `Its answer: ${o.why}.` : null;
}

/** Lives as long as the order is on the page: the button goes away while the wallet has the payment, its answer must not. */
export function useNoir(request: Request, open: () => boolean) {
  const order = useContext(HandedContext);
  const [noir, setNoir] = useState<Noir | null>(null);
  const [busy, setBusy] = useState(false);
  const [last, setLast] = useState<Said | null>(null);
  const once = useRef(false); // a second click can come before React has disabled the button
  const wanted = order !== null;
  useEffect(() => {
    if (!wanted) return;
    let stop = false;
    findNoir().then((n) => !stop && setNoir(n), () => {}); // without the adapter the other ways to pay remain
    return () => {
      stop = true;
    };
  }, [wanted]);
  const pay = async () => {
    if (once.current || !noir || !order) return;
    once.current = true;
    setBusy(true);
    setLast(null);
    const attempt = crypto.randomUUID();
    const before = order.handed;
    let handed = false;
    try {
      const o = await payWithNoir(noir, request, open, () => (handed = order.hand(attempt)));
      if (o.kind === 'sent') order.answered(attempt, { state: 'sent', txid: o.txid, attempt });
      // After the visitor's own word the earlier request may still be open in the wallet: its warning stays.
      else if (handed && o.kind !== 'unknown') order.answered(attempt, before?.state === 'back' ? { ...before, attempt } : null);
      const text = said(o);
      setLast(text === null ? null : { text, attempt, before: before?.attempt ?? null });
    } finally {
      setBusy(false);
      once.current = false;
    }
  };
  const { handed = null } = order ?? {};
  const forget = () => {
    setLast(null);
    if (handed) order?.answered(handed.attempt, { ...handed, state: 'back' });
  };
  return { handed, found: noir !== null, busy, text: saidAbout(last, handed), pay, forget };
}
export type NoirState = ReturnType<typeof useNoir>;

/** Only where Noir Wallet is installed. */
export function NoirButton({ noir, left }: { noir: NoirState; left: number }) {
  if (!noir.found) return null;
  const late = left < NOIR_BLOCKS && !noir.busy;
  return (
    <div className="noir">
      {noir.handed?.state === 'back' ? (
        <p className="stop"><strong>This order was handed to Noir Wallet before.</strong> If the wallet still shows that request, decline it. Approve only one: a second payment is not refunded.</p>
      ) : null}
      {late ? null : <button type="button" className="btn" disabled={noir.busy} onClick={() => void noir.pay()}>{noir.busy ? 'Look at Noir Wallet…' : 'Pay with Noir Wallet'}</button>}
      <p className="fine" role="status">
        {noir.text ?? (late ? `Fewer than ${NOIR_BLOCKS} blocks are left. That can be too few for the wallet’s two questions, so the button for Noir Wallet is gone.`
          : 'The wallet asks twice: to connect, and to send. It then shows this page your addresses; the page sends them nowhere.')}
      </p>
    </div>
  );
}

/** Instead of the request, once the wallet has been handed the payment. `left` is null when it must not be paid now, and 'asked' until that is known. `offer`: whether the button can come back. */
export function HandedNote({ noir, payBy, left, offer = true }: { noir: NoirState; payBy: number; left: number | null | 'asked'; offer?: boolean }) {
  const { handed } = noir;
  if (!handed || handed.state === 'back') return null;
  if (handed.state === 'sent') {
    return (
      <div className="stop" role="status">
        <p><strong>Noir Wallet says it sent your payment. Do not pay again.</strong> The desk usually sees a payment within a minute or two. If the wallet shows another request of this order, decline it.</p>
        <p className="fine">Transaction, as the wallet names it: <code>{handed.txid}</code></p>
      </div>
    );
  }
  return (
    <div className="stop" role="status">
      <p><strong>Your payment was handed to Noir Wallet.</strong> {noir.busy ? null : (noir.text ?? 'This page does not know what became of it.')}</p>
      {left === 'asked' ? null : left === null || left < NOIR_BLOCKS ? (
        <p><strong>If the wallet still shows the request, decline it.</strong> A payment approved now may come too late, and is then not refunded automatically.</p>
      ) : (
        <p>{noir.busy ? 'Approve it there' : 'If the wallet still shows the request, approve it there'} before Zcash block <span className="num">{group(payBy)}</span>: {left === 1 ? '1 block' : `${left} blocks`} left, about {Math.max(1, Math.floor((left * 25) / 60))} minutes.</p>
      )}
      {noir.busy ? null : (
        <>
          <p>Look under Activity in the wallet before you pay again: the payment may have been sent.</p>
          {offer && noir.found && typeof left === 'number' ? <p><button type="button" className="btn-line" onClick={noir.forget}>The wallet sent nothing: offer the button again</button></p> : null}
        </>
      )}
    </div>
  );
}

/** What it takes to use Noir Wallet on testnet, on the form: the wallet has to be ready before the order's time runs. */
export function NoirSetup() {
  return (
    <details className="setup">
      <summary>Paying with Noir Wallet: set it up first</summary>
      <p>Eight orders were paid this way with versions 2.3.0 to 2.3.2, from 25 to 31 December 2026. Use a wallet made for tests.</p>
      <ol>
        <li>In the wallet, turn on Testnet Mode under Settings, Developer Settings.</li>
        <li>With version 2.3.0, turn off Sidebar in the wallet’s Settings. In the sidebar that version shows Retry instead of Confirm for a payment a site asks for; its makers changed this in 2.3.1.</li>
        <li>Leave the Zcash testnet server on Auto. If the balance stays unavailable for ten minutes, the wallet’s own server may be down, as on 24 December 2026: set <code>https://zcash-testnet.chainsafe.dev</code> instead. Then use Resync Zcash in the wallet’s Zcash settings, with the date or block of the wallet’s first test ZEC.</li>
        <li>Wait until the wallet shows test ZEC you can spend. Then lock the dollars here: you have about 15 minutes to pay.</li>
      </ol>
    </details>
  );
}
