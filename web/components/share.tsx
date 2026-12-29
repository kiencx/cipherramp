'use client';
import { useEffect, useRef, useState } from 'react';

/** On the slip of a finished order. The link is made here, from the key this browser has; nothing is sent. */
export function ShareReceipt({ link }: { link: () => string | null }) {
  const [url, setUrl] = useState<string | null>(null);
  const [copied, setCopied] = useState<'no' | 'yes' | 'failed'>('no');
  const field = useRef<HTMLInputElement | null>(null);
  useEffect(() => field.current?.focus(), [url]);
  if (!url) return <button type="button" className="btn-line" onClick={() => setUrl(link())}>Make a private receipt link</button>;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(url);
      setCopied('yes');
    } catch {
      field.current?.select();
      setCopied('failed');
    }
  };
  return (
    <div className="share-link" role="group" aria-label="Private receipt link">
      <p><strong>Whoever has this link can read what this order paid.</strong> No wallet is needed. Without it, the public still sees a ciphertext.</p>
      <input ref={field} readOnly value={url} aria-label="Private receipt link" onFocus={(e) => e.currentTarget.select()} />
      <p className="pair">
        <button type="button" className="btn-line" onClick={() => void copy()}>Copy the link</button>
        <a className="tall" href={url} target="_blank" rel="noreferrer">Open it ↗</a>
      </p>
      <p role="status">{copied === 'yes' ? 'Copied.' : copied === 'failed' ? 'Your browser did not allow the copy. The link is selected: copy it by hand.' : null}</p>
      <p className="fine">
        It holds the checker key of this one order. That key reads the amount locked and the amount paid, and can move nothing. You cannot take the link back, so send it only to people who may know the amount.
      </p>
    </div>
  );
}
