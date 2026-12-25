// Paying with Noir Wallet: the official adapter in front of a wallet made here, and what an order remembers of it.
import { NoirZcashWalletAdapter, type NoirZcashProvider } from '@rhea-finance/zcash-wallet-adapter/noir-wallet';
import { describe, expect, it } from 'vitest';
import { payWithNoir, saidAbout } from '../lib/noir';
import { fromSession } from '../lib/slip';
import { desk, until } from './support/desk';
import { someAddress } from './support/world';

const TXID = '19cdb371e07ada1e700a716c4ff3fccbad6736b230f2f517bd63f64020facfe1';
const r = { payTo: 'utest1desk', zatoshi: 50_000n, memo: `CR1:${'ab'.repeat(32)}` };
const code = (n: number, message = 'no') => Object.assign(new Error(message), { code: n });
function wallet(o: { shielded?: string; connect?: () => unknown; send?: () => unknown; taken?: boolean } = {}) {
  const asked: { method: string; params?: readonly unknown[] }[] = [];
  const provider: NoirZcashProvider = {
    request: async <T,>(a: { method: string; params?: readonly unknown[] }) => {
      asked.push(a);
      if (a.method === 'zcash_requestAccounts') return (o.connect ? o.connect() : { transparent: 'tm1', shielded: o.shielded ?? 'utest1me' }) as T;
      if (a.method === 'zcash_sendTransaction') return (o.send ? o.send() : TXID) as T;
      throw new Error(`not expected: ${a.method}`);
    },
    on: () => {},
  };
  const handed: number[] = [];
  const pay = (open = () => true) => payWithNoir(new NoirZcashWalletAdapter({ network: 'testnet', provider }), r, open, () => handed.push(asked.length) > 0 && !o.taken);
  return { pay, handed, sends: () => asked.filter((a) => a.method === 'zcash_sendTransaction') };
}
const fail = (e: unknown) => () => { throw e; };

describe('payWithNoir', () => {
  it('sends exactly the request, once, from the shielded balance, and remembers it before it is sent', async () => {
    const w = wallet();
    expect(await w.pay()).toEqual({ kind: 'sent', txid: TXID });
    expect(w.sends()).toEqual([{ method: 'zcash_sendTransaction', params: [{ to: r.payTo, amount: '0.0005', memo: r.memo, fundingSource: 'shielded' }] }]);
    expect(w.handed).toEqual([1]);
  });
  it.each([
    ['a wallet on mainnet', { shielded: 'u1mainnet' }, 'mainnet'],
    ['no shielded address', { shielded: '' }, 'failed'],
    ['a refused connection', { connect: fail(code(4001)) }, 'declined'],
    ['a refused connection, as Noir 2.3.0 says it', { connect: fail(new Error('User rejected the request')) }, 'declined'],
    ['a question still open', { connect: fail(code(-32002)) }, 'pending'],
    ['a broken wallet', { connect: fail(new Error('locked')) }, 'failed'],
  ] as const)('%s: nothing is handed over', async (_, o, kind) => {
    const w = wallet(o);
    expect((await w.pay()).kind).toBe(kind);
    expect(w.sends()).toEqual([]);
    expect(w.handed).toEqual([]);
  });
  it('asks again whether the request is open after the first window of the wallet', async () => {
    let open = true;
    const w = wallet({ connect: () => ((open = false), { transparent: 'tm1', shielded: 'utest1me' }) });
    expect(await w.pay(() => open)).toEqual({ kind: 'closed' });
    expect(w.sends()).toEqual([]);
  });
  it('does not send when the order was handed over already', async () => {
    const w = wallet({ taken: true });
    expect(await w.pay()).toEqual({ kind: 'already' });
    expect(w.sends()).toEqual([]);
  });
  it.each([
    ['a bare code of a refusal, which does not say when', fail(code(4001)), 'unknown'],
    ['the same code with the words of Noir 2.3.0', fail(code(4001, 'User rejected the transaction')), 'declined'],
    ['declined, as Noir 2.3.0 says it', fail(new Error('User rejected the transaction')), 'declined'],
    ['an error of the wallet', fail(code(-32000, 'broadcast failed')), 'unknown'],
    ['words that are nearly those of a refusal', fail(new Error('User rejected the transaction request.')), 'unknown'],
    ['a hardware wallet that may still sign', fail(new Error('User cancelled the transaction')), 'unknown'],
    ['a second question open', fail(code(-32002)), 'unknown'],
    ['the extension went away', fail(new Error('Extension context invalidated')), 'unknown'],
    ['no transaction id', () => ({ ok: true }), 'unknown'],
  ] as const)('after it was handed over: %s', async (_, send, kind) => {
    expect((await wallet({ send }).pay()).kind).toBe(kind);
  });
});

