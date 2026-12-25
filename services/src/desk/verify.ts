// Re-checks a file against both chains with no key at all. Two kinds of file are known:
//   - an evidence file of a G1 case: DESIGN section 12, items a, c, d, f and g for an order that was paid, and for one
//     that was not (e2, e3) that it never settled and, for e3, that it expired;
//   - the receipt a visitor downloads after a run on the website: items a, c, d and f.
// Amounts are encrypted; what needs a key to see is listed as not checked instead of being passed over. What the file
// itself claims must at least be complete, not deny itself, and agree with everything that is public.
import { type Abi, type Address, decodeEventLog, type Hex, isAddress, isAddressEqual, type PublicClient, type TransactionReceipt } from 'viem';
import { deskAbi, tokenAbi } from '../bsc/abi.ts';
import { deskChain } from '../bsc/chain.ts';
import type { Deployment, Roles } from '../core/config.ts';
import { CHAIN_ID } from '../core/constants.ts';
import { isShieldedPool, nullifierOf } from '../core/nullifier.ts';
import { isSignedBy, memoFor, type Quote, quoteDigest, quoteFromJson } from '../core/quote.ts';
import { ASSERTIONS, type Case, CASES, EVIDENCE_SCHEMAS, requiredSteps } from '../core/timings.ts';
import { errorText } from '../core/util.ts';
import type { ZcashServer } from '../zcash/types.ts';

export const RECEIPT_SCHEMA = 'cipherramp/receipt/1';

export interface Checked {
  id: string;
  ok: boolean;
  detail: string;
}
export interface Verified {
  checks: Checked[];
  /** What the file claims and nobody can check from public data. */
  notChecked: { id: string; why: string }[];
}
export interface VerifyContext {
  client: PublicClient;
  server: ZcashServer;
  /** The project's own record of the desk (contracts/deployments/97.json). A file cannot name another desk. */
  deployment: Deployment;
}
interface Payment {
  txid: string;
  pool: string;
  index: number;
  height: number;
  blockHash: string;
  zat?: string;
}
interface Tx {
  tx: Hex;
  block?: string;
  gasUsed?: string;
}
/** The part of a file this check reads. Nothing in it is trusted to have this form. */
interface File {
  schema: string;
  case: Case;
  simulated: boolean;
  mock?: unknown;
  chainId: number;
  desk: Address;
  deskDeployTx: Hex;
  roles: Roles;
  signature: Hex;
  quoteDigest: Hex;
  quote: Record<string, unknown>;
  reserve: Tx;
  lock: { handle: Hex | null; value: string | null };
  freeBefore: string;
  freeAfter: string;
  recipient: { paidHandle?: Hex; paid?: string; balance: string | null; gasBalance: string | null };
  payment: Payment;
  shortPayment: Payment;
  opening: { payKey: Hex };
  settle: Tx & { nullifier: Hex };
  expire: Tx;
  spend: Tx & { sink: Address };
  timings: { step: string }[];
  assertions: { id: string; ok: boolean }[];
}

const ALWAYS = ['chainId', 'desk', 'deskDeployTx', 'roles', 'quote', 'signature', 'quoteDigest', 'reserve', 'lock', 'timings', 'assertions'];
const PAID = ['payment', 'opening', 'settle', 'recipient', 'watcher'];
const FREE = ['freeBefore', 'freeAfter'];
/** Sections a file of each case must have. Those of other cases must not be there: they would contradict its story. */
const SECTIONS: Record<Case, string[]> = {
  e1: [...PAID, 'spend'], e2: FREE, e3: [...FREE, 'expire'], e4: PAID, e5: [...PAID, 'shortPayment'],
};
const EVERY = [...new Set(Object.values(SECTIONS).flat())];
const RECEIPT = ['chainId', 'desk', 'quote', 'signature', 'reserve', 'lock', 'payment', 'opening', 'settle', 'recipient'];

