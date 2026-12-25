// The owner's transactions, on the laptop, with the cold owner key. EACH ONE NEEDS THE OWNER'S YES. Without
// --owner-said-yes 97 it only shows what it would send.
//   node deploy/cutover/owner-tx.ts --action orders                  lists the orders that are open on chain; sends nothing
//   … --action limits [--limits 2000000,20,200000000000000,20]       also written to contracts/deployments/97.json
//   … --action roles --reserver 0x… --settler 0x… [--quote-signer 0x…]     the same
//   … --action pause | resume                                        no new reservations; open orders go on
//   … --action expire --order 0x…[,0x…] | --order all                gives locks back that are past their time
//   … --owner-said-yes 97     sends it and waits for the receipt
// limits and roles refuse while orders are open. --with-open-orders N, where N is their number, overrides that.
import { readFileSync } from 'node:fs';
import { formatEther, getAddress, type Hex, isAddress, isAddressEqual } from 'viem';
import { assertChain } from '../../scripts/environment.ts';
import { deskAbi } from '../../services/src/bsc/abi.ts';
import { deskChain, gasPrice, makePublicClient } from '../../services/src/bsc/chain.ts';
import { LIVE_DEPLOYMENT, LIVE_RPC, loadAccount, LOCAL, options } from '../../services/src/core/config.ts';
import { errorText, toJson, writeFileAtomic } from '../../services/src/core/util.ts';
import { sendCall } from '../../services/src/desk/owner.ts';
import { lineOf, openOrders } from '../src/orders.ts';

process.on('uncaughtException', (e) => {
  console.error(errorText(e));
  process.exit(1);
});
// --rpc, --keys and --deployment are for the rehearsal on a local fork; there the owner is a throwaway key.
const o = options({
  action: '', limits: '2000000,20,200000000000000,20', reserver: '', settler: '', 'quote-signer': '', order: '', 'with-open-orders': '', 'owner-said-yes': '',
  rpc: LIVE_RPC, keys: LOCAL, deployment: LIVE_DEPLOYMENT,
});
const file = JSON.parse(readFileSync(o.deployment, 'utf8')) as {
  chainId: number; desk: string; deployBlock: number; limits: Record<string, unknown>; roles: Record<string, string>; history?: object[];
};
const desk = getAddress(file.desk);
const client = makePublicClient(o.rpc);
await assertChain(client, o.rpc === LIVE_RPC);
const i = await deskChain(client, desk).info();
// Pausing is for an emergency and changes no order, so it goes on without the list.
const { now, orders } = await openOrders(client, desk, file.deployBlock).catch((e) => {
  if (o.action !== 'pause') throw e;
  console.log(`which orders are open could NOT be read (${errorText(e)}). The contract counts ${i.openOrders}. Try --action orders again after this`);
  return { now: 0, orders: [] };
});
const show = (list: typeof orders) => list.forEach((x) => console.log(`  ${lineOf(x, now)}; for ${x.recipient}`));

/** What is sent, one after the other. `after` goes into the deployment file. */
let calls: { functionName: string; args: readonly unknown[] }[];
let after: { limits?: Record<string, unknown>; roles?: Record<string, string> } | null = null;

/** Limits and roles can change under an open order, but only when the owner has read what that does. */
function openOrdersAllowed(consequence: string): void {
  if (orders.length === 0) return;
  console.log(`${orders.length} order(s) are open:`);
  show(orders);
  console.log(consequence);
  if (o['with-open-orders'] !== String(orders.length)) throw new Error(`wait until each is released or expired, or say that you have read this: --with-open-orders ${orders.length}`);
}

