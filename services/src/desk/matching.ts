// Which note pays which order: DESIGN section 9.3. Pure functions; no I/O and no clock.
import { compareNotes, isShieldedPool, type NoteId } from '../core/nullifier.ts';
import type { ReceivedNote, Scan } from '../zcash/types.ts';
import type { OrderRow, PaymentClass, PaymentRow } from './db.ts';

/** R-W1: a payment arrives on the external scope of a shielded pool. Change and transparent receipts are neither. */
export const isPayment = (n: ReceivedNote): boolean => n.scope === 'external' && isShieldedPool(n.pool);

export const sameNote = (a: NoteId, b: NoteId): boolean => a.txid === b.txid && a.pool === b.pool && a.index === b.index;
const byHeight = (a: PaymentRow, b: PaymentRow) => a.height! - b.height! || compareNotes(a, b);

/**
 * So many blocks past the last allowed one, a payment that is still in no block is not waited for any more. Nodes of Zcash
 * replace no block that is deeper than this, so by then none can turn up in a block in which it would count.
 */
export const NEVER_MINED_BLOCKS = 100;

export interface Verdict {
  /** The one note that pays the order (R-W1 to R-W4), or null. */
  winner: PaymentRow | null;
  /** A note that could still become the winner is waiting to be mined. */
  waiting: boolean;
  classes: Map<PaymentRow, PaymentClass>;
}

/**
 * Judges every note whose memo names `order`. `linked` is the note already settled for this order, if any; with
 * `settled` true and no linked note, the order was settled for a note we no longer know. `scan` is how far the wallet has
 * read: anybody can send a note that is never mined, and it must not hold the order for ever. A scan that is behind or not
 * complete proves nothing, and without one every unmined payment is waited for.
 */
export function judge(order: OrderRow, notes: PaymentRow[], settled: boolean, linked: NoteId | null, scan: Scan | null = null): Verdict {
  const q = order.quote;
  const neverMined = scan !== null && scan.complete && scan.height >= q.payByHeight + NEVER_MINED_BLOCKS;
  const classes = new Map<PaymentRow, PaymentClass>();
  const paid = (n: PaymentRow): PaymentClass => (n.zat > q.zatoshi ? 'OVERPAID' : 'EXACT');
  const rest = (n: PaymentRow, winner: NoteId | null): PaymentClass =>
    winner?.txid === n.txid ? 'MULTI' : n.zat < q.zatoshi ? 'SHORT' : 'DUPLICATE';

  if (settled) {
    for (const n of notes) {
      if (linked && sameNote(n, linked)) classes.set(n, paid(n));
      else classes.set(n, n.orphaned ? 'ORPHANED' : rest(n, linked));
    }
    return { winner: null, waiting: false, classes };
  }
  const neverLocked = order.state === 'NO_INVENTORY' || order.state === 'RESERVE_FAILED';
  const closed = neverLocked || order.state === 'EXPIRE_SENT' || order.state === 'EXPIRED';
  const candidates: PaymentRow[] = [];
  let waiting = false;
  for (const n of notes) {
    if (n.orphaned) classes.set(n, 'ORPHANED');
    else if (n.usedOnChain) classes.set(n, 'DUPLICATE');
    else if (n.zat < q.zatoshi) classes.set(n, 'SHORT');
    else if (n.height === null) {
      classes.set(n, 'PENDING');
      waiting ||= !neverMined;
    } else if (n.height > q.payByHeight) classes.set(n, 'LATE');
    else if (closed) classes.set(n, 'UNFILLABLE');
    else candidates.push(n);
  }
  if (neverLocked) for (const [n, c] of classes) if (c !== 'ORPHANED') classes.set(n, 'UNFILLABLE');

  const winner = candidates.sort(byHeight)[0] ?? null;
  for (const n of candidates) classes.set(n, n === winner ? paid(n) : rest(n, winner));
  // A second note of the paying transaction is MULTI whatever its amount.
  if (winner) for (const n of notes) if (n !== winner && n.txid === winner.txid && !n.orphaned) classes.set(n, 'MULTI');
  return { winner, waiting, classes };
}
