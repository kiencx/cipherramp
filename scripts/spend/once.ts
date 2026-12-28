// One step, one transaction. It is signed once and written down before it is sent. From then on only its result is looked
// for, by its hash, and only the same bytes are sent again: with the same nonce they can be mined once at most.
import { type Address, BaseError, type Hex, keccak256, type LocalAccount, type PublicClient, type TransactionReceipt, TransactionReceiptNotFoundError } from 'viem';
import { finalBlock, MIN_GAS_PRICE } from '../../services/src/bsc/chain.ts';
import { CHAIN_ID } from '../../services/src/core/constants.ts';
import { errorText } from '../../services/src/core/util.ts';
import { type AppId, type Call, type Party, STEPS, type StepId } from './apps.ts';
import { capFor, gwei, limitFor, MAX_PRICE, shortOf } from './plan.ts';
import type { State } from './state.ts';

/** The run ends here and says why. What is on disk stays as it is. */
export class Stop extends Error {}

export interface Deps {
  client: PublicClient;
  state: State;
  say: (event: string, more?: object) => void;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}
const LOOK_MS = 3_000;
/** How long one start of the script looks for a transaction. The next start goes on looking. */
const LOOK_FOR_MS = 5 * 60_000;
const SEND_AGAIN_MS = 30_000;
const PRICE_FOR_MS = 10 * 60_000;

export async function onChain97(client: PublicClient): Promise<void> {
  const id = await client.getChainId();
  if (id !== CHAIN_ID) throw new Stop(`this node is on chain ${id}, not ${CHAIN_ID}; nothing was sent`);
}
export async function askedPrice(client: PublicClient): Promise<bigint> {
  const p = await client.getGasPrice();
  return p > MIN_GAS_PRICE ? p : MIN_GAS_PRICE;
}
/** Null: this node does not know it. That is no proof that it was never sent. */
export async function receiptOf(client: PublicClient, tx: Hex): Promise<TransactionReceipt | null> {
  try {
    return await client.getTransactionReceipt({ hash: tx });
  } catch (e) {
    if (e instanceof TransactionReceiptNotFoundError) return null;
    throw e;
  }
}
/** The gas steps after `id` still take from the new address. Closing the vote is not among them: the helper can do that. */
export function restOf(app: AppId, id: StepId): bigint {
  const steps = STEPS[app];
  return steps.slice(steps.findIndex((s) => s.id === id) + 1).filter((s) => s.by === 'new' && s.id !== 'close').reduce((n, s) => n + s.gas, 0n);
}

/**
 * Signs the step if it was never signed, sends it, and waits until it is final. `learn` takes from the receipt what later
 * steps need; that is written down together with the result, so a step that is done is not asked for again.
 */
export async function once(d: Deps, id: StepId, by: Party, account: LocalAccount, make: () => Promise<Call>, learn: (r: TransactionReceipt) => void = () => {}): Promise<void> {
  const { client, state, say } = d;
  let sent = state.data.steps[id];
  if (sent && (sent.from !== account.address || sent.by !== by)) throw new Stop(`the step "${id}" was signed by ${sent.from}, not by ${account.address}`);
  if (sent?.result && !sent.result.ok) throw new Stop(`the step "${id}" failed on chain: ${sent.tx}. It is not tried again`);
  if (sent?.result) return;
  if (!sent) {
    await onChain97(client);
    const { to, data } = await make();
    const estimate = await client.estimateGas({ account: account.address, to, data });
    const cap = capFor(state.data.app, id);
    if (limitFor(estimate) > cap) throw new Stop(`the step "${id}" asks for ${estimate} gas; with room above that it is over the limit of ${cap}. Nothing was signed`);
    const gasPrice = await fits(d, id, by, account.address, estimate);
    // For the new address the count is known exactly: another transaction of it would not be ours.
    const [nonce, mined] = await Promise.all((['pending', 'latest'] as const).map((blockTag) => client.getTransactionCount({ address: account.address, blockTag }))) as [number, number];
    const expected = Object.values(state.data.steps).filter((s) => s.from === account.address).length;
    if (by === 'new' && (nonce !== expected || mined !== expected)) throw new Stop(`the new address has sent ${nonce} transactions, and this run knows of ${expected}`);
    if (nonce !== mined) throw new Stop(`the helper has a transaction that is not mined yet; wait for it, then run this again`);
    const raw = await account.signTransaction({ type: 'legacy', chainId: CHAIN_ID, nonce, to, data, gas: limitFor(estimate), gasPrice, value: 0n });
    sent = { by, from: account.address, to, nonce, raw, tx: keccak256(raw), gasPrice: String(gasPrice), signedAt: new Date(d.now()).toISOString() };
    state.data.steps[id] = sent;
    state.save();
    say('signed', { step: id, by, from: sent.from, tx: sent.tx, gwei: gwei(gasPrice) });
  }
  const receipt = await settle(d, id, sent.raw, sent.tx, sent.from, sent.nonce);
  const ok = receipt.status === 'success';
  if (ok) learn(receipt);
  sent.result = { ok, block: String(receipt.blockNumber), gasUsed: String(receipt.gasUsed), fee: String(receipt.gasUsed * receipt.effectiveGasPrice) };
  state.save();
  say(ok ? 'final' : 'failed', { step: id, tx: sent.tx, block: sent.result.block, gasUsed: sent.result.gasUsed });
  if (!ok) throw new Stop(`the step "${id}" failed on chain: ${sent.tx}. It is not tried again`);
}

