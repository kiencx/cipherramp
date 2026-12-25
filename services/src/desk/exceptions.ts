// Payments a person has to look at: DESIGN section 9.3. The desk never pays them out and cannot refund them.
import { orderIdInMemo } from '../core/quote.ts';
import { type DeskDb, EXCEPTIONS } from './db.ts';

export interface ExceptionRow {
  class: string;
  txid: string;
  pool: string;
  index: number;
  zat: bigint;
  height: number | null;
  order: string | null;
  orderState: string | null;
}

export function listExceptions(db: DeskDb): ExceptionRow[] {
  const states = new Map(db.orders().map((o) => [o.orderId as string, o.state]));
  const linked = new Set(db.settlements().map((s) => (s.note ? `${s.note.txid}/${s.note.pool}/${s.note.index}` : '')));
  const rows: ExceptionRow[] = [];
  for (const p of db.payments()) {
    const order = orderIdInMemo(p.memo);
    const state = (order && states.get(order)) ?? null;
    // Fine by itself, but for an order whose reservation was never confirmed.
    const early = !linked.has(`${p.txid}/${p.pool}/${p.index}`) && (state === 'QUOTED' || state === 'RESERVE_SENT');
    if (!early && !(p.class && EXCEPTIONS.includes(p.class))) continue;
    rows.push({ class: early ? 'BEFORE_RESERVE' : p.class!, txid: p.txid, pool: p.pool, index: p.index, zat: p.zat, height: p.height, order, orderState: state });
  }
  return rows;
}
