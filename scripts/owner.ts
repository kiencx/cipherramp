// Owner actions on the public testnet desk.
//   pnpm desk:owner                                                   status, read-only
//   pnpm desk:owner --action deposit --amount 500000000 --confirm 97  encrypted deposit, in base units (6 decimals)
//   pnpm desk:owner --action withdraw --amount N --confirm 97         encrypted withdrawal of free inventory
//   pnpm desk:owner --action restore --confirm 97                     undoes the withdrawal of an interrupted case e2
//   pnpm desk:owner --action sweep --to utest1… [--confirm 1]         the ZEC the desk was paid, back to the payer's address
// Open orders, expiry, pause, limits and roles: deploy/cutover/owner-tx.ts.
import { formatEther } from 'viem';
import { isAddress, moveZec, plainErrors } from '../deploy/cutover/send-zec.ts';
import { LIGHTWALLETD, options, walletDir, ZWALLET_BIN } from '../services/src/core/config.ts';
import { decryptFree, deposit, restoreInventory, withdraw } from '../services/src/desk/owner.ts';
import { SPLIT_INTO, USABLE_NOTE } from '../services/src/payer/service.ts';
import { liveEnvironment } from './environment.ts';

const o = options({ action: 'status', amount: '', confirm: '', to: '', again: '' });
if (o.action === 'sweep') {
  // Spends test ZEC from the desk's own wallet, which only the laptop has. Nothing of the BNB side is needed.
  plainErrors();
  if (!isAddress(o.to)) throw new Error('--to is the address of the payer: `sudo cr-tool keys show` on the machine prints it');
  if (o.confirm !== '' && o.confirm !== '1') throw new Error('this spends test ZEC; with the owner\'s yes: --confirm 1');
  await moveZec({ bin: ZWALLET_BIN, dir: walletDir('desk'), server: LIGHTWALLETD, to: o.to, zat: 'all', parts: SPLIT_INTO, least: USABLE_NOTE, yes: o.confirm === '1', yesOption: '--confirm 1', again: o.again === '1' });
  process.exit();
}
const env = await liveEnvironment();
try {
  const { desk } = env.config;
  if (o.action !== 'status' && o.confirm !== '97') throw new Error('this sends a transaction on the public testnet; add --confirm 97');
  if (o.action === 'deposit' || o.action === 'withdraw') {
    if (!/^[1-9]\d{0,12}$/.test(o.amount)) throw new Error('--amount must be a whole number of base units');
    const r = await (o.action === 'deposit' ? deposit : withdraw)(env.ownerContext, BigInt(o.amount));
    console.log(`${o.action} ${o.amount}: ${r.tx} (gas ${r.gasUsed}); free inventory ${r.before} -> ${r.after}`);
  } else if (o.action === 'restore') {
    const r = await restoreInventory(env.ownerContext, env.restoreNote);
    console.log(r === null ? 'nothing to restore' : `put back ${r} base units`);
  } else if (o.action === 'status') {
    const i = await env.chain.info();
    console.log(`desk ${desk}  paused ${i.paused}  open orders ${i.openOrders}/${i.maxOpenOrders}`);
    for (const [name, a] of Object.entries({ owner: i.owner, reserver: i.reserver, settler: i.settler, desk })) {
      console.log(`${name.padEnd(9)} ${a}  ${formatEther(await env.client.getBalance({ address: a }))} tBNB`);
    }
    if (i.openOrders > 0) console.log('which orders: node deploy/cutover/owner-tx.ts --action orders');
    console.log(`free inventory ${await decryptFree(env.client, desk, env.ownerFhe)} base units`);
  } else throw new Error('--action is status, deposit, withdraw, restore or sweep');
} finally {
  env.close();
}
process.exit();
