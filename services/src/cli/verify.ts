// pnpm verify <evidence file or receipt> [--rpc URL]     Needs no key: at most it uses those that the file publishes. Exits 0 only if every check holds. Also says what it cannot check.
import { readFileSync } from 'node:fs';
import type { Address, Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { makePublicClient } from '../bsc/chain.ts';
import { decryptSoon, zamaFhe } from '../bsc/fhe.ts';
import { LIGHTWALLETD, LIVE_DEPLOYMENT, LIVE_RPC, loadDeployment, options } from '../core/config.ts';
import { verifyEvidence } from '../desk/verify.ts';
import { Lightwalletd } from '../zcash/lightwalletd.ts';

const [file, ...rest] = process.argv.slice(2);
if (!file || file.startsWith('--')) throw new Error('usage: pnpm verify <evidence file> [--rpc URL]');
const { rpc } = options({ rpc: '' }, rest);
const evidence = JSON.parse(readFileSync(file, 'utf8')) as { simulated?: unknown } | null;
if (evidence?.simulated) {
  console.log('SIMULATED: the BNB Chain half of this file comes from a local fork, not from the public testnet.');
  if (!rpc) throw new Error('its transactions exist only on that fork; pass --rpc while the fork is running');
}
const server = new Lightwalletd(LIGHTWALLETD);
/** With patience: Zama's testnet is slow at times. */
const open = (key: Hex) => {
  const fhe = zamaFhe(privateKeyToAccount(key), rpc || LIVE_RPC, false);
  return { decrypt: (handle: Hex, contract: Address) => decryptSoon(fhe, handle, contract) };
};
const { checks, notChecked } = await verifyEvidence(evidence, { client: makePublicClient(rpc || LIVE_RPC), server, open, deployment: loadDeployment(LIVE_DEPLOYMENT) });
for (const c of checks) console.log(`${c.ok ? 'ok  ' : 'FAIL'} ${c.id}  ${c.detail}`);
for (const n of notChecked) console.log(`not checked: ${n.id}  ${n.why}`);
server.close();
process.exit(checks.every((c) => c.ok) ? 0 : 1);