it('hands nothing over for an address that is not on testnet', async () => {
  let asked = 0;
  const noir = { connect: async () => ({ transparent: 'tm1', shielded: 'utest1me' }), signAndSendTransaction: async () => (asked++, TXID) } as unknown as Parameters<typeof payWithNoir>[0];
  expect(await payWithNoir(noir, { ...r, payTo: 'u1desk' }, () => true, () => true)).toMatchObject({ kind: 'failed' });
  expect(asked).toBe(0);
});
it('what a tab said about its own click does not stand under the payment of another', () => {
  const s = { text: 'You declined in Noir Wallet. Nothing was sent.', attempt: 'A', before: 'Z' };
  const at = (state: 'asked' | 'sent' | 'back', attempt: string) => ({ state, txid: null, attempt }) as Parameters<typeof saidAbout>[1];
  for (const mine of [null, at('back', 'A'), at('asked', 'A'), at('back', 'Z')]) expect(saidAbout(s, mine)).toBe(s.text);
  for (const theirs of [at('asked', 'B'), at('sent', 'B'), at('back', 'B'), at('asked', 'Z')]) expect(saidAbout(s, theirs)).toBeNull();
  expect(saidAbout(null, null)).toBeNull();
});

describe('what an order remembers', () => {
  const [A, B] = ['click A', 'click B'];
  const sent = (attempt: string) => ({ state: 'sent' as const, txid: TXID, attempt });
  const open = async () => {
    const d = desk('own-unpaid');
    const s = d.open();
    await s.start({ recipient: someAddress(), zatoshi: 50_000n });
    const x = await until(s, (y) => fromSession(y, 60_000).request?.state === 'open');
    const tab = async () => {
      const t = d.open();
      expect(await t.resume()).toBe(true);
      await until(t, (y) => y.signed !== null);
      return t;
    };
    return { d, s, tab, id: x.signed!.quote.orderId };
  };
  it('survives a reload, belongs to one order only, and goes away with it', async () => {
    const { d, s, tab, id } = await open();
    expect(s.hand(`0x${'00'.repeat(32)}`, A)).toBe(false);
    s.answered(`0x${'00'.repeat(32)}`, A, sent(A));
    expect(s.snapshot().handed).toBeNull();
    expect(s.hand(id, A)).toBe(true);
    s.close();
    const again = await tab();
    expect(again.snapshot().handed).toEqual({ state: 'asked', txid: null, attempt: A });
    again.answered(id, A, null);
    expect(again.snapshot().handed).toBeNull();
    expect([...d.store.values()][0]).not.toContain('handed');
    expect(again.hand(id, B)).toBe(true);
    again.reset();
    expect(again.snapshot().handed).toBeNull();
    expect(d.store.size).toBe(0);
  });
  it('two tabs: the second cannot hand it over, nor undo what the first one did', async () => {
    const { s, tab, id } = await open();
    const other = await tab();
    expect(s.hand(id, A)).toBe(true);
    expect(other.snapshot().handed).toBeNull(); // no storage event in this test
    expect(other.hand(id, B)).toBe(false);
    expect(other.snapshot().handed?.attempt).toBe(A);
    other.answered(id, B, null);
    s.answered(id, A, sent(A));
    other.answered(id, B, null);
    other.reread();
    expect(other.snapshot().handed).toEqual(sent(A));
    expect(other.hand(id, B)).toBe(false);
    s.close();
    other.close();
    const later = await tab();
    expect(later.snapshot().handed).toEqual(sent(A));
    later.close();
  });
  it('removed in one tab: the other does not pay it and does not bring it back', async () => {
    const { d, s, tab, id } = await open();
    const other = await tab();
    s.reset();
    expect(other.hand(id, B)).toBe(false);
    other.answered(id, B, sent(B));
    expect(other.snapshot().handed).toEqual(sent(B)); // said on the page, not stored
    expect(d.store.size).toBe(0);
    other.close();
  });
  it('after the visitor said nothing was sent: one more try, and the first answer still counts if it was sent', async () => {
    const { s, id } = await open();
    s.hand(id, A);
    s.answered(id, A, { state: 'back', txid: null, attempt: A });
    expect(s.hand(id, B)).toBe(true);
    s.answered(id, A, null);
    expect(s.snapshot().handed).toEqual({ state: 'asked', txid: null, attempt: B });
    s.answered(id, A, sent(A));
    s.answered(id, B, null);
    expect(s.snapshot().handed).toEqual(sent(A));
    s.close();
  });
  it('a tab that still shows the question does not undo what the wallet said', async () => {
    const { s, tab, id } = await open();
    s.hand(id, A);
    const other = await tab();
    s.answered(id, A, sent(A));
    other.answered(id, A, { state: 'back', txid: null, attempt: A });
    expect(other.snapshot().handed).toEqual(sent(A));
    s.reread();
    expect(s.snapshot().handed).toEqual(sent(A));
    expect(s.hand(id, B)).toBe(false);
    s.close();
    other.close();
  });
  it('an ordinary note of another tab does not overwrite it', async () => {
    const d = desk('own-unpaid');
    const s = d.open();
    await s.start({ recipient: someAddress(), zatoshi: 50_000n });
    await until(s, (y) => y.signed !== null);
    const other = d.open(); // checks the lock itself, and notes that down at the end
    expect(await other.resume()).toBe(true);
    const x = await until(s, (y) => fromSession(y, 60_000).request?.state === 'open');
    expect(s.hand(x.signed!.quote.orderId, A)).toBe(true);
    await until(other, (y) => y.accepted !== null);
    expect([...d.store.values()][0]).toContain('"handed"');
    s.close();
    other.close();
  });
  it('is not handed over when the storage refused already before, and a reload would find the order', async () => {
    const d = desk('own-unpaid');
    const set = d.store.set.bind(d.store);
    d.store.set = (k, v) => { if (v.includes('"accepted"')) throw new Error('full'); return set(k, v); };
    const s = d.open();
    await s.start({ recipient: someAddress(), zatoshi: 50_000n });
    const x = await until(s, (y) => fromSession(y, 60_000).request?.state === 'open');
    expect(d.store.size).toBe(1);
    expect(s.hand(x.signed!.quote.orderId, A)).toBe(false);
    expect(s.snapshot().handed).toBeNull();
    s.close();
  });
  it('a stored quote with another address to pay is not shown after a reload', async () => {
    const { d, s, id } = await open();
    s.close();
    const [k, v] = [...d.store.entries()][0]!;
    const j = JSON.parse(v);
    j.accepted.signed.quote.payTo = 'utest1someoneelse';
    d.store.set(k, JSON.stringify(j));
    const t = d.open();
    expect(await t.resume()).toBe(true);
    const y = await until(t, (z) => fromSession(z, 60_000).request?.state === 'open');
    expect(y.signed!.quote).toMatchObject({ orderId: id, payTo: expect.not.stringContaining('someoneelse') });
    t.close();
  });
  it('is not handed over when a storage that held the order refuses to note it', async () => {
    const { d, s, id } = await open();
    const set = d.store.set.bind(d.store);
    d.store.set = () => { throw new Error('full'); };
    expect(s.hand(id, A)).toBe(false);
    expect(s.snapshot().handed).toBeNull();
    d.store.set = set;
    s.close();
  });
  it('works for this tab where the browser stores nothing', async () => {
    const d = desk('own-unpaid');
    const s = d.open({ storage: { getItem: () => null, removeItem: () => {}, setItem: () => { throw new Error('full'); } } });
    await s.start({ recipient: someAddress(), zatoshi: 50_000n });
    const id = (await until(s, (y) => fromSession(y, 60_000).request?.state === 'open')).signed!.quote.orderId;
    expect(s.hand(id, A)).toBe(true);
    expect(s.hand(id, B)).toBe(false);
    s.answered(id, A, null);
    expect(s.hand(id, B)).toBe(true);
    s.close();
  });
});
