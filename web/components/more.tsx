'use client';
import { createContext, type ReactNode, useContext } from 'react';

/** True while the front page has a run of its own: whoever has bought from the desk sees every limit without a click. */
export const RunHere = createContext(false);

export const More = ({ label, children }: { label: string; children: ReactNode }) => (
  <details className="more" open={useContext(RunHere) || undefined}>
    <summary>{label}</summary>
    {children}
  </details>
);
