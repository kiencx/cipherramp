// Checks a g4 file again without any key: first the order in it, with the very check of `pnpm verify`, then what the new
// address did in the other team's app. What needs a key, or only our word, is listed as not checked.
import { type Abi, type Address, decodeFunctionData, getAddress, type Hex, isAddress, keccak256, type PublicClient, type Transaction, type TransactionReceipt } from 'viem';
import { tokenAbi } from '../../protocol/abi.ts';
import { TOKEN, ZERO_HANDLE } from '../../protocol/constants.ts';
import { RECEIPT_SCHEMA, type Verified, verifyEvidence, type VerifyContext } from '../../services/src/desk/verify.ts';
import { errorText } from '../../services/src/core/util.ts';
import { AMOUNTS, type AppId, APPS, COUNCIL, councilAbi, factoryAbi, type Party, poolAbi, STEPS, type StepId } from './apps.ts';
import { gasWords, NOTE, PAID_BY, SPEND_SCHEMA } from './evidence.ts';
import { GIFT } from './plan.ts';
import { eventsOf, movedIn } from './scenarios.ts';

interface Told {
  schema: string;
  simulated: boolean;
  note: string;
  app: { id: AppId; contract: string; name: string; by: string; repo: string; source: string };
  order: { orderId: string; release: string };
  parties: { new: Address; helper?: Address; payee?: Address };
  council?: Address;
  proposal?: string;
  amounts: Record<string, string>;
  ciphertexts: { moved?: string; paid?: string };
  steps: { id: StepId; what: string; by: Party; tx: Hex; from: Address; to: Address; nonce: number; block: string; gasUsed: string; gasPrice: string; fee: string; gasPaidFrom: string }[];
  gas: { withTheOrder: string; usedByNew: string; leftOfNew: string; usedByHelper: string; words: string };
  checks: { id: string; ok: boolean }[];
}
interface File {
  schema: string;
  quote: { recipient: string; orderId: string; drip: string; payout: string };
  settle: { tx: Hex; block: string };
  elsewhere: Told;
}
const eq = (a: unknown, b: unknown) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
const HASH = /^0x[0-9a-f]{64}$/i;

/** Every field the script writes. One that it does not write could say anything, and nothing here would look at it. */
const FIELDS = {
  elsewhere: 'schema simulated note app startedAt finishedAt order parties fresh council proposal amounts ciphertexts steps closedBy gas checks',
  app: 'id name by repo source readOn contract', order: 'orderId release', parties: 'new helper payee', ciphertexts: 'moved paid', closedBy: 'by why',
  gas: 'withTheOrder usedByNew leftOfNew usedByHelper words', step: 'id what by tx from to nonce block gasUsed gasPrice fee gasPaidFrom', check: 'id ok found how',
};
const strange = (o: unknown, of: keyof typeof FIELDS): string[] => Object.keys(o ?? {}).filter((k) => !FIELDS[of].split(' ').includes(k));