/** The price to sign with. For the new address: only when this step and its later ones leave 5% of its gas; it waits a while for that. */
async function fits(d: Deps, id: StepId, by: Party, from: Address, estimate: bigint): Promise<bigint> {
  for (const until = d.now() + PRICE_FOR_MS; ; ) {
    const [price, balance] = await Promise.all([askedPrice(d.client), d.client.getBalance({ address: from })]);
    const why = price > MAX_PRICE ? `the gas price is ${gwei(price)} gwei, above ${gwei(MAX_PRICE)}`
      : by === 'new' ? shortOf(balance, estimate, restOf(d.state.data.app, id), price)
      : balance < limitFor(estimate) * price ? `the helper has ${balance} wei, too little for this step` : null;
    if (!why) return price;
    if (d.now() >= until) throw new Stop(`the step "${id}" was not signed: ${why}. No gas was added. Run the same command again later`);
    d.say('waiting', { step: id, why });
    await d.sleep(20_000);
  }
}

/** Finds the transaction, sending the same bytes again now and then until a final block holds it. */
async function settle(d: Deps, id: StepId, raw: Hex, tx: Hex, from: Address, nonce: number): Promise<TransactionReceipt> {
  const { client, say } = d;
  let last = -Infinity;
  for (const until = d.now() + LOOK_FOR_MS; d.now() < until; await d.sleep(LOOK_MS)) {
    let seen: TransactionReceipt | null;
    try {
      seen = await receiptOf(client, tx); // first of all, also after a break: it may be mined long since
      if (seen && seen.blockNumber <= (await finalBlock(client))) return seen;
    } catch (e) {
      say('no answer', { step: id, why: errorText(e) });
      continue;
    }
    if (seen || d.now() - last < SEND_AGAIN_MS) continue;
    last = d.now();
    await onChain97(client);
    if ((await client.getTransactionCount({ address: from, blockTag: 'finalized' })) > nonce && !(await receiptOf(client, tx))) {
      throw new Stop(`the step "${id}" (${tx}, nonce ${nonce} of ${from}) is not to be found, and that nonce is used. Either another transaction took its place, or this node has forgotten it: try another node in BNB_SMART_CHAIN_TESTNET_RPC_URL. It is not made again`);
    }
    try {
      await client.sendRawTransaction({ serializedTransaction: raw });
      say('sent', { step: id, tx });
    } catch (e) {
      // "already known" and "nonce too low" say that it arrived before; whatever it says, its hash decides.
      say('sent, with an answer of the node', { step: id, tx, why: (e instanceof BaseError && e.details) || errorText(e) });
    }
  }
  throw new Stop(`the result of the step "${id}" is not known yet: ${tx}. Run the same command again: it looks for this transaction and makes no other`);
}
