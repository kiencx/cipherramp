// The two scenarios, step by step, and what is read with keys on the way and at the end. Every step goes through `once`.
import { type Address, decodeEventLog, type Hex, isAddressEqual, type LocalAccount, type TransactionReceipt } from 'viem';
import type { Abi } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { tokenAbi } from '../../protocol/abi.ts';
import { TOKEN, ZERO_HANDLE } from '../../protocol/constants.ts';
import { AMOUNTS, APPS, calls, COUNCIL, councilAbi, factoryAbi, OPERATOR_SECONDS, poolAbi } from './apps.ts';
import { askedPrice, type Deps, once, Stop } from './once.ts';
import { closer, GIFT } from './plan.ts';
import type { Secrets } from './secrets.ts';
import type { Zama } from './zama.ts';

export interface Run extends Deps {
  zama: Zama;
  secrets: Secrets;
  /** The new address, with the dollars of one order. */
  a: LocalAccount;
  payout: bigint;
  /** The helper wallet. Only Conclave needs one: a council has at least two signers. */
  b?: LocalAccount;
}
export interface Check {
  id: string;
  ok: boolean;
  /** What was found. */
  found: string;
  how: string;
}

interface Event {
  eventName: string;
  args: Record<string, unknown>;
}
export function eventsOf(r: Pick<TransactionReceipt, 'logs'>, address: Address, abi: Abi): Event[] {
  return r.logs.filter((l) => isAddressEqual(l.address, address)).flatMap((l) => {
    try {
      return [decodeEventLog({ abi, data: l.data, topics: l.topics }) as unknown as Event];
    } catch {
      return []; // an event that is not in our interface
    }
  });
}
const same = (x: unknown, y: Address) => typeof x === 'string' && x.toLowerCase() === y.toLowerCase();
/** The ciphertext that the token moved from one address to the other in this transaction. */
export const movedIn = (r: Pick<TransactionReceipt, 'logs'>, from: Address, to: Address): Hex | undefined =>
  eventsOf(r, TOKEN, tokenAbi as Abi).find((e) => e.eventName === 'ConfidentialTransfer' && same(e.args.from, from) && same(e.args.to, to))?.args.amount as Hex | undefined;
function need<T>(v: T | undefined, what: string): T {
  if (v === undefined) throw new Stop(`the transaction succeeded, but ${what}`);
  return v;
}

const balanceHandle = (d: Deps, who: Address) => d.client.readContract({ address: TOKEN, abi: tokenAbi, functionName: 'confidentialBalanceOf', args: [who] });
/** The dollars of an address, read with its key. */
export async function dollars(d: Deps & { zama: Zama }, who: LocalAccount): Promise<bigint> {
  const h = await balanceHandle(d, who.address);
  return h === ZERO_HANDLE ? 0n : d.zama.decrypt(who, h, TOKEN);
}