const KEY = 'needs a key';
const NOT_CHECKED = {
  lock: { id: 'b', why: `${KEY}: the locked amount is encrypted; only the checker, the recipient and the desk's reserver can read it` },
  received: { id: 'e', why: `${KEY}: the amount the recipient got is encrypted; so are its balance and the receipt` },
  shielded: { id: 'c', why: `${KEY}: amount, receiver and memo of the payment are shielded; the desk's viewing key shows them` },
  free: { id: 'free inventory', why: `${KEY}: only the desk's owner can read it, before and after` },
  spend: { id: 'g', why: `${KEY}: the amount the recipient sent on is encrypted` },
  run: { id: 'run', why: 'a record of the run itself: step times, restarts of the watcher, what each party saw' },
};

const sameAddress = (a: unknown, b: unknown) => typeof a === 'string' && typeof b === 'string' && isAddress(a, { strict: false }) && isAddress(b, { strict: false }) && isAddressEqual(a, b);
const same = (a: unknown, b: unknown) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();

/** Why the file is not one that can be checked at all, or null. */
function malformed(e: File | null): string | null {
  const has = (name: string) => (e as Record<string, unknown> | null)?.[name] != null;
  const missing = (names: string[]) => {
    const m = names.filter((s) => !has(s));
    return m.length ? `sections are missing: ${m.join(', ')}` : null;
  };
  if (e?.schema === RECEIPT_SCHEMA) return e.mock !== undefined ? 'made by the mock API; nothing in it happened' : missing(RECEIPT);
  const name = CASES.find((c) => c === e?.case);
  if (!name) return 'the file names no known case';
  if (!EVIDENCE_SCHEMAS.some((s) => s === e!.schema)) return 'the file has an unknown schema';
  if (typeof e!.simulated !== 'boolean') return 'the file does not say whether it was simulated';
  const extra = EVERY.filter((s) => !SECTIONS[name].includes(s) && has(s));
  return missing([...ALWAYS, ...SECTIONS[name]]) ?? (extra.length ? `sections that do not belong to case ${name}: ${extra.join(', ')}` : null);
}

/** What is wrong with the claims of an evidence file, judged by the file alone; null when they are complete and agree. */
function deniesItself(e: File, q: Quote): string | null {
  if (!Array.isArray(e.assertions) || !Array.isArray(e.timings)) return 'the assertions or the step times are not a list';
  const bad = e.assertions.filter((a) => a?.ok !== true);
  if (bad.length) return `the run itself failed: ${bad.map((a) => a?.id).join(', ')}`;
  const claimed = new Set(e.assertions.map((a) => a.id));
  const need = [...ASSERTIONS[e.case], ...(e.schema === EVIDENCE_SCHEMAS[0] ? [] : ['timings'])];
  const absent = need.filter((id) => !claimed.has(id));
  if (absent.length) return `the run does not assert: ${absent.join(', ')}`;
  const steps = new Set(e.timings.map((t) => t?.step));
  const untimed = requiredSteps(e.case).filter((s) => !steps.has(s));
  if (claimed.has('timings') && untimed.length) return `no time for: ${untimed.join('; ')}`;
  return contradiction(e, q, e.case === 'e2' ? 0n : q.payout);
}
/** The decrypted values are only the file's word, but they must fit the quote. A receipt may lack those a visitor could not read. */
function contradiction(e: File, q: Quote, locked: bigint): string | null {
  const differs = (v: unknown, want: bigint) => v !== undefined && v !== null && String(v) !== want.toString();
  if (differs(e.lock.value, locked)) return `the lock is said to be ${e.lock.value}, which is not ${locked}`;
  if (e.freeBefore !== e.freeAfter) return 'the free inventory did not come back';
  if (e.payment?.zat !== undefined && !(BigInt(e.payment.zat) >= q.zatoshi)) return 'the payment is said to be too small';
  if (e.shortPayment && !(BigInt(e.shortPayment.zat ?? q.zatoshi) < q.zatoshi)) return 'the short payment is not said to be short';
  const r = e.recipient;
  if (r && (differs(r.balance, q.payout) || differs(r.paid, q.payout))) return 'the recipient is said to have got another amount';
  return r && differs(r.gasBalance, q.drip) ? 'the recipient is said to have got another gas amount' : null;
}

