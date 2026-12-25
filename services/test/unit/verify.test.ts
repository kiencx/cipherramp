// verify.ts against the real answers of chain 97 and the Zcash testnet to the live G1 files, recorded by
// scripts/record-verify.ts. No network here.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PublicClient } from 'viem';
import { describe, expect, it } from 'vitest';
import type { Case } from '../../src/core/timings.ts';
import { LIVE_DEPLOYMENT, loadDeployment, REPO } from '../../src/core/config.ts';
import { verifyEvidence } from '../../src/desk/verify.ts';
import type { ZcashServer } from '../../src/zcash/types.ts';
import { recording, replaying } from '../support/replay.ts';
import { unpack } from '../support/remote.ts';

type Evidence = Record<string, any>; // eslint-disable-line -- test data that the tests take apart
const recorded = readFileSync(join(import.meta.dirname, '../fixtures/verify-live.json'), 'utf8');
const { evidence, answers, files } = unpack(recorded) as { evidence: Record<Case, Evidence>; answers: Record<string, any>; files: string[] };
const deployment = loadDeployment(LIVE_DEPLOYMENT);
const live = (name: string): Evidence => JSON.parse(readFileSync(join(REPO, 'evidence', name), 'utf8'));
const file = (name: Case, change: (e: Evidence) => void = () => {}): Evidence => {
  const e = structuredClone(evidence[name]);
  change(e);
  return e;
};
const verify = (e: unknown, a = answers, d = deployment) => verifyEvidence(e, { client: replaying<PublicClient>(a), server: replaying<ZcashServer>(a), deployment: d });
/** The ids of the checks that fail. */
const fails = async (e: unknown, a = answers, d = deployment) => (await verify(e, a, d)).checks.filter((c) => !c.ok).map((c) => c.id);
/** The recording with some answers changed: those of `method` whose question contains `about`. */
const answering = (method: string, about: string, change: (r: any) => unknown) => {
  const out = structuredClone(answers);
  const keys = Object.keys(out).filter((k) => k.startsWith(`["${method}"`) && k.includes(about));
  expect(keys.length, `${method} ${about}`).toBeGreaterThan(0);
  for (const k of keys) out[k] = change(out[k]);
  return out;
};