export async function conclave(d: Run): Promise<Check[]> {
  const { client, state, zama, a, payout } = d;
  const { data } = state;
  const b = d.b!;
  const { fund, pay } = AMOUNTS.conclave;
  if (!data.payeeKey) {
    const key = generatePrivateKey();
    d.secrets.add(key);
    data.payeeKey = key;
    state.save();
  }
  const c = privateKeyToAccount(data.payeeKey);

  await once(d, 'create', 'helper', b, async () => calls.create([a.address, b.address]), (r) => {
    const e = eventsOf(r, APPS.conclave.contract, factoryAbi as Abi).find((x) => x.eventName === 'Created' && same(x.args.creator, b.address));
    data.facts.council = need(e?.args.conclave as Address | undefined, 'the factory did not say that it made a council');
  });
  const council = data.facts.council!;
  if (!data.steps.fund) {
    const read = { address: council, abi: councilAbi } as const;
    const [token, threshold, signers] = await Promise.all([
      client.readContract({ ...read, functionName: 'token' }), client.readContract({ ...read, functionName: 'threshold' }), client.readContract({ ...read, functionName: 'signers' }),
    ]);
    const right = isAddressEqual(token, TOKEN) && threshold === COUNCIL.threshold && signers.length === 2 && same(signers[0], a.address) && same(signers[1], b.address);
    if (!right) throw new Stop(`the council ${council} is not the one that was asked for; nothing is paid into it`);
  }
  await once(d, 'fund', 'new', a, async () => calls.transfer(council, await zama.encrypt(a.address, TOKEN, fund)), (r) => {
    data.facts.moved = need(movedIn(r, a.address, council), 'the token moved nothing to the council');
  });
  // The token moves an encrypted zero, without failing, when the balance is too small.
  if (!data.steps.propose && (await zama.decrypt(a, data.facts.moved!, TOKEN)) !== fund) throw new Stop('the council did not get the amount that was sent');
  await once(d, 'propose', 'new', a, async () => calls.propose(council, c.address, await zama.encrypt(a.address, council, pay)), (r) => {
    const e = eventsOf(r, council, councilAbi as Abi).find((x) => x.eventName === 'Proposed' && same(x.args.proposer, a.address) && same(x.args.to, c.address));
    data.facts.proposal = String(need(e?.args.id as bigint | undefined, 'the council did not take the proposal'));
  });
  const id = BigInt(data.facts.proposal!);
  await once(d, 'vote', 'new', a, async () => calls.vote(council, id, await zama.encrypt(a.address, council, true)));
  await once(d, 'helper-vote', 'helper', b, async () => calls.vote(council, id, await zama.encrypt(b.address, council, true)));

  if (!data.steps.close) {
    const call = calls.close(council, id);
    const [balance, estimate, price] = await Promise.all([client.getBalance({ address: a.address }), client.estimateGas({ account: a.address, ...call }), askedPrice(client)]);
    data.closedBy = closer(balance, estimate, price);
    d.say('who closes the vote', data.closedBy); // written down with the signature
  }
  await once(d, 'close', data.closedBy!.by, data.closedBy!.by === 'new' ? a : b, async () => calls.close(council, id), (r) => {
    data.facts.passed = need(eventsOf(r, council, councilAbi as Abi).find((x) => x.eventName === 'Closed')?.args.passedHandle as Hex | undefined, 'the council did not close the vote');
  });
  await once(d, 'finalize', 'helper', b, async () => {
    const result = await opened(d, data.facts.passed!);
    if (result.value !== true && result.value !== 1n) throw new Stop('Zama signed that the vote did not pass, though both signers said yes; nothing is handed in');
    return calls.finalize(council, id, result.cleartexts, result.proof);
  }, (r) => {
    if (eventsOf(r, council, councilAbi as Abi).find((x) => x.eventName === 'Finalized')?.args.passed !== true) throw new Stop('the council did not carry the proposal out');
    data.facts.paid = need(movedIn(r, council, c.address), 'the treasury paid nothing to the third address');
  });
  await once(d, 'share', 'helper', b, async () => calls.share(council));

  const [got, kept, left] = [await dollars(d, c), await zama.decrypt(b, await balanceHandle(d, council), TOKEN), await dollars(d, a)];
  return [
    { id: 'payee', ok: got === pay, found: `the third address holds ${got}, ${pay} was proposed`, how: 'its balance, decrypted with its own key' },
    { id: 'treasury', ok: kept === fund - pay, found: `the treasury holds ${kept}, ${fund} came in and ${pay} went out`, how: 'its balance, decrypted with the key of the helper, a signer to whom the council gave the right to read it' },
    { id: 'rest', ok: left === payout - fund, found: `the new address holds ${left} of the ${payout} it got`, how: 'its balance, decrypted with its own key' },
  ];
}

/** Asks for the result of the vote until Zama's network has signed it. */
async function opened(d: Run, handle: Hex) {
  for (const until = d.now() + 10 * 60_000; ; await d.sleep(5_000)) {
    try {
      return await d.zama.opened(handle);
    } catch (e) {
      if (d.now() > until) throw new Stop(`Zama has not signed the result of the vote yet (${(e as Error).message.split('\n')[0]!.slice(0, 200)}). Run the same command again later`);
      d.say('waiting', { step: 'finalize', why: 'Zama has not signed the result of the vote yet' });
    }
  }
}

