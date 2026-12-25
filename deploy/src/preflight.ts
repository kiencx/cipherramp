// On the machine, before the units are switched on: the 18 checks of the services, and those of the machine itself.
// Reads public servers. Sends nothing, signs nothing.   sudo cr-tool preflight
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Address, isAddress } from 'viem';
import { deskChain, makePublicClient } from '../../services/src/bsc/chain.ts';
import { preflight } from '../../services/src/desk/preflight.ts';
import type { Checked } from '../../services/src/desk/verify.ts';
import { Lightwalletd } from '../../services/src/zcash/lightwalletd.ts';
import { differences, type Limits } from './facts.ts';
import { deskFacts, ETC, readJson } from './machine.ts';

const desk = deskFacts();
const here = readJson<Record<'reserver' | 'settler' | 'quoteSigner', Address> & { payer: string | null; viewingWallet?: boolean }>(`${ETC}/addresses.json`);
const client = makePublicClient(desk.rpcUrl);
const chain = deskChain(client, desk.desk);
const server = new Lightwalletd(desk.lightwalletd);
const missing = (['reserver', 'settler', 'quoteSigner'] as const).filter((r) => !isAddress(here[r] ?? ''));
if (missing.length) throw new Error(`no key on this machine for: ${missing.join(', ')}`);
const info = await chain.info();
const checks: Checked[] = await preflight({
  client, chain, server, watch: null, payout: 4_000_000n, simulated: desk.chain === 'sim', free: async () => BigInt(desk.inventory.free), // the owner's figure; this machine cannot decrypt it
  roles: { owner: info.owner, reserver: here.reserver, settler: here.settler, quoteSigner: here.quoteSigner },
});
server.close();
// As cr-tool keys wrote it down: this program may not look into the folders of the wallets.
checks.push({ id: 'viewing wallet', ok: here.viewingWallet === true, detail: here.viewingWallet ? 'made' : 'not made: sudo cr-tool keys import, or keys show if it is there' });
checks.push({ id: 'payer wallet', ok: Boolean(here.payer), detail: here.payer ? 'made' : 'not made: sudo cr-tool keys new-payer' });
checks.push({ id: 'no open orders', ok: info.openOrders === 0, detail: String(info.openOrders) });
const { limits } = readJson<{ limits: Limits }>(join(import.meta.dirname, '../../contracts/deployments/97.json'));
const parted = differences({ maxOrder: Number(info.maxOrder), maxSettlesPerHour: info.maxSettlesPerHour, gasDrip: String(info.gasDrip) }, limits);
checks.push({ id: 'limits', ok: parted.length === 0, detail: parted.length ? parted.join('; ').replaceAll('the website', 'the chain') : 'this release, and so the website, says what the chain says' });
const age = Math.round((Date.now() - desk.inventory.at) / 60_000);
checks.push({ id: 'inventory figure', ok: age < 24 * 60, detail: `${age} minutes old` });
checks.push({ id: 'certificate', ok: readFileSync(`${ETC}/api-cert.pem`, 'utf8').includes('BEGIN CERTIFICATE'), detail: `for ${desk.ip}` });
for (const c of checks) console.log(`${c.ok ? 'ok   ' : 'FAIL '} ${c.id}: ${c.detail}`);
console.log(`limits: ${info.maxOrder} base units an order, ${info.maxSettlesPerHour} releases an hour, ${info.maxOpenOrders} open orders`);
process.exit(checks.every((c) => c.ok) ? 0 : 1);
