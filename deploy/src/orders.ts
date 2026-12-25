// The orders that are open on chain: whoever made them, and whether this desk's database knows them or not.
//   sudo cr-tool orders                 lists them; exit code 0 when there is none
//   sudo cr-tool orders --wait 45       looks again every 20 s, for at most so many minutes, until there is none
// Reads public servers and what cr-doctor wrote. Expiring an order is the watcher's work, or the owner's on the laptop:
// deploy/cutover/owner-tx.ts --action expire.
import { existsSync } from 'node:fs';
import { type Address, getAbiItem, type Hex, type PublicClient } from 'viem';
import { deskAbi } from '../../services/src/bsc/abi.ts';
import { makePublicClient, STATUS } from '../../services/src/bsc/chain.ts';
import { options } from '../../services/src/core/config.ts';
import { errorText, sleep } from '../../services/src/core/util.ts';
import type { Facts } from './doctor.ts';
import { deskFacts, FACTS, readJson } from './machine.ts';

/** What the public RPC gives in one answer. A lock lasts two hours at most, so one or two answers hold every live one. */
const RANGE = 9_999n;
export interface OpenOrder {
  orderId: Hex;
  recipient: Address;
  /** Unix seconds. From then on the settler or the owner may expire it. */
  expiry: number;
}
export interface OpenOrders {
  /** The time of the block everything was read at. */
  now: number;
  orders: OpenOrder[];
}

/**
 * Every open order at one block. The contract counts them and does not name them, so their reservations are looked for
 * backwards from the tip until all are found, or the block of the deployment is passed; then it throws rather than list
 * too few. `known`: ids to try first, which can save the search.
 */
export async function openOrders(client: PublicClient, desk: Address, deployBlock: number, known: readonly Hex[] = []): Promise<OpenOrders> {
  const { number: at, timestamp } = await client.getBlock({ blockTag: 'latest' });
  const base = { address: desk, abi: deskAbi, blockNumber: at } as const;
  const want = Number(await client.readContract({ ...base, functionName: 'openOrders' }));
  const found = new Map<Hex, OpenOrder>();
  const look = async (ids: readonly Hex[]) => {
    for (const orderId of ids) {
      if (found.has(orderId)) continue;
      const o = await client.readContract({ ...base, functionName: 'getOrder', args: [orderId] });
      if (STATUS[o.status] === 'Reserved') found.set(orderId, { orderId, recipient: o.recipient, expiry: Number(o.expiry) });
    }
  };
  if (want > 0) await look(known);
  const event = getAbiItem({ abi: deskAbi, name: 'Reserved' });
  for (let to = at; found.size < want; to -= RANGE + 1n) {
    if (to < BigInt(deployBlock)) throw new Error(`the desk counts ${want} open order(s), but only ${found.size} could be found`);
    const from = to - RANGE > BigInt(deployBlock) ? to - RANGE : BigInt(deployBlock);
    const logs = await client.getLogs({ address: desk, event, fromBlock: from, toBlock: to } as never) as unknown as { args: { orderId: Hex } }[];
    await look(logs.map((l) => l.args.orderId));
  }
  return { now: Number(timestamp), orders: [...found.values()].sort((a, b) => a.expiry - b.expiry) };
}

export const age = (seconds: number): string => {
  const m = Math.round(Math.abs(seconds) / 60);
  return m < 120 ? `${m} min` : `${(m / 60).toFixed(1)} h`;
};
export const lineOf = (o: OpenOrder, now: number): string =>
  `${o.orderId}  ${o.expiry >= now ? `locked for ${age(o.expiry - now)} more` : `past its time for ${age(now - o.expiry)}: can be expired`}`;

if (import.meta.main) {
  try {
    const { wait } = options({ wait: '0' });
    const facts = deskFacts();
    const client = makePublicClient(facts.rpcUrl);
    for (const until = Date.now() + Number(wait) * 60_000; ; await sleep(20_000)) {
      const seen = existsSync(FACTS) ? readJson<Facts>(FACTS) : null;
      const { now, orders } = await openOrders(client, facts.desk, facts.deployBlock, Object.keys(seen?.orders ?? {}) as Hex[]);
      console.log(`${orders.length} open order(s) on chain`);
      for (const o of orders) {
        const state = seen?.orders[o.orderId];
        console.log(`  ${lineOf(o, now)}; ${state ? `this desk has it as ${state}` : 'NOT KNOWN to this desk (or younger than a minute)'}`);
      }
      if (orders.length > 0 && Date.now() < until) continue;
      // What became of the orders named by payments that nobody was paid for.
      for (const e of seen?.exceptions ?? []) {
        if (!e.order) continue;
        const o = await client.readContract({ address: facts.desk, abi: deskAbi, functionName: 'getOrder', args: [e.order as Hex] });
        const is = STATUS[o.status]!;
        console.log(`payment ${e.class} ${e.txid.slice(0, 12)}… names order ${e.order}: ${is} on chain${is === 'Settled' ? ', so its payer has the dollars' : ', so its payer has NOTHING: docs/DEPLOY.md, section 4'}`);
      }
      process.exit(orders.length === 0 ? 0 : 1);
    }
  } catch (e) {
    console.error(errorText(e));
    process.exit(2);
  }
}
