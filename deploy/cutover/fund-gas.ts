// Test BNB from the cold owner key to the three that pay gas, on the laptop. NEEDS THE OWNER'S YES. Without
// --owner-said-yes 97 it only shows what it would send.
//   node deploy/cutover/fund-gas.ts [--to 0.03,0.03,0.09]     what reserver, settler and desk shall HOLD afterwards
// It tops up to these amounts, so a second run after a broken one sends only what is missing; it does not start while a
// transaction of the owner is on its way. The addresses are the contract's own of this moment: nothing is typed.
import { readFileSync } from 'node:fs';
import { createWalletClient, formatEther, getAddress, http, parseEther } from 'viem';
import { bscTestnet } from 'viem/chains';
import { assertChain } from '../../scripts/environment.ts';
import { deskChain, gasPrice, makePublicClient } from '../../services/src/bsc/chain.ts';
import { LIVE_DEPLOYMENT, LIVE_RPC, loadAccount, LOCAL, options } from '../../services/src/core/config.ts';
import { errorText } from '../../services/src/core/util.ts';

process.on('uncaughtException', (e) => {
  console.error(errorText(e));
  process.exit(1);
});
const MOST = parseEther('0.15'); // in one run, whatever --to says
const o = options({ to: '0.03,0.03,0.09', 'owner-said-yes': '' });
const desk = getAddress((JSON.parse(readFileSync(LIVE_DEPLOYMENT, 'utf8')) as { desk: string }).desk);
const client = makePublicClient(LIVE_RPC);
await assertChain(client, true);
const info = await deskChain(client, desk).info();
const amounts = o.to.split(',').map((x) => parseEther(x));
const [reserver, settler, forDesk] = amounts;
if (amounts.length !== 3 || reserver === undefined || settler === undefined || forDesk === undefined) throw new Error('--to: three amounts, for reserver, settler and desk');
const owner = loadAccount(LOCAL, 'owner');
if (owner.address !== info.owner) throw new Error('the key here is not the owner of the desk');

const [mined, sent] = await Promise.all((['latest', 'pending'] as const).map((blockTag) => client.getTransactionCount({ address: owner.address, blockTag })));
if (mined !== sent) throw new Error('a transaction of the owner is not mined yet; look at it first');
const plan = await Promise.all([
  { name: 'reserver', to: info.reserver, want: reserver }, { name: 'settler', to: info.settler, want: settler }, { name: 'desk', to: desk, want: forDesk },
].map(async (p) => {
  const has = await client.getBalance({ address: p.to, blockTag: 'pending' });
  return { ...p, has, value: p.want > has ? p.want - has : 0n };
}));
const sum = plan.reduce((a, p) => a + p.value, 0n);
const held = await client.getBalance({ address: owner.address });
for (const p of plan) console.log(`${p.name.padEnd(9)}${p.to}  has ${formatEther(p.has)}, gets ${formatEther(p.value)} tBNB`);
console.log(`in all ${formatEther(sum)} tBNB; the owner ${owner.address} has ${formatEther(held)}`);
if (sum > MOST) throw new Error(`more than ${formatEther(MOST)} in one run`);
if (held < sum + parseEther('0.001')) throw new Error('the owner does not have that much and its gas');
if (o['owner-said-yes'] !== '97') {
  console.log('nothing was sent. It needs the owner’s yes, and then the option --owner-said-yes 97');
  process.exit();
}
const wallet = createWalletClient({ account: owner, chain: bscTestnet, transport: http(LIVE_RPC, { timeout: 60_000 }) });
for (const p of plan) {
  if (p.value === 0n) continue;
  const hash = await wallet.sendTransaction({ to: p.to, value: p.value, type: 'legacy', gasPrice: await gasPrice(client) });
  console.log(`sent: ${p.name} ${hash}`);
  const r = await client.waitForTransactionReceipt({ hash, timeout: 90_000 });
  if (r.status !== 'success') throw new Error(`${p.name}: ${r.status}`);
}
for (const p of plan) console.log(`${p.name} holds ${formatEther(await client.getBalance({ address: p.to }))} tBNB`);
