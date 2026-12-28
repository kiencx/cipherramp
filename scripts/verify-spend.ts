// node scripts/verify-spend.ts evidence/g4-<time>-spend-<app>.json [--rpc URL]     (pnpm verify:spend)
// Needs no key and sends nothing. Exits 0 only if every check holds, those of `pnpm verify` for the order among them. Also
// says what it cannot check, the encrypted amounts first of all.
import { readFileSync } from 'node:fs';
import { makePublicClient } from '../services/src/bsc/chain.ts';
import { LIGHTWALLETD, LIVE_DEPLOYMENT, LIVE_RPC, loadDeployment, options } from '../services/src/core/config.ts';
import { Lightwalletd } from '../services/src/zcash/lightwalletd.ts';
import { verifySpend } from './spend/verify.ts';

const [file, ...rest] = process.argv.slice(2);
if (!file || file.startsWith('--')) throw new Error('usage: node scripts/verify-spend.ts <evidence file> [--rpc URL]');
const { rpc } = options({ rpc: '' }, rest);
const server = new Lightwalletd(LIGHTWALLETD);
const { checks, notChecked } = await verifySpend(JSON.parse(readFileSync(file, 'utf8')), { client: makePublicClient(rpc || LIVE_RPC), server, deployment: loadDeployment(LIVE_DEPLOYMENT) });
for (const c of checks) console.log(`${c.ok ? 'ok  ' : 'FAIL'} ${c.id}  ${c.detail}`);
for (const n of notChecked) console.log(`not checked: ${n.id}  ${n.why}`);
server.close();
process.exit(checks.every((c) => c.ok) ? 0 : 1);
