'use client';
import { useState } from 'react';
import { COLUMNS, ROWS } from '../lib/visibility';

/** "Who can see what". On a phone each fact is a row that opens; on a wide screen, and without scripts, all is open.
 *  Explicit roles: laid out as blocks, the table would lose its meaning for screen readers. */
export function SightTable() {
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const all = open.size === ROWS.length;
  const flip = (fact: string) =>
    setOpen((have) => {
      const next = new Set(have);
      if (!next.delete(fact)) next.add(fact);
      return next;
    });
  return (
    <>
      <button type="button" className="btn-line narrow" aria-expanded={all} onClick={() => setOpen(new Set(all ? [] : ROWS.map((r) => r.fact)))}>
        {all ? 'Close all rows' : 'Open all rows'}
      </button>
      <table className="sight" role="table">
        <thead role="rowgroup">
          <tr role="row">
            <th scope="col" role="columnheader">Fact</th>
            {COLUMNS.map((c) => <th key={c} scope="col" role="columnheader">{c}</th>)}
          </tr>
        </thead>
        <tbody role="rowgroup">
          {ROWS.map((r) => (
            <tr key={r.fact} role="row" data-open={open.has(r.fact)}>
              <th scope="row" role="rowheader">
                <span className="wide">{r.what}</span>
                <button type="button" className="narrow" aria-expanded={open.has(r.fact)} onClick={() => flip(r.fact)}>{r.what}</button>
              </th>
              {r.cells.map((c, i) => (
                <td key={COLUMNS[i]!} role="cell" className={/^yes/.test(c) ? 'yes' : c === '–' ? 'na' : undefined}>
                  <span className="col" aria-hidden>{COLUMNS[i]}</span>
                  <span>{c}</span>
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}
