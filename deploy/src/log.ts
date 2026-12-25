// One JSON line for each event of the deployment's own tools, for journald. As in services/src/core/loop.ts only known
// fields come out; the list is this folder's own, because the soak report reads these fields back.
// Never here: amounts, recipients, visitors' addresses, keys. Free text loses what looks like one of them.
import { safeText } from '../../services/src/core/loop.ts';

const ID = /^[0-9a-f]{32}$/;
/** Numbers, booleans and short words. */
const FIELDS = new Set([
  // The visitor of the soak
  'n', 'name', 's', 'ok', 'state', 'phase', 'seconds', 'quote', 'lock', 'arrival', 'problem', 'refused', 'retryAt', 'why', 'runs', 'good',
  // cr-doctor
  'unit', 'mode', 'openRuns', 'openOrders', 'exceptions', 'alarms', 'disk', 'usedMb', 'mb', 'restarts', 'active', 'load',
  // cr-alert and errors
  'text', 'error',
]);
type Plain = string | number | boolean | null;
/** Balances stand in cr-alert's words without a unit behind each. */
const noSums = (text: string) => text.replace(/\b\d+\.\d{2,}\b/g, '[n]').replace(/\b(about|reserver|settler|desk|has|payer) \d[\d.]*/g, '$1 [n]');
const plain = (v: unknown): Plain => (v === null || typeof v === 'number' || typeof v === 'boolean' ? v : noSums(safeText(typeof v === 'string' ? v : 'not a text')));

export function fieldsOf(data: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) {
    if (k === 'runId') out[k] = typeof v === 'string' && ID.test(v) ? v : null;
    else if (!FIELDS.has(k) || v === undefined) continue;
    else if (Array.isArray(v)) out[k] = v.slice(0, 20).map(plain);
    // One level: a number for each service. The names are ours.
    else if (v !== null && typeof v === 'object') out[k] = Object.fromEntries(Object.entries(v).slice(0, 10).map(([name, x]) => [name.slice(0, 20), typeof x === 'number' ? x : null]));
    else out[k] = plain(v);
  }
  return out;
}
export const log = (event: string, data: Record<string, unknown> = {}): void =>
  void process.stdout.write(`${JSON.stringify({ t: Date.now(), event, ...fieldsOf(data) })}\n`);