export async function verifyEvidence(file: unknown, { client, server, deployment }: VerifyContext): Promise<Verified> {
  const e = file as File;
  const checks: Checked[] = [];

  // First the file itself. A section that is missing would leave a check without its subject, so nothing else is said then.
  const wrong = malformed(e);
  const website = e?.schema === RECEIPT_SCHEMA;
  const name = website ? null : e?.case;
  checks.push({ id: 'file', ok: wrong === null, detail: wrong ?? (website ? 'receipt of a run on the website, with every section it must have' : `case ${name}, with every section it must have`) });
  if (wrong) return { checks, notChecked: [] };

  /** `f` returns null when the claim holds, else why not; or, as `{ ok }`, what exactly could be seen. */
  const check = async (id: string, detail: string, f: () => Promise<string | null | { ok: string }>) => {
    const r = await f().catch((x) => errorText(x));
    checks.push(r === null ? { id, ok: true, detail } : typeof r === 'string' ? { id, ok: false, detail: r } : { id, ok: true, detail: r.ok });
  };
  let quote: Quote;
  try {
    quote = quoteFromJson(e.quote);
  } catch (x) {
    checks.push({ id: 'a', ok: false, detail: errorText(x) });
    return { checks, notChecked: [] };
  }
  const chain = deskChain(client, e.desk);
  const simulated = !website && e.simulated;

  /** The transaction of a section, if it succeeded and is the one the section describes. Throws otherwise. */
  const mined = async (what: string, t: Tx): Promise<TransactionReceipt> => {
    if (!/^0x[0-9a-f]{64}$/i.test(String(t?.tx))) throw new Error(`the ${what} names no transaction`);
    const r = await client.getTransactionReceipt({ hash: t.tx });
    if (r.status !== 'success') throw new Error(`the ${what} failed`);
    if (t.block !== undefined && t.block !== r.blockNumber.toString()) throw new Error(`the ${what} is in block ${r.blockNumber}, not ${t.block}`);
    if (t.gasUsed !== undefined && t.gasUsed !== r.gasUsed.toString()) throw new Error(`the ${what} used ${r.gasUsed} gas, not ${t.gasUsed}`);
    return r;
  };
  const events = (r: TransactionReceipt, address: Address, abi: Abi) =>
    r.logs.filter((l) => isAddressEqual(l.address, address)).flatMap((l) => {
      try {
        return [decodeEventLog({ abi, data: l.data, topics: l.topics }) as unknown as { eventName: string; args: Record<string, unknown> }];
      } catch {
        return []; // an event this check does not know
      }
    });
  const deskEvent = (r: TransactionReceipt, eventName: string) => events(r, e.desk, deskAbi as Abi).find((x) => x.eventName === eventName && x.args.orderId === quote.orderId);

  if (!website) {
    await check('assertions', 'every assertion of this case is there and true, and the values in the file agree with them', async () => deniesItself(e, quote));
  } else {
    await check('assertions', 'the values in the file agree with the quote', async () => contradiction(e, quote, quote.payout));
  }

  await check('desk', `the desk of contracts/deployments/97.json, on chain ${CHAIN_ID}`, async () => {
    const id = await client.getChainId();
    if (e.chainId !== CHAIN_ID || id !== CHAIN_ID) return `the file is about chain ${e.chainId}, this node is on chain ${id}`;
    if (simulated) {
      // Such a file is about a local fork that names its own desk. It must not pass on a public chain.
      const node = String(await client.request({ method: 'web3_clientVersion' as never }));
      return /anvil/i.test(node) ? { ok: 'SIMULATED: a desk on a local fork, not the public one' } : 'the file is simulated, but this node is not a local fork';
    }
    if (!sameAddress(e.desk, deployment.desk)) return `another desk than ${deployment.desk}`;
    return website || same(e.deskDeployTx, deployment.deployTx) ? null : 'another deployment transaction';
  });

  await check('a', 'reservation on chain, equal to the quote, signed by the desk', async () => {
    const digest = quoteDigest(e.desk, quote);
    if (!website && digest !== e.quoteDigest) return 'the digest does not belong to the quote';
    if (quote.memo !== memoFor(quote.orderId)) return 'the memo names another order';
    const [r, order, info] = await Promise.all([mined('reservation', e.reserve), chain.order(quote.orderId), chain.info()]);
    if (deskEvent(r, 'Reserved')?.args.quoteHash !== digest) return 'that transaction did not reserve this order';
    const equal =
      isAddressEqual(order.recipient, quote.recipient) && isAddressEqual(order.checker, quote.checker) && order.expiry === quote.expiry &&
      order.drip === quote.drip && order.quoteHash === digest && isAddressEqual(info.token, quote.token);
    if (!equal) return 'the order on chain differs from the quote';
    if (order.locked !== e.lock.handle && !(website && e.lock.handle === null)) return 'the encrypted lock on chain is not the one in the file';
    return (await isSignedBy({ desk: e.desk, quote, signature: e.signature }, info.quoteSigner)) ? null : 'not signed by the current quote signer';
  });

  if (!website) {
    // Only the holder of a role can send its transactions, so the senders say who held them at the time.
    await check('roles', 'the desk\'s own addresses, and each transaction was sent by the role that must send it', async () => {
      const r = e.roles;
      const all = [r.owner, r.reserver, r.settler, r.quoteSigner];
      if (!all.every((a) => sameAddress(a, a)) || new Set(all.map((a) => a.toLowerCase())).size !== 4) return 'the roles are not four different addresses';
      const known = deployment.roles.some((k) => (Object.keys(k) as (keyof Roles)[]).every((x) => sameAddress(k[x], r[x])));
      if (!simulated && !known) return 'these are not the roles of contracts/deployments/97.json, now or earlier';
      const info = await chain.info();
      if (!sameAddress(info.owner, r.owner)) return 'the desk has another owner';
      if (!sameAddress(info.quoteSigner, r.quoteSigner)) return 'the desk has another quote signer';
      const sender = async (t: Tx) => (await client.getTransactionReceipt({ hash: t.tx })).from;
      if (!sameAddress(await sender(e.reserve), r.reserver)) return 'the reservation was sent by another address than the reserver';
      const last = e.settle ?? e.expire;
      return !last || sameAddress(await sender(last), r.settler) ? null : `the ${e.settle ? 'settlement' : 'expiry'} was sent by another address than the settler`;
    });
  }

  const minedAsSaid = async (p: Payment): Promise<string | null> => {
    const [height, hash, tip] = await Promise.all([server.txHeight(p.txid), server.blockHash(p.height), server.latest()]);
    if (height !== p.height) return `the server has the payment at ${height ?? 'no'} height`;
    if (hash !== p.blockHash) return 'the block at that height has another hash';
    if (height > quote.payByHeight) return `mined at ${height}, after the last allowed height ${quote.payByHeight}`;
    return tip.height - height + 1 >= quote.minConf ? null : 'too few confirmations';
  };
  const { lock, shielded, received, spend, run } = NOT_CHECKED;
  /** Files from before every step had to have a time. */
  const untimed = !website && !e.assertions.some?.((a) => a?.id === 'timings') ? [{ id: 'timings', why: 'this file does not claim that every step has a time' }] : [];

  if (name === 'e2' || name === 'e3') {
    // The contract leaves Settled and Expired never again, and only Reserved can become one of them. So the order's
    // status today says what ever happened to it.
    if (name === 'e2') {
      await check('never settled', '', async () => {
        const { status } = await chain.order(quote.orderId);
        if (status === 'Reserved') return { ok: 'the order is Reserved: neither settled nor expired yet' };
        return status === 'Expired' ? { ok: 'the order is Expired, so it was never settled' } : `the order is ${status}`;
      });
    } else {
      await check('expired', 'expired by that transaction, after its time; the order is Expired, so it was never settled', async () => {
        const r = await mined('expiry', e.expire);
        if (!deskEvent(r, 'Expired')) return 'that transaction did not expire this order';
        if ((await client.getBlock({ blockNumber: r.blockNumber })).timestamp <= BigInt(quote.expiry)) return 'expired before its time';
        const { status } = await chain.order(quote.orderId);
        return status === 'Expired' ? null : `the order is ${status}`;
      });
    }
    return { checks, notChecked: [lock, NOT_CHECKED.free, run, ...untimed] };
  }

  const p = e.payment;
  await check('c', 'payment mined in time and confirmed', () => minedAsSaid(p));
  if (name === 'e5') {
    await check('short payment', 'another transaction, mined before the full one', async () => {
      if (e.shortPayment.txid === p.txid) return 'it is the full payment';
      return (await minedAsSaid(e.shortPayment)) ?? (e.shortPayment.height <= p.height ? null : 'mined after the full payment');
    });
  }

  await check('d', 'settled with the nullifier of exactly this payment', async () => {
    if (!isShieldedPool(p.pool)) return 'unknown pool';
    const nullifier = nullifierOf(e.desk, { txid: p.txid, pool: p.pool, index: p.index, payKey: e.opening.payKey });
    const s = deskEvent(await mined('settlement', e.settle), 'Settled');
    if (!s) return 'that transaction did not settle this order';
    if (s.args.nullifier !== nullifier) return 'the nullifier belongs to another payment';
    if (!same(e.settle.nullifier, nullifier)) return 'the file names another nullifier than the one on chain';
    const { paid } = await chain.order(quote.orderId);
    return paid === e.recipient.paidHandle || (website && e.recipient.paidHandle === undefined) ? null : 'the encrypted receipt on chain is not the one in the file';
  });

  await check('f', quote.drip > 0n ? 'the recipient got its gas' : 'no gas was asked for', async () => {
    const r = await mined('settlement', e.settle);
    if (deskEvent(r, 'DripFailed')) return 'the desk could not send the gas';
    let got: bigint;
    try {
      const at = (blockNumber: bigint) => client.getBalance({ address: quote.recipient, blockNumber });
      got = (await at(r.blockNumber)) - (await at(r.blockNumber - 1n));
    } catch {
      // Public nodes forget old state. The order fixes the amount and the contract reports a failed transfer.
      return { ok: 'the desk reported no failed gas transfer; this node no longer has the balances of that block' };
    }
    return got === quote.drip ? null : `the recipient got ${got} wei in that block`;
  });

  if (name === 'e1') {
    await check('g', 'the recipient sent a confidential transfer to another address, paying its own gas, after the settlement', async () => {
      const [r, settled] = await Promise.all([mined('transfer', e.spend), mined('settlement', e.settle)]);
      if (!sameAddress(r.from, quote.recipient)) return 'the transfer was not sent by the recipient';
      if (r.blockNumber <= settled.blockNumber) return 'the transfer is older than the settlement';
      const moved = events(r, quote.token, tokenAbi as Abi).find((x) => x.eventName === 'ConfidentialTransfer' && sameAddress(x.args.from, quote.recipient));
      if (!moved) return 'that transaction did not move confidential dollars of the recipient';
      return sameAddress(moved.args.to, e.spend.sink) && !sameAddress(e.spend.sink, quote.recipient) ? null : 'the transfer went to another address than the file says';
    });
  }
  return { checks, notChecked: [lock, shielded, received, ...(name === 'e1' ? [spend] : []), ...(website ? [] : [run]), ...untimed] };
}