/** What is missing or contradicts itself, judged by the file alone. */
function malformed(f: File | null): string | null {
  const e = f?.elsewhere;
  if (f?.schema !== RECEIPT_SCHEMA || e?.schema !== SPEND_SCHEMA) return 'not a file of a spend in another app';
  if (e.simulated !== false) return 'the file says that it was simulated; nothing in it happened on a public chain';
  if (!Object.hasOwn(APPS, e.app?.id)) return 'the file names no known app';
  const { id } = e.app;
  if (!Array.isArray(e.steps) || !Array.isArray(e.checks) || !e.parties || !e.gas || !e.amounts || !e.ciphertexts || !e.order || !f.quote || !f.settle) return 'sections are missing';
  const { closedBy } = e as { closedBy?: unknown };
  const extra = [
    ...strange(e, 'elsewhere'), ...strange(e.app, 'app'), ...strange(e.order, 'order'), ...strange(e.parties, 'parties'), ...strange(e.ciphertexts, 'ciphertexts'), ...strange(closedBy, 'closedBy'), ...strange(e.gas, 'gas'),
    ...e.steps.flatMap((s) => strange(s, 'step')), ...e.checks.flatMap((c) => strange(c, 'check')), ...Object.keys(e.amounts).filter((k) => !Object.hasOwn(AMOUNTS[id], k)),
  ];
  if (extra.length) return `the file has fields that the script does not write: ${extra.join(', ')}`;
  if (e.steps.map((s) => s?.id).join() !== STEPS[id].map((s) => s.id).join()) return `the steps are not those of ${APPS[id].name}, in their order`;
  if (e.note !== NOTE || (['name', 'by', 'repo', 'source'] as const).some((k) => e.app[k] !== APPS[id][k]) || e.steps.some((s, i) => s.what !== STEPS[id][i]!.what)) return 'the words about the app, its team or the steps are not those of the script';
  if (!e.steps.every((s) => HASH.test(s.tx))) return 'a step names no transaction';
  if (new Set(e.steps.map((s) => s.tx.toLowerCase())).size !== e.steps.length) return 'two steps name the same transaction';
  const { parties: p } = e;
  const all = id === 'conclave' ? [p.new, p.helper, p.payee, e.council] : [p.new];
  if (!all.every((a) => typeof a === 'string' && isAddress(a, { strict: false })) || new Set(all.map((a) => a!.toLowerCase())).size !== all.length) return 'the parties are not different addresses';
  const wanted = Object.entries(AMOUNTS[id]).map(([k, v]) => [k, String(v)]);
  if (!wanted.every(([k, v]) => e.amounts[k!] === v)) return 'the amounts are not those of the script';
  const need = id === 'conclave' ? ['payee', 'treasury', 'rest'] : ['deposit', 'rest'];
  if (e.checks.map((c) => c?.id).join() !== need.join() || !e.checks.every((c) => c.ok === true)) return 'the run did not end with all of its own checks passed';
  return null;
}