export async function veilline(d: Run): Promise<Check[]> {
  const { client, state, zama, a, payout } = d;
  const pool = APPS.veilline.contract;
  const { deposit } = AMOUNTS.veilline;
  await once(d, 'open', 'new', a, async () => calls.open(), (r) => {
    need(eventsOf(r, pool, poolAbi as Abi).find((x) => x.eventName === 'AccountOpened' && same(x.args.account, a.address)), 'the pool did not open an account');
  });
  await once(d, 'operator', 'new', a, async () => calls.operator(Number((await client.getBlock()).timestamp) + OPERATOR_SECONDS));
  await once(d, 'deposit', 'new', a, async () => {
    if (!(await client.readContract({ address: TOKEN, abi: tokenAbi, functionName: 'isOperator', args: [a.address, pool] }))) throw new Stop('the pool may no longer take dollars of the new address: the time it was allowed is over. Begin again with another order');
    return calls.deposit(await zama.encrypt(a.address, pool, deposit));
  }, (r) => {
    need(eventsOf(r, pool, poolAbi as Abi).find((x) => x.eventName === 'Deposited' && same(x.args.account, a.address)), 'the pool did not record a deposit');
    state.data.facts.moved = need(movedIn(r, a.address, pool), 'the token moved nothing to the pool');
  });
  const account = await client.readContract({ address: pool, abi: poolAbi, functionName: 'getAccount', args: [a.address] });
  const [held, left] = [await zama.decrypt(a, account.deposit, pool), await dollars(d, a)];
  return [
    { id: 'deposit', ok: held === deposit, found: `the pool has ${held} on the account of the new address, ${deposit} was sent`, how: 'its deposit in the pool, decrypted with its own key' },
    { id: 'rest', ok: left === payout - deposit, found: `the new address holds ${left} of the ${payout} it got`, how: 'its balance, decrypted with its own key' },
  ];
}

/** The new address as an order leaves it: never used, with exactly the gas of the order and exactly the quoted dollars. Else nothing is spent. */
export async function checkFresh(d: Run, quote: { drip: bigint; token: Address }, settleBlock: bigint): Promise<void> {
  const { client, state, a, payout } = d;
  if (state.data.fresh) return;
  if (Object.keys(state.data.steps).length) throw new Stop('the state has transactions, but not how the new address was before them');
  if (!isAddressEqual(quote.token, TOKEN) || quote.drip !== GIFT) throw new Stop(`the order gives another token or another amount of gas than this script reckons with`);
  const block = await client.getBlockNumber({ cacheTime: 0 });
  const [mined, pending, gas] = await Promise.all([
    client.getTransactionCount({ address: a.address, blockTag: 'latest' }), client.getTransactionCount({ address: a.address, blockTag: 'pending' }), client.getBalance({ address: a.address }),
  ]);
  if (mined !== 0 || pending !== 0) throw new Stop(`${a.address} has sent transactions already; it is not a new address`);
  if (gas !== quote.drip) throw new Stop(`${a.address} holds ${gas} wei, and the order gave ${quote.drip}`);
  const held = await dollars(d, a);
  if (held !== payout) throw new Stop(`${a.address} holds ${held} millionths of a dollar, and the order quoted ${payout}`);
  // Just before the release. Public nodes still know that block now, and may not later.
  const at = { blockNumber: settleBlock - 1n };
  const before = await Promise.all([
    client.getBalance({ address: a.address, ...at }), client.getTransactionCount({ address: a.address, ...at }),
    client.readContract({ address: TOKEN, abi: tokenAbi, functionName: 'confidentialBalanceOf', args: [a.address], ...at }),
  ]).catch(() => null);
  if (before && (before[0] !== 0n || before[1] !== 0 || before[2] !== ZERO_HANDLE)) throw new Stop(`${a.address} was not empty before the order`);
  state.data.fresh = {
    block: String(block), nonce: 0, gas: String(gas), dollars: String(held),
    before: before && { block: String(at.blockNumber), gas: String(before[0]), nonce: before[1], handle: before[2] },
  };
  state.save();
  d.say('the new address is as the order left it', { address: a.address, gas: String(gas), transactions: 0 });
}
