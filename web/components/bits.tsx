'use client';
import { type CSSProperties, type ReactNode, useEffect, useRef, useState } from 'react';
import { short } from '../lib/format';
import { type Fact, maySee, type Viewer } from '../lib/visibility';

export const Out = ({ href, children, className, label }: { href: string; children?: ReactNode; className?: string; label?: string }) => (
  <a href={href} target="_blank" rel="noreferrer" className={className} aria-label={label}>
    {children}
  </a>
);

/** A hash or address, shortened in the middle; the whole of it goes to the clipboard. */
export function Copy({ value, what, head, tail }: { value: string; what: string; head?: number; tail?: number }) {
  const [done, setDone] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setDone(true);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setDone(false), 1500);
    } catch {
      // The full value is in the title.
    }
  };
  return (
    <button type="button" className="copy" title={value} onClick={() => void copy()} aria-label={`Copy ${what} ${value}`}>
      {done ? <span role="status">copied</span> : short(value, head, tail)}
    </button>
  );
}

/** A value this viewer may read, or a black bar of the same width. The value is not in the page when it is barred. */
export function Secret({ fact, viewer, value, unit = '', known = true, mark = false }: {
  fact: Fact; viewer: Viewer; value: string | null; unit?: string; known?: boolean; mark?: boolean;
}) {
  const width = value?.length ?? 8;
  const open = value !== null && maySee(viewer, fact) && (viewer !== 'you' || known);
  const u = unit && ` ${unit}`;
  if (!open) {
    return (
      <span className="nowrap">
        <span className="bar" style={{ width: `${width}ch` }} aria-hidden>
          {'█'.repeat(width)}
        </span>
        <span className="sr">{viewer === 'you' && maySee(viewer, fact) ? '(not read yet)' : '(hidden)'}</span>
        {u}
      </span>
    );
  }
  return (
    <span className="nowrap">
      {mark ? <mark className="lit">{value}</mark> : <b className="num">{value}</b>}
      {u}
    </span>
  );
}

/**
 * A stamp is a proof: it appears with a final transaction and is the link to it. `said`: this browser has not checked it
 * itself yet, so it is what the desk says, and looks like that.
 */
export function Stamp({ text, href, where, big = false, tilt = -4, said = false }: { text: string; href?: string; where?: string; big?: boolean; tilt?: number; said?: boolean }) {
  const inner = (
    <>
      {said ? <span className="stamp-where">the desk says</span> : null}
      <span className="stamp-text">{text}</span>
      {where ? <span className="stamp-where">{where} ↗</span> : null}
    </>
  );
  const props = { className: `stamp${big ? ' stamp-big' : ''}${said ? ' stamp-said' : ''}`, style: { '--tilt': `${tilt}deg` } as CSSProperties };
  return href ? (
    <a {...props} href={href} target="_blank" rel="noreferrer" aria-label={`${said ? 'The desk says: ' : ''}${text}. See the transaction on ${where}`} data-stamp={text} data-said={said || undefined}>
      {inner}
    </a>
  ) : (
    <div {...props}>{inner}</div>
  );
}

/** Counts seconds, in place of a spinner. Not announced to screen readers. */
export function useNow(now: () => number, running: boolean): number {
  const [t, set] = useState(now);
  useEffect(() => {
    set(now());
    if (!running) return;
    const i = setInterval(() => set(now()), 1000);
    return () => clearInterval(i);
  }, [now, running]);
  return t;
}