export async function verifySpend(file: unknown, ctx: VerifyContext): Promise<Verified> {
  const { client } = ctx;
  const f = file as File;
  const wrong = malformed(f);
  const first = { id: 'spend file', ok: wrong === null, detail: wrong ?? `an order, and what its address did in ${APPS[f.elsewhere.app.id].name}` };
  if (wrong) return { checks: [first], notChecked: [] };

  const { elsewhere: e, ...receipt } = f;
  const order = await verifyEvidence(receipt, ctx);
  const checks = [first, ...order.checks.map((c) => ({ ...c, id: `order: ${c.id}` }))];
  const notChecked = order.notChecked.map((c) => ({ ...c, id: `order: ${c.id}` }));
  const check = async (id: string, detail: string, go: () => Promise<string | null | { ok: string }>) => {
    const r = await go().catch((x) => errorText(x));
    checks.push(r === null ? { id, ok: true, detail } : typeof r === 'string' ? { id, ok: false, detail: r } : { id, ok: true, detail: r.ok });
  };
  const app = APPS[e.app.id];
  const a = e.parties.new;
  const mine = e.steps.filter((s) => s.by === 'new');

  await check('app', `${app.name} at ${app.contract}, the code that was read, and it takes the token of the order`, async () => {
    if (!eq(e.app.contract, app.contract)) return `the file names another contract than the ${app.contract} of ${app.name}`;
    const code = await client.getCode({ address: app.contract });
    if (!code) return 'there is no contract at that address now';
    if (keccak256(code) !== app.codeHash) return 'its code is not the code that was read';
    const token = await client.readContract({ address: app.contract, abi: factoryAbi, functionName: 'token' });
    return eq(token, TOKEN) ? null : `it takes another token, ${token}`;
  });

  const seen = new Map<StepId, { r: TransactionReceipt; t: Transaction }>();
  const at = (id: StepId) => {
    const x = seen.get(id);
    if (!x) throw new Error(`the transaction of the step "${id}" could not be read`);
    return x;
  };
  await check('transactions', `${e.steps.length} transactions, all succeeded, each sent by whom the file names, to the contract it names, in this order and after the release`, async () => {
    const missing: string[] = [];
    for (const s of e.steps) {
      const got = await Promise.all([client.getTransactionReceipt({ hash: s.tx }), client.getTransaction({ hash: s.tx })]).catch((x) => void missing.push(`"${s.id}" (${errorText(x)})`));
      if (got) seen.set(s.id, { r: got[0], t: got[1] });
    }
    if (missing.length) return `not to be read: ${missing.join(', ')}`;
    let last = (await client.getTransactionReceipt({ hash: f.settle.tx })).blockNumber;
    for (const s of e.steps) {
      const { r, t } = at(s.id);
      const who = s.by === 'new' ? a : e.parties.helper;
      if (s.by !== 'new' && s.by !== 'helper') return `the step "${s.id}" names no known sender`;
      if (s.by !== STEPS[e.app.id].find((x) => x.id === s.id)!.by && s.id !== 'close') return `the step "${s.id}" is not one for ${s.by === 'new' ? 'the new address' : 'the helper'}`;
      if (r.status !== 'success') return `the step "${s.id}" failed on chain`;
      if (!eq(r.from, who) || !eq(s.from, who)) return `the step "${s.id}" was sent by ${r.from}, not by ${who}`;
      const to = { create: app.contract, fund: TOKEN, operator: TOKEN, open: app.contract, deposit: app.contract }[s.id as string] ?? e.council;
      if (!eq(r.to, to) || !eq(s.to, to)) return `the step "${s.id}" went to ${r.to}, not to ${to}`;
      if (r.blockNumber <= last) return `the step "${s.id}" is not later than the one before it`;
      last = r.blockNumber;
      const fee = r.gasUsed * r.effectiveGasPrice;
      if (s.block !== String(r.blockNumber) || s.gasUsed !== String(r.gasUsed) || s.gasPrice !== String(r.effectiveGasPrice) || s.fee !== String(fee) || s.nonce !== t.nonce || s.gasPaidFrom !== PAID_BY[s.by]) return `block, gas, price, nonce or payer of the step "${s.id}" are not those on chain`;
    }
    return null;
  });

  await check('new address', 'the address of the order; its first transaction ever is the first one here, and it had none before the order', async () => {
    if (!eq(a, f.quote.recipient)) return 'the order paid another address';
    if (!eq(e.order.release, f.settle.tx) || !eq(e.order.orderId, f.quote.orderId)) return 'the spend names another order than the receipt beside it';
    const nonces = mine.map((s) => at(s.id).t.nonce);
    return nonces.every((n, i) => n === i) ? null : `its transactions have the numbers ${nonces.join(', ')}; a new address begins with 0 and leaves none out`;
  });

  const lastBlock = BigInt(e.steps.at(-1)!.block);
  await check('gas', 'the new address never had other BNB than the gas of its order: what came with it, less its own fees, is what it had at the end', async () => {
    const fees = mine.reduce((n, s) => n + at(s.id).r.gasUsed * at(s.id).r.effectiveGasPrice, 0n);
    const others = e.steps.filter((s) => s.by === 'helper').reduce((n, s) => n + at(s.id).r.gasUsed * at(s.id).r.effectiveGasPrice, 0n);
    const left = GIFT - fees;
    if (f.quote.drip !== String(GIFT) || e.gas.withTheOrder !== String(GIFT)) return 'the order gave another amount of gas';
    if (e.gas.usedByNew !== String(fees) || e.gas.leftOfNew !== String(left) || e.gas.usedByHelper !== String(others) || e.gas.words !== gasWords(fees)) return 'the sums of the gas in the file are not those on chain';
    const release = BigInt(f.settle.block);
    const old = await Promise.all([client.getBalance({ address: a, blockNumber: release - 1n }), client.getBalance({ address: a, blockNumber: release }), client.getBalance({ address: a, blockNumber: lastBlock })]).catch(() => null);
    if (old) {
      if (old[0] !== 0n) return `it held ${old[0]} wei before the release`;
      if (old[1] !== GIFT) return `it held ${old[1]} wei after the release, and the order gave ${GIFT}`;
      return old[2] === left ? null : `it held ${old[2]} wei at the end; the order's gas less its fees is ${left}`;
    }
    const [now, count] = await Promise.all([client.getBalance({ address: a }), client.getTransactionCount({ address: a })]);
    if (count !== mine.length) return `it has sent ${count} transactions by now, and this node no longer has the balances of those blocks; try --rpc with a node that does`;
    // Anybody can send BNB to an address at any time, so more than that says nothing about the days of the run.
    if (now > left) {
      notChecked.push({ id: 'BNB from elsewhere', why: `the address holds ${now - left} wei more today than its order left it, and this node no longer has the balances of those blocks; try --rpc with a node that does` });
      return { ok: 'its fees and the sums in the file are those on chain; whether other BNB came before the last step is not checked' };
    }
    return now === left ? { ok: 'its BNB of today is the gas of the order less its own fees, so none came from elsewhere; this node no longer has the balances of those blocks' }
      : `it holds ${now} wei today; the order's gas less its fees is ${left}`;
  });

  // Dollars: an empty balance just before the release, then only the release came in.
  const release = await client.getTransactionReceipt({ hash: f.settle.tx }).catch(() => null);
  await check('dollars from the order', 'the release of this order moved confidential dollars from the desk to the new address', async () => {
    if (!release) return 'the release could not be read';
    return movedIn(release, getAddress(ctx.deployment.desk), a) ? null : 'the release moved no dollars to the new address';
  });
  const before = await client.readContract({ address: TOKEN, abi: tokenAbi, functionName: 'confidentialBalanceOf', args: [a], blockNumber: BigInt(f.settle.block) - 1n }).catch(() => null);
  if (before === null) notChecked.push({ id: 'dollars before the order', why: 'this node no longer has the state of the block before the release; try --rpc with a node that does' });
  else checks.push(before === ZERO_HANDLE ? { id: 'dollars before the order', ok: true, detail: 'the new address had never held this token before the release' } : { id: 'dollars before the order', ok: false, detail: 'the new address held this token before the release' });
  const others = await incoming(client, a, BigInt(f.settle.block), lastBlock).catch(() => null);
  if (others === null) notChecked.push({ id: 'dollars since the order', why: 'this node does not give the events of those blocks; try --rpc with one that does' });
  else {
    const strange = others.filter((tx) => !eq(tx, f.settle.tx));
    checks.push({ id: 'dollars since the order', ok: !strange.length && others.length === 1, detail: strange.length ? `it also got dollars in ${strange[0]}` : others.length === 1 ? 'no other transfer of the token came in until the last step' : 'the event of the release was not found' });
  }

  if (e.app.id === 'conclave') await conclave();
  else await veilline();

  async function conclave() {
    const [b, c, council] = [e.parties.helper!, e.parties.payee!, e.council!];
    const on = (id: StepId, name: string) => eventsOf(at(id).r, council, councilAbi as Abi).find((x) => x.eventName === name)?.args;
    await check('council', 'made by the factory of Conclave in the first step: two signers, the new address and the helper, and both must approve', async () => {
      const made = eventsOf(at('create').r, app.contract, factoryAbi as Abi).find((x) => x.eventName === 'Created')?.args;
      const signers = (made?.signers ?? []) as string[];
      return made && eq(made.conclave, council) && signers.length === 2 && eq(signers[0], a) && eq(signers[1], b) && made.threshold === COUNCIL.threshold ? null : 'the factory made another council in that transaction';
    });
    await check('treasury', 'the new address moved confidential dollars into the council', async () => (eq(movedIn(at('fund').r, a, council), e.ciphertexts.moved) ? null : 'that transaction did not move the ciphertext the file names from the new address to the council'));
    await check('proposal and votes', 'the new address proposed to pay the third address; both signers voted; the vote was closed', async () => {
      const p = on('propose', 'Proposed');
      if (!p || String(p.id) !== e.proposal || !eq(p.proposer, a) || !eq(p.to, c)) return 'the council recorded another proposal';
      const call = decodeFunctionData({ abi: councilAbi, data: at('propose').t.input });
      if (call.functionName !== 'propose' || !eq(call.args[0], c)) return 'the proposal pays another address';
      for (const [id, who] of [['vote', a], ['helper-vote', b]] as const) {
        const v = on(id, 'Voted');
        if (!v || v.id !== p.id || !eq(v.signer, who)) return `the council did not record the vote of ${who}`;
      }
      return on('close', 'Closed')?.id === p.id ? null : 'the vote was not closed';
    });
    await check('payment', 'the vote passed, by the result that Zama signed and the council checked, and the treasury moved confidential dollars to the third address; with two signers who must both approve, both had said yes', async () => {
      const end = on('finalize', 'Finalized');
      if (!end || String(end.id) !== e.proposal || end.passed !== true) return 'the proposal was not carried out';
      return eq(movedIn(at('finalize').r, council, c), e.ciphertexts.paid) ? null : 'the treasury did not move the ciphertext the file names to the third address';
    });
    notChecked.push(
      { id: 'amounts', why: 'needs a key: how much went into the treasury, how much was paid and what is left are encrypted. The file gives the numbers that we decrypted' },
      { id: 'who is who', why: 'nothing public says that the helper wallet and the third address are ours; they are, and nobody else took part' },
    );
  }
  async function veilline() {
    await check('account', 'the pool opened an account for the new address', async () => (eventsOf(at('open').r, app.contract, poolAbi as Abi).some((x) => x.eventName === 'AccountOpened' && eq(x.args.account, a)) ? null : 'the pool opened no account for it'));
    await check('permission', 'the new address allowed the pool, and nobody else, to take its dollars', async () => {
      const call = decodeFunctionData({ abi: tokenAbi, data: at('operator').t.input });
      return call.functionName === 'setOperator' && eq(call.args[0], app.contract) ? null : 'that transaction allowed something else';
    });
    await check('deposit', 'the pool took confidential dollars of the new address and recorded its deposit', async () => {
      const { r } = at('deposit');
      if (!eq(movedIn(r, a, app.contract), e.ciphertexts.moved)) return 'that transaction did not move the ciphertext the file names from the new address to the pool';
      return eventsOf(r, app.contract, poolAbi as Abi).some((x) => x.eventName === 'Deposited' && eq(x.args.account, a)) ? null : 'the pool recorded no deposit';
    });
    notChecked.push({ id: 'amounts', why: 'needs a key: how much was deposited and what is left are encrypted. The file gives the numbers that we decrypted' });
  }
  notChecked.push(
    { id: 'the other team', why: `nothing public says that the team of ${app.name} knows of this; it does not work with CipherRamp` },
    { id: 'value', why: 'these are test dollars that anyone can make' },
    { id: 'words', why: 'the times of the run, the day the app was read, how long the pool may take dollars, what the script found before its first step (`fresh`), why the vote was closed by whom (`closedBy`) and the text of its own checks are only told' },
  );
  return { checks, notChecked };
}

/** The transactions that moved the token to this address, between two blocks. */
async function incoming(client: PublicClient, to: Address, from: bigint, until: bigint): Promise<Hex[]> {
  const found: Hex[] = [];
  const STEP = 5_000n;
  if (until - from > 200n * STEP) throw new Error('too many blocks to look through');
  for (let at = from; at <= until; at += STEP) {
    const toBlock = at + STEP - 1n < until ? at + STEP - 1n : until;
    const event = tokenAbi.find((x) => x.type === 'event' && x.name === 'ConfidentialTransfer')! as Extract<(typeof tokenAbi)[number], { type: 'event' }>;
    for (const l of await client.getLogs({ address: TOKEN, event, args: { to }, fromBlock: at, toBlock })) found.push(l.transactionHash);
  }
  return found;
}