describe('verify, without any key', () => {
  it.each([
    ['e1', ['file', 'assertions', 'desk', 'a', 'roles', 'c', 'd', 'f', 'g'], ['b', 'c', 'e', 'g', 'run', 'timings']],
    ['e2', ['file', 'assertions', 'desk', 'a', 'roles', 'never settled'], ['b', 'free inventory', 'run', 'timings']],
    ['e3', ['file', 'assertions', 'desk', 'a', 'roles', 'expired'], ['b', 'free inventory', 'run', 'timings']],
    ['e4', ['file', 'assertions', 'desk', 'a', 'roles', 'c', 'd', 'f'], ['b', 'c', 'e', 'run', 'timings']],
    ['e5', ['file', 'assertions', 'desk', 'a', 'roles', 'c', 'short payment', 'd', 'f'], ['b', 'c', 'e', 'run', 'timings']],
  ] as [Case, string[], string[]][])('%s: says what it checked, and what it cannot check', async (name, checked, not) => {
    const r = await verify(file(name));
    expect(r.checks.filter((c) => !c.ok)).toEqual([]);
    expect(r.checks.map((c) => c.id)).toEqual(checked);
    expect(r.notChecked.map((n) => n.id)).toEqual(not);
    expect(r.notChecked.every((n) => ['run', 'timings'].includes(n.id) || n.why.startsWith('needs a key'))).toBe(true);
  });

  it('a file without a section its case must have fails, whichever it is', async () => {
    const must: Record<Case, string[]> = {
      e1: ['payment', 'opening', 'settle', 'recipient', 'watcher', 'spend'], e2: ['freeBefore', 'freeAfter'], e3: ['freeBefore', 'freeAfter', 'expire'],
      e4: ['payment', 'opening', 'settle', 'recipient', 'watcher'], e5: ['payment', 'opening', 'settle', 'recipient', 'watcher', 'shortPayment'],
    };
    for (const [name, sections] of Object.entries(must) as [Case, string[]][]) {
      for (const s of ['chainId', 'desk', 'deskDeployTx', 'roles', 'quote', 'signature', 'quoteDigest', 'reserve', 'lock', 'timings', 'assertions', ...sections]) {
        const { checks } = await verify(file(name, (e) => delete e[s]));
        expect(checks, `${name} without ${s}`).toEqual([{ id: 'file', ok: false, detail: expect.stringContaining(s) }]);
      }
    }
  });

  it('a paid order cannot pass as one that was not paid', async () => {
    expect(await fails(file('e1', (e) => (e.case = 'e2')))).toEqual(['file']);
    const stripped = file('e1', (e) => {
      e.case = 'e2';
      e.freeBefore = e.freeAfter = '1';
      e.lock.value = '0';
      e.assertions = evidence.e2.assertions;
      for (const s of ['payment', 'opening', 'settle', 'recipient', 'watcher', 'spend']) delete e[s];
    });
    expect((await verify(stripped)).checks.at(-1)).toEqual({ id: 'never settled', ok: false, detail: 'the order is Settled' });
    expect(await fails({ ...stripped, case: 'e3', lock: evidence.e1.lock, assertions: evidence.e3.assertions, expire: { tx: evidence.e3.expire.tx } })).toEqual(['expired']);
    for (const bad of [null, {}, { case: 'e9' }, { case: 'constructor' }, 5, 'e1', []]) expect(await fails(bad)).toEqual(['file']);
  });

  it('e2 may have expired since', async () => {
    const later = answering('readContract', evidence.e2.quote.orderId, (o) => ({ ...o, status: 3 }));
    expect((await verify(file('e2'), later)).checks.at(-1)).toMatchObject({ ok: true, detail: 'the order is Expired, so it was never settled' });
    for (const status of [0, 2]) {
      expect(await fails(file('e2'), answering('readContract', evidence.e2.quote.orderId, (o) => ({ ...o, status })))).toEqual(['never settled']);
    }
  });

  it('e3 needs the event of its own order, in a transaction that succeeded, after the expiry', async () => {
    const { expire, reserve, quote } = evidence.e3;
    expect(await fails(file('e3', (e) => (e.expire = { tx: reserve.tx })))).toEqual(['roles', 'expired']); // the reserver sent it
    expect(await fails(file('e3', (e) => (e.expire = {})))).toEqual(['roles', 'expired']);
    expect(await fails(file('e3'), answering('getTransactionReceipt', expire.tx, (r) => ({ ...r, status: 'reverted' })))).toEqual(['expired']);
    expect(await fails(file('e3'), answering('getBlock', '', () => ({ timestamp: BigInt(quote.expiry) })))).toEqual(['expired']);
    for (const status of [1, 2]) expect(await fails(file('e3'), answering('readContract', quote.orderId, (o) => ({ ...o, status })))).toEqual(['expired']);
    const foreign = answering('getTransactionReceipt', expire.tx, (r) => ({ ...r, logs: r.logs.map((l: any) => ({ ...l, topics: [l.topics[0], evidence.e2.quote.orderId, ...l.topics.slice(2)] })) }));
    expect(await fails(file('e3'), foreign)).toEqual(['expired']);
  });

  it.each([
    ['the payout', (e) => (e.quote.payout = '124201'), ['assertions', 'a']],
    ['the recipient', (e) => (e.quote.recipient = e.quote.checker), ['a', 'g']],
    ['the signature', (e) => (e.signature = evidence.e4.signature), ['a']],
    ['the lock', (e) => (e.lock.handle = evidence.e4.lock.handle), ['a']],
    ['the reservation', (e) => (e.reserve = evidence.e4.reserve), ['a']],
    ['the opening', (e) => (e.opening = evidence.e4.opening), ['d']],
    ['the payment', (e) => (e.payment = evidence.e4.payment), ['d']],
    ['the note index', (e) => (e.payment.index = 0), ['d']],
    ['the pool', (e) => (e.payment.pool = 'transparent'), ['d']],
    ['the height', (e) => (e.payment.height = evidence.e4.payment.height), ['c']],
    ['the block', (e) => (e.payment.blockHash = evidence.e4.payment.blockHash), ['c']],
    ['the settlement', (e) => (e.settle = evidence.e4.settle), ['d', 'g']],
    ['the receipt', (e) => (e.recipient.paidHandle = evidence.e4.recipient.paidHandle), ['d']],
    ['a quote field', (e) => delete e.quote.salt, ['a']],
    ['the nullifier', (e) => (e.settle.nullifier = evidence.e4.settle.nullifier), ['d']],
    ['the block of the reservation', (e) => (e.reserve.block = '1'), ['a']],
    ['the gas of the settlement', (e) => (e.settle.gasUsed = '1'), ['d', 'f', 'g']],
    ['the chain', (e) => (e.chainId = 56), ['desk']],
    ['the deployment', (e) => (e.deskDeployTx = e.reserve.tx), ['desk']],
    ['the decrypted lock', (e) => (e.lock.value = '7'), ['assertions']],
    ['the decrypted balance', (e) => (e.recipient.balance = '1'), ['assertions']],
    ['the decrypted receipt', (e) => (e.recipient.paid = '1'), ['assertions']],
    ['the gas balance', (e) => (e.recipient.gasBalance = '1'), ['assertions']],
    ['the amount paid', (e) => (e.payment.zat = '19999'), ['assertions']],
    ['a transfer that does not exist', (e) => (e.spend.tx = `0x${'ab'.repeat(32)}`), ['g']],
    ['no transfer', (e) => (e.spend = { x: 1 }), ['g']],
    ['the settlement as transfer', (e) => (e.spend = { ...e.settle, sink: e.spend.sink }), ['g']],
    ['the sink', (e) => (e.spend.sink = e.quote.checker), ['g']],
  ] as [string, (e: Evidence) => void, string[]][])('e1 with %s of another order, or changed, fails', async (_, change, ids) => {
    expect(await fails(file('e1', change))).toEqual(ids);
  });

  it('e5: the short payment must be another one, before the full one', async () => {
    expect(await fails(file('e5', (e) => (e.shortPayment = { ...e.payment, zat: '1' })))).toEqual(['short payment']);
    expect(await fails(file('e5', (e) => (e.shortPayment.zat = e.quote.zatoshi)))).toEqual(['assertions']);
    expect(await fails(file('e5', (e) => (e.shortPayment.height = e.payment.height)))).toEqual(['short payment']);
  });

  it('chain answers that contradict the file fail', async () => {
    const { settle, payment, reserve } = evidence.e1;
    const of = (tx: string, change: (r: any) => unknown) => answering('getTransactionReceipt', tx, change);
    expect(await fails(file('e1'), of(settle.tx, (r) => ({ ...r, status: 'reverted' })))).toEqual(['d', 'f', 'g']);
    expect(await fails(file('e1'), of(reserve.tx, (r) => ({ ...r, status: 'reverted' })))).toEqual(['a']);
    expect(await fails(file('e1'), answering('txHeight', payment.txid, () => null))).toEqual(['c']);
    expect(await fails(file('e1'), answering('latest', '', () => ({ height: payment.height + 1, hash: '' })))).toEqual(['c']);
    expect(await fails(file('e1'), answering('getBalance', evidence.e1.quote.recipient, () => 5n))).toEqual(['f']);
  });

  it('a node that forgot the old balances: passes, but does not claim to have seen them', async () => {
    const forgetful = Object.fromEntries(Object.entries(answers).filter(([k]) => !k.startsWith('["getBalance"')));
    const f = (await verify(file('e1'), forgetful)).checks.find((c) => c.id === 'f')!;
    expect(f).toMatchObject({ ok: true, detail: expect.stringContaining('no longer has the balances') });
  });

  it('every live file of G1 verifies, and none was changed since it was recorded', async () => {
    expect(files).toHaveLength(9);
    for (const f of files) expect((await verify(live(f))).checks.filter((c) => !c.ok), f).toEqual([]);
    for (const e of Object.values(evidence)) expect(files.map(live)).toContainEqual(e);
  });

  it('a run that failed, or that leaves out what its case must show, does not verify', async () => {
    for (const f of files) {
      const e = live(f);
      expect(await fails({ ...e, assertions: [] }), f).toEqual(['assertions']);
      for (const a of e.assertions as { id: string; ok: boolean }[]) {
        const rest = e.assertions.filter((x: { id: string }) => x.id !== a.id);
        expect(await fails({ ...e, assertions: [...rest, { ...a, ok: false }] }), `${f} ${a.id}`).toEqual(['assertions']);
        expect(await fails({ ...e, assertions: [...e.assertions, { ...a, ok: 'true' }] }), `${f} ${a.id}`).toEqual(['assertions']);
        // `h` is this very check, and `timings` came later than the first files.
        if (a.id !== 'h' && a.id !== 'timings') expect(await fails({ ...e, assertions: rest }), `${f} without ${a.id}`).toEqual(['assertions']);
      }
      if (e.case !== 'e2') expect(await fails({ ...e, case: 'e2' }), f).not.toEqual([]);
    }
    expect(await fails(file('e1', (e) => (e.assertions = { a: true })))).toEqual(['assertions']);
    expect(await fails(file('e2', (e) => (e.freeAfter = '1')))).toEqual(['assertions']);
  });

  it('step times: required from schema 2 on, and never fewer than the file claims', async () => {
    const newer = live(files.findLast((f) => f.endsWith('e1.json'))!);
    expect(await fails({ ...newer, schema: 'cipherramp/evidence/2' })).toEqual([]);
    expect(await fails({ ...newer, timings: newer.timings.slice(1) })).toEqual(['assertions']);
    expect(await fails({ ...newer, timings: 'all' })).toEqual(['assertions']);
    const silent = { ...newer, assertions: newer.assertions.filter((a: { id: string }) => a.id !== 'timings') };
    expect((await verify(silent)).notChecked.map((n) => n.id)).toContain('timings');
    expect(await fails({ ...silent, schema: 'cipherramp/evidence/2' })).toEqual(['assertions']);
    expect(await fails({ ...newer, schema: 'cipherramp/evidence/3' })).toEqual(['file']);
  });

  it('only the desk on record counts, on chain 97', async () => {
    const elsewhere = { ...deployment, desk: evidence.e1.quote.recipient };
    expect(await fails(file('e1'), answers, elsewhere)).toEqual(['desk']);
    expect(await fails(file('e1'), answering('getChainId', '', () => 56))).toEqual(['desk']);
    // A simulated file is about a fork; on a public node it proves nothing, also when it names the real desk.
    const node = { ...answers, '["request",{"method":"web3_clientVersion"}]': 'Geth/v1.5.12' };
    expect(await fails(file('e1', (e) => (e.simulated = true)), node)).toEqual(['desk']);
    expect(await fails(file('e1', (e) => (e.simulated = true)), { ...node, '["request",{"method":"web3_clientVersion"}]': 'anvil/v1.10.1' })).toEqual([]);
    expect(await fails(file('e1', (e) => delete e.simulated))).toEqual(['file']);
  });

  it('the roles are the desk\'s own, now or earlier, and sent their transactions', async () => {
    const other = evidence.e1.quote.checker;
    for (const name of ['e1', 'e2', 'e3', 'e4', 'e5'] as const) {
      for (const role of ['owner', 'reserver', 'settler', 'quoteSigner']) expect(await fails(file(name, (e) => (e.roles[role] = other))), `${name} ${role}`).toEqual(['roles']);
    }
    // After the keys were changed: the old set stands in the history of the deployment file.
    // By name, not by place: with every change of the keys another set comes first.
    const then = deployment.roles.find((r) => r.reserver.toLowerCase() === evidence.e1.roles.reserver.toLowerCase());
    expect(then).toBeDefined();
    const now = { ...then!, reserver: other, settler: evidence.e4.quote.checker };
    expect(await fails(file('e1'), answers, { ...deployment, roles: [now, then!] })).toEqual([]);
    expect(await fails(file('e1'), answers, { ...deployment, roles: [now] })).toEqual(['roles']);
    // Known addresses that did not send this order's transactions.
    for (const [role, tx] of [['reserver', evidence.e1.reserve.tx], ['settler', evidence.e1.settle.tx]] as const) {
      expect(await fails(file('e1'), answering('getTransactionReceipt', tx, (r) => ({ ...r, from: other }))), role).toEqual(['roles']);
    }
    expect(await fails(file('e3'), answering('getTransactionReceipt', evidence.e3.expire.tx, (r) => ({ ...r, from: other })))).toEqual(['roles']);
  });

  it('the transfer of e1 is one of the recipient, after the settlement', async () => {
    const { spend, settle, quote } = evidence.e1;
    const spent = (change: (r: any) => unknown) => fails(file('e1', (e) => delete e.spend.block), answering('getTransactionReceipt', spend.tx, change));
    expect(await spent((r) => r)).toEqual([]);
    expect(await spent((r) => ({ ...r, status: 'reverted' }))).toEqual(['g']);
    expect(await spent((r) => ({ ...r, from: quote.checker }))).toEqual(['g']);
    expect(await spent((r) => ({ ...r, blockNumber: BigInt(settle.block) }))).toEqual(['g']);
    expect(await spent((r) => ({ ...r, logs: [] }))).toEqual(['g']);
  });

  it('a payment mined after the last allowed height fails, whatever else holds', async () => {
    const { payment, quote } = evidence.e1;
    for (const [height, ids] of [[quote.payByHeight, []], [quote.payByHeight + 1, ['c']]] as const) {
      const later = answering('txHeight', payment.txid, () => height);
      Object.assign(later, { [`["blockHash",${height}]`]: payment.blockHash });
      for (const k of Object.keys(later).filter((k) => k.startsWith('["latest"'))) later[k] = { height: height + 10, hash: '' };
      expect(await fails(file('e1', (e) => (e.payment.height = height)), later)).toEqual(ids);
    }
  });

  it('a receipt from the website: the same checks, without what only a run of G1 has', async () => {
    const receipt = (change: (r: Evidence) => void = () => {}): Evidence => {
      const e = structuredClone(evidence.e1);
      const r: Evidence = {
        schema: 'cipherramp/receipt/1', chainId: 97, desk: e.desk, quote: e.quote, signature: e.signature, reserve: { tx: e.reserve.tx, block: e.reserve.block },
        lock: e.lock, payment: { ...e.payment, zat: undefined }, opening: e.opening, settle: { tx: e.settle.tx, block: e.settle.block, nullifier: e.settle.nullifier },
        recipient: { balanceHandle: e.recipient.balanceHandle, balance: e.recipient.balance, gasBalance: e.recipient.gasBalance },
      };
      change(r);
      return r;
    };
    const { checks, notChecked } = await verify(receipt());
    expect(checks.map((c) => [c.id, c.ok])).toEqual(['file', 'assertions', 'desk', 'a', 'c', 'd', 'f'].map((id) => [id, true]));
    expect(notChecked.map((n) => n.id)).toEqual(['b', 'c', 'e']);
    // A browser that could not reach Zama's relayer has no values; the rest still verifies.
    expect(await fails(receipt((r) => ((r.lock = { handle: null, value: null }), (r.recipient = { balanceHandle: null, balance: null, gasBalance: null }))))).toEqual([]);
    for (const s of ['chainId', 'desk', 'quote', 'signature', 'reserve', 'lock', 'payment', 'opening', 'settle', 'recipient']) expect(await fails(receipt((r) => delete r[s])), s).toEqual(['file']);
    for (const [ids, change] of [
      [['file'], (r) => (r.mock = true)], [['file'], (r) => (r.opening = null)], [['desk'], (r) => (r.chainId = 1)], [['a'], (r) => (r.signature = evidence.e4.signature)],
      [['a'], (r) => (r.lock.handle = evidence.e4.lock.handle)], [['assertions'], (r) => (r.lock.value = '5')], [['assertions'], (r) => (r.recipient.balance = '5')],
      [['c'], (r) => (r.payment.blockHash = evidence.e4.payment.blockHash)], [['d'], (r) => (r.settle.nullifier = evidence.e4.settle.nullifier)], [['d'], (r) => (r.opening = evidence.e4.opening)],
    ] as [string[], (r: Evidence) => void][]) expect(await fails(receipt(change)), change.toString()).toEqual(ids);
  });

  it('the recording gives back what it was given', async () => {
    const store = {};
    const live = recording({ async txHeight(id: string) { return id === 'a' ? 5 : null; } }, store);
    await live.txHeight('a');
    expect(await replaying<typeof live>(store).txHeight('a')).toBe(5);
    await expect(replaying<typeof live>(store).txHeight('b')).rejects.toThrow('not found');
  });
});
