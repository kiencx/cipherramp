// For the test of deploy/ in a container: what lies outside the machine, on this Mac. A local fork of chain 97 with a desk
// and keys of its own, and the made-up Zcash network of sim/. Costs nothing and touches no public network but for reads.
//   CIPHERRAMP_LOCAL=<scratch folder> node deploy/test/sim-host.ts <name of this Mac as the container sees it>
// Writes <scratch>/deploy-test/<n>/host.json and stays until Ctrl-C.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Hex } from 'viem';
import { simulatedEnvironment } from '../../scripts/environment.ts';
import { LOCAL, REPO } from '../../services/src/core/config.ts';
import { DEMO_LIMITS } from '../../services/src/core/constants.ts';
import { toJson } from '../../services/src/core/util.ts';
import { readFileSync } from 'node:fs';
import { startZcashStandIn } from '../../sim/zcash.ts';

if (!process.env.CIPHERRAMP_LOCAL) throw new Error('set CIPHERRAMP_LOCAL to a scratch folder: this must not see the real keys');
const from = process.argv[2] ?? '127.0.0.1';
const payTo = /export const PAY_TO = '(utest1[0-9a-z]+)'/.exec(readFileSync(join(REPO, 'web/lib/config.ts'), 'utf8'))![1]!;
const name = `t${Date.now()}`;
const env = await simulatedEnvironment(name, 500_000_000n, { folder: 'deploy-test', limits: { ...DEMO_LIMITS, maxSettlesPerHour: 60 } });
const zcash = await startZcashStandIn(payTo, 5000);
zcash.network.fund('utest1simulatedpayer', Array<number>(8).fill(1_250_000));
const dir = join(LOCAL, 'deploy-test', name);
const deployBlock = Number((await env.client.getTransactionReceipt({ hash: env.deployTx as Hex })).blockNumber);
const seen = (url: string) => url.replace('127.0.0.1', from);
// What the operator's own folder holds in life, made for this test: the three files of the cut-over.
mkdirSync(join(dir, 'wallets'), { recursive: true, mode: 0o700 });
writeFileSync(join(dir, 'wallets/desk.ufvk.json'), toJson({ ufvk: 'uviewtestsimulated', birthday: 1 }), { mode: 0o600 });
writeFileSync(join(LOCAL, 'deploy-test/facts.json'), toJson({ chain: 'sim', desk: env.config.desk, deployBlock, rpcUrl: seen(env.config.rpcUrl), lightwalletd: seen(zcash.lightwalletd), payTo }));
// In the place of contracts/deployments/97.json, for push.sh (CR_DEPLOYMENT) and owner-tx.ts (--deployment).
const i = await env.chain.info();
writeFileSync(join(LOCAL, 'deploy-test/97.json'), toJson({
  chainId: 97, deployBlock, deployTx: env.deployTx, desk: env.config.desk,
  limits: { gasDrip: i.gasDrip, maxOpenOrders: i.maxOpenOrders, maxOrder: Number(i.maxOrder), maxSettlesPerHour: i.maxSettlesPerHour },
  roles: { owner: i.owner, quoteSigner: i.quoteSigner, reserver: i.reserver, settler: i.settler },
}));
writeFileSync(join(LOCAL, 'deploy-test/host.json'), toJson({
  dir, desk: env.config.desk, rpcUrl: env.config.rpcUrl, lightwalletd: zcash.lightwalletd, control: zcash.control, controlSeen: seen(zcash.control), deployTx: env.deployTx,
}), { mode: 0o600 });
console.log(`ready: ${dir}`);
for (const s of ['SIGINT', 'SIGTERM'] as const) process.on(s, () => (zcash.stop(), env.close(), process.exit(0)));
// sim/zcash.ts answers a call whose caller has just gone (a watcher that was killed): that must not end the whole network.
process.on('uncaughtException', (e: NodeJS.ErrnoException) => {
  console.error(e.message);
  if (e.code !== 'ERR_HTTP2_INVALID_STREAM') process.exit(1);
});