if (o.action === 'orders') {
  console.log(`desk ${desk}: ${orders.length} open order(s)${i.paused ? ', paused' : ''}`);
  show(orders);
  process.exit();
} else if (o.action === 'limits') {
  const p = o.limits.split(',');
  if (p.length !== 4 || p.some((x) => !/^\d{1,18}$/.test(x))) throw new Error('--limits is maxOrder,maxOpenOrders,gasDrip,maxSettlesPerHour');
  const [maxOrder, maxOpen, drip, perHour] = p as [string, string, string, string];
  // DESIGN-G2 7.1: what thieves of the hot keys can take in an hour.
  if (BigInt(maxOrder) * BigInt(perHour) > 120_000_000n) throw new Error('this would allow more than 120 cUSDCMock an hour to a thief of the hot keys');
  openOrdersAllowed('They keep the amount and the gas they were reserved with. The hourly limit counts for their release as well.');
  calls = [{ functionName: 'setLimits', args: [BigInt(maxOrder), Number(maxOpen), BigInt(drip), Number(perHour)] }];
  after = { limits: { gasDrip: drip, maxOpenOrders: Number(maxOpen), maxOrder: Number(maxOrder), maxSettlesPerHour: Number(perHour) } };
  console.log(`now:  ${i.maxOrder},${i.maxOpenOrders},${i.gasDrip},${i.maxSettlesPerHour}`);
} else if (o.action === 'roles') {
  if (!isAddress(o.reserver) || !isAddress(o.settler)) throw new Error('--reserver and --settler are the two addresses that the machine printed');
  if (o['quote-signer'] && !isAddress(o['quote-signer'])) throw new Error('--quote-signer is an address');
  const [reserver, settler, quoteSigner] = [getAddress(o.reserver), getAddress(o.settler), getAddress(o['quote-signer'] || i.quoteSigner)];
  if (new Set([i.owner, reserver, settler, quoteSigner].map((a) => a.toLowerCase())).size !== 4) throw new Error('two roles would share an address');
  if (!isAddressEqual(settler, i.settler)) {
    openOrdersAllowed([
      'After this the settler of now can neither release nor expire them. The new settler can, but its desk does it only for',
      'orders in its own database. For every other one: whoever has paid gets NOTHING, and the lock stays until the owner',
      'gives it back after its time: --action expire. Which of them are paid: sudo cr-check on the machine that made them.',
    ].join('\n'));
  }
  calls = [{ functionName: 'setRoles', args: [reserver, settler, quoteSigner] }];
  after = { roles: { owner: i.owner, quoteSigner, reserver, settler } };
  console.log(`now:  reserver ${i.reserver}, settler ${i.settler}, quote signer ${i.quoteSigner}`);
  if (!isAddressEqual(quoteSigner, i.quoteSigner)) console.log('A NEW QUOTE SIGNER: `pnpm verify` and the recorded run on the website compare with the signer of now, and will refuse everything signed before.');
} else if (o.action === 'pause' || o.action === 'resume') {
  const paused = o.action === 'pause';
  if (i.paused === paused) throw new Error(`the desk is ${paused ? 'paused' : 'not paused'} already`);
  if (paused) console.log(`This stops new reservations and deposits. ${i.openOrders} open order(s) can still be released, also by a thief of the settler key: only new roles stop that.`);
  calls = [{ functionName: 'setPaused', args: [paused] }];
} else if (o.action === 'expire') {
  const wanted = o.order === 'all' ? orders.filter((x) => x.expiry < now) : o.order.toLowerCase().split(',').map((id) => {
    const found = orders.find((x) => x.orderId.toLowerCase() === id);
    if (!found) throw new Error(`${id || '--order'} is not an open order; --action orders lists them`);
    if (found.expiry >= now) throw new Error(`${lineOf(found, now)}: not before that`);
    return found;
  });
  if (wanted.length === 0) throw new Error(`none of the ${orders.length} open order(s) is past its time`);
  console.log(`gives the locks of ${wanted.length} order(s) back to the inventory:`);
  show(wanted);
  console.log('Whoever has PAID one of them then gets nothing for good. Look first: sudo cr-check on the machine (paid orders, UNMATCHED payments).');
  calls = wanted.map((x) => ({ functionName: 'expire', args: [x.orderId as Hex] }));
} else throw new Error('--action is orders, limits, roles, pause, resume or expire');
for (const c of calls) console.log(`then: ${c.functionName}(${c.args.join(', ')}) on ${desk}`);

const owner = loadAccount(o.keys, 'owner');
if (!isAddressEqual(owner.address, i.owner)) throw new Error('the key in this folder does not own the desk');
const price = await gasPrice(client);
let gas = 0n;
for (const c of calls) gas += await client.estimateContractGas({ address: desk, abi: deskAbi, ...c, account: owner, type: 'legacy', gasPrice: price } as never);
console.log(`gas ${gas}, about ${formatEther(gas * price)} tBNB; the owner has ${formatEther(await client.getBalance({ address: owner.address }))}`);
if (o['owner-said-yes'] !== '97') {
  console.log('nothing was sent. It needs the owner\'s yes, and then the option --owner-said-yes 97');
  process.exit();
}
for (const c of calls) {
  const receipt = await sendCall(client, o.rpc, owner, { address: desk, abi: deskAbi, ...c });
  console.log(`sent: ${c.functionName} ${receipt.transactionHash}`);
  if (!after) continue;
  const j = JSON.parse(readFileSync(o.deployment, 'utf8')) as typeof file;
  // verify reads `history[].roles`: receipts from before the change stay valid.
  const before = { until: { action: c.functionName, tx: receipt.transactionHash, block: Number(receipt.blockNumber) }, limits: j.limits, roles: j.roles };
  writeFileAtomic(o.deployment, `${toJson({ ...j, ...after, history: [...(j.history ?? []), before] })}\n`);
  console.log(`wrote ${o.deployment}`);
}
process.exit();
