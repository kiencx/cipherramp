// pnpm exceptions [--db FILE]     Lists payments that need a person, and alarms. Changes nothing.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { LOCAL, options } from '../core/config.ts';
import { DeskDb } from '../desk/db.ts';
import { listExceptions } from '../desk/exceptions.ts';

const { db: path } = options({ db: join(LOCAL, 'g1/live/desk.db') });
if (!existsSync(path)) throw new Error(`no database ${path}`);
const db = new DeskDb(path);
const rows = listExceptions(db);
for (const r of rows) {
  console.log(`${r.class.padEnd(14)} ${r.zat} zat  height ${r.height ?? '-'}  ${r.txid}/${r.pool}/${r.index}  order ${r.order ?? '-'} ${r.orderState ?? ''}`);
}
for (const a of db.alarms()) console.log(`ALARM ${new Date(a.at_ms).toISOString()} order ${a.order_id ?? '-'}: ${a.text}`);
console.log(`${rows.length} payment(s) to look at, ${db.alarms().length} alarm(s)`);
db.close();
