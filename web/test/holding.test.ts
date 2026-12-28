// lib/holding.ts, the session behind /balance, against a stand-in wallet, chain and Zama (test/support/wallet.ts).
import { readFileSync } from 'node:fs';
import { type Address, decodeFunctionData, type Hex } from 'viem';
import { describe, expect, it } from 'vitest';
import { tokenAbi } from '@cipherramp/protocol/abi';
import { DESK, TOKEN } from '../lib/config';
import { type Holding, HoldingSession, NOTHING, parseUsd, payeeError, usdError } from '../lib/holding';
import { METHODS } from '../lib/wallet';
import { coded, gate, memory, page, permitFor, someone, StandIn, until } from './support/wallet';

const PAY = 50_000n;
const has = (s: Holding) => (s.read.state === 'ok' ? s.read.value : null);
/** No number of the former account in any state from now on. */
const clean = (s: Holding) => expect(JSON.stringify(s, (_, v) => (typeof v === 'bigint' ? `n${v}` : v))).not.toMatch(/n310500|n260500/);

describe('connecting', () => {
  it('nothing is asked before the click, and the account and chain are read after it', async () => {
    const p = await page();
    expect(p.wallet.calls.map((c) => c.method)).toEqual(['eth_requestAccounts', 'eth_accounts', 'eth_chainId']);
    expect(p.now()).toMatchObject({ stage: 'connected', wallet: 'Stand-in', account: p.me, chainId: 97, read: { state: 'no' } });
    expect(p.world.permits).toBe(0);
  });
  it.each([[coded(4001), 'connect-declined'], [coded(-32002), 'connect-pending'], [new Error('locked'), 'connect-failed']])('%s', async (e, note) => {
    const w = new StandIn([someone()]);
    w.on1.eth_requestAccounts = () => Promise.reject(e);
    const p = await page();
    p.session.forget();
    await p.session.connect({ id: 'b', name: 'B', provider: w });
    expect(p.now()).toMatchObject({ stage: 'idle', account: null, note });
    expect(w.listeners.size).toBe(0);
    await p.session.connect(p.found); // the way is open again
    expect(p.now().stage).toBe('connected');
  });
  it('no account named; and a change right after the yes is not missed', async () => {
    const p = await page();
    p.session.forget();
    p.wallet.accounts = [];
    await p.session.connect(p.found);
    expect(p.now()).toMatchObject({ stage: 'idle', note: 'no-account' });
    const [a, b] = [someone(), someone()];
    p.wallet.accounts = [a];
    let first = true;
    p.wallet.on1.eth_accounts = () => {
      const was = p.wallet.accounts;
      if (first) p.wallet.select(b); // between the question and its answer
      first = false;
      return was;
    };
    await p.session.connect(p.found);
    expect(p.now().account).toBe(b);
  });
  it('a second click while connected or connecting asks nothing; nor does a switch on chain 97', async () => {
    const p = await page();
    const n = p.wallet.calls.length;
    await p.session.connect(p.found);
    await p.session.switch();
    expect(p.wallet.calls.length).toBe(n);
  });
  it('the page is left while the balance is being decrypted: nothing comes of it', async () => {
    const p = await page();
    const g = gate();
    p.world.hold.decrypt = g.wait;
    const reading = p.session.read();
    await until(() => p.world.decrypted.length === 1);
    p.session.close();
    g.open();
    await reading;
    p.seen.forEach(clean);
  });
  it('two wallets: only the chosen one is asked and heard', async () => {
    const p = await page();
    const other = new StandIn([someone()]);
    other.select(someone());
    expect([other.calls.length, p.now().account]).toEqual([0, p.me]);
  });
});

describe('another network', () => {
  it('nothing is read, signed or sent there; the switch asks for chain 97', async () => {
    const p = await page();
    p.wallet.move('0x1');
    await p.session.read();
    expect(p.now()).toMatchObject({ chainId: 1, read: { state: 'no' } });
    await p.session.switch();
    expect(p.wallet.asked('wallet_switchEthereumChain').map((c) => c.params)).toEqual([[{ chainId: '0x61' }]]);
    expect(p.wallet.asked('wallet_addEthereumChain')).toEqual([]);
    expect(p.now()).toMatchObject({ chainId: 97, switching: false, note: null });
  });
  it('a wallet that does not know chain 97 is asked to add it', async () => {
    const p = await page();
    p.wallet.knows = ['0x1'];
    p.wallet.move('0x1');
    await p.session.switch();
    expect(p.wallet.asked('wallet_addEthereumChain')).toHaveLength(1);
    expect(p.now()).toMatchObject({ chainId: 97, note: null });
  });
  it('a wallet that switches and tells nobody', async () => {
    const p = await page();
    p.wallet.move('0x1');
    p.wallet.speaks = false;
    await p.session.switch();
    expect(p.now()).toMatchObject({ chainId: 97, switching: false, note: null });
  });
  it('declined; and a wallet that says yes and stays where it is', async () => {
    const p = await page();
    p.wallet.move('0x1');
    p.wallet.on1.wallet_switchEthereumChain = () => Promise.reject(coded(4001));
    await p.session.switch();
    expect(p.now()).toMatchObject({ chainId: 1, switching: false, note: 'switch-declined' });
    p.wallet.on1.wallet_switchEthereumChain = () => null;
    await p.session.switch();
    expect(p.now()).toMatchObject({ chainId: 1, note: 'switch-failed' });
  });
  it.each(['signature', 'transaction'])('the wallet moves without a word right before the %s: the wallet does not get it', async (what) => {
    const p = await page();
    if (what === 'transaction') await p.session.read();
    p.wallet.speaks = false;
    if (what === 'signature') {
      p.wallet.move('0x38');
      await p.session.read();
    } else {
      const g = gate();
      p.world.hold.encrypt = g.wait;
      const sending = p.session.send(someone(), PAY);
      await until(() => p.world.inputs.size === 1);
      p.wallet.move('0x38');
      g.open();
      await sending;
      expect(p.now()).toMatchObject({ note: 'changed-stopped', handed: null });
    }
    expect(p.now()).toMatchObject({ chainId: 56, read: { state: 'no' }, send: { state: 'no' } });
    expect(p.wallet.asked(what === 'signature' ? 'eth_signTypedData_v4' : 'eth_sendTransaction')).toEqual([]);
  });
});

describe('reading', () => {
  it('one signature, then the number and the tBNB; read again without another', async () => {
    const p = await page();
    await p.session.read();
    expect(p.now().read).toMatchObject({ state: 'ok', value: 310_500n, wei: 200_000_000_000_000n });
    await p.session.read();
    expect(p.wallet.asked('eth_signTypedData_v4')).toHaveLength(1);
    const order = p.wallet.calls.map((c) => c.method);
    expect(order.slice(order.indexOf('eth_signTypedData_v4') - 2, order.indexOf('eth_signTypedData_v4'))).toEqual(['eth_chainId', 'eth_accounts']); // right before it
  });
  it('two clicks at once: one question', async () => {
    const p = await page();
    await Promise.all([p.session.read(), p.session.read()]);
    expect(p.wallet.asked('eth_signTypedData_v4')).toHaveLength(1);
  });
  it('a handle of zero: never held, no signature, no decryption', async () => {
    const p = await page();
    p.world.accounts.delete(p.me);
    await p.session.read();
    expect(p.now().read).toEqual({ state: 'never', wei: 0n });
    expect(p.wallet.asked('eth_signTypedData_v4')).toEqual([]);
  });
  it('a balance that is really 0 is 0', async () => {
    const p = await page({ value: 0n });
    await p.session.read();
    expect(has(p.now())).toBe(0n);
  });
  it.each(['declined', 'wallet', 'chain', 'zama', 'refused'] as const)('not read, because: %s. No number in any state', async (why) => {
    const p = await page();
    if (why === 'declined') p.wallet.on1.eth_signTypedData_v4 = () => Promise.reject(coded(4001));
    if (why === 'wallet') p.wallet.on1.eth_signTypedData_v4 = () => Promise.reject(coded(-32603, 'Ledger is locked'));
    if (why === 'chain') p.world.chainUp = false;
    if (why === 'zama') p.world.zama = 'silent';
    if (why === 'refused') p.world.zama = 'refuses';
    await p.session.read();
    expect(p.now().read).toEqual({ state: 'failed', why, ...(why === 'wallet' ? { text: 'Ledger is locked' } : {}) });
    expect(p.seen.some((s) => s.read.state === 'ok' || s.read.state === 'never')).toBe(false);
    await p.session.send(someone(), PAY);
    expect(p.world.inputs.size).toBe(0); // and nothing can be sent
  });
  it('Zama silent: the next try costs no signature, the one after a second silence does', async () => {
    const p = await page();
    p.world.zama = 'silent';
    await p.session.read();
    await p.session.read();
    expect(p.wallet.asked('eth_signTypedData_v4')).toHaveLength(1);
    p.world.zama = 'up';
    await p.session.read();
    expect(p.wallet.asked('eth_signTypedData_v4')).toHaveLength(2);
    expect(has(p.now())).toBe(310_500n);
  });
  it('declined first, then the wallet fails: each is said as what it is', async () => {
    const p = await page();
    p.wallet.on1.eth_signTypedData_v4 = () => Promise.reject(coded(4001));
    await p.session.read();
    p.wallet.on1.eth_signTypedData_v4 = () => Promise.reject(coded(-32603, 'Internal error'));
    await p.session.read();
    expect(p.now().read).toEqual({ state: 'failed', why: 'wallet', text: 'Internal error' });
  });
  it('the right to read has ended: a click asks for a new one', async () => {
    const p = await page();
    await p.session.read();
    p.world.lapsed = true;
    await p.session.read();
    expect(has(p.now())).toBe(310_500n);
    expect(p.wallet.asked('eth_signTypedData_v4')).toHaveLength(2);
  });
  it('the code for reading never loads: given up after a while', async () => {
    const p = await page({ speed: 12_000 });
    p.world.hold.open = new Promise(() => {});
    await p.session.read();
    expect(p.now().read).toEqual({ state: 'failed', why: 'zama' });
  });
  it('the right to read cannot be prepared: given up after a while, and a late question does not reach the wallet', async () => {
    const p = await page({ speed: 6_000 });
    const g = gate();
    p.world.hold.permit = g.wait;
    await p.session.read();
    expect(p.now().read).toEqual({ state: 'failed', why: 'zama' });
    g.open();
    await new Promise((r) => setTimeout(r, 5));
    expect(p.wallet.asked('eth_signTypedData_v4')).toEqual([]);
  });
  it('a signature wanted already while the code loads does not reach the wallet: the page has not said so yet', async () => {
    const p = await page();
    const deps = p.world.deps(p.storage);
    const { open } = deps;
    deps.open = async (account, wallet) => {
      await wallet({ method: 'eth_signTypedData_v4', params: permitFor(account) });
      return open(account, wallet);
    };
    const session = new HoldingSession(deps);
    await session.connect(p.found);
    await session.read();
    expect(session.snapshot().read).toEqual({ state: 'failed', why: 'zama' });
    expect(p.wallet.asked('eth_signTypedData_v4')).toEqual([]);
  });
  it('the visitor may take their time over the signature', async () => {
    const p = await page({ speed: 6_000 }); // the limit for Zama is 10 ms here
    p.wallet.on1.eth_signTypedData_v4 = () => new Promise((y) => setTimeout(() => y('0xsigned'), 60));
    await p.session.read();
    expect(has(p.now())).toBe(310_500n);
  });
  it('also when Zama’s code asks only while it decrypts, and the wallet’s failure is then the wallet’s', async () => {
    const p = await page({ speed: 6_000 });
    await p.session.read();
    p.world.lapsesLate = true;
    p.wallet.on1.eth_signTypedData_v4 = () => new Promise((y) => setTimeout(() => y('0xsigned'), 60));
    p.seen.length = 0;
    await p.session.read();
    expect(has(p.now())).toBe(310_500n);
    expect(p.seen.map((s) => (s.read.state === 'busy' ? s.read.step : s.read.state))).toEqual(expect.arrayContaining(['sign', 'decrypt', 'ok']));
    p.world.lapsesLate = true;
    p.wallet.on1.eth_signTypedData_v4 = () => Promise.reject(coded(-32603, 'Ledger is locked'));
    await p.session.read();
    expect(p.now()).toMatchObject({ mayRead: false, read: { state: 'failed', why: 'wallet', text: 'Ledger is locked' } });
  });
  it('Zama silent after the signature: given up all the same', async () => {
    const p = await page({ speed: 6_000 });
    await p.session.read();
    p.world.lapsesLate = true;
    p.world.hold.afterSign = new Promise(() => {});
    await p.session.read();
    expect(p.now().read).toEqual({ state: 'failed', why: 'zama' });
  });
  it('the page knows whether the next reading asks for a signature', async () => {
    const p = await page();
    expect(p.now().mayRead).toBe(false);
    await p.session.read();
    expect(p.now().mayRead).toBe(true);
    p.world.zama = 'silent';
    await p.session.read();
    expect(p.now().mayRead).toBe(true);
    await p.session.read();
    expect(p.now().mayRead).toBe(false); // begins anew
    p.world.zama = 'up';
    await p.session.read();
    p.wallet.select(someone());
    expect(p.now().mayRead).toBe(false);
  });
  it('Zama never answers: given up after a while', async () => {
    const p = await page({ speed: 6_000 });
    p.world.hold.decrypt = new Promise(() => {});
    await p.session.read();
    expect(p.now().read).toEqual({ state: 'failed', why: 'zama' });
  });
});

describe('the wallet changes', () => {
  const changes: [string, (w: StandIn, other: ReturnType<typeof someone>) => void, Partial<Holding>][] = [
    ['another account', (w, o) => w.select(o), { stage: 'connected', chainId: 97 }], ['another network', (w) => w.move('0x38'), { stage: 'connected', chainId: 56 }],
    ['no account', (w) => w.select(), { stage: 'idle', account: null }], ['disconnected', (w) => w.emit('disconnect', coded(1013)), { stage: 'idle', account: null }],
  ];
  it.each(changes)('%s: the shown balance is gone at once', async (_, change, then) => {
    const p = await page();
    await p.session.read();
    p.seen.length = 0;
    change(p.wallet, someone());
    clean(p.now()); // in the same moment, nothing awaited
    p.seen.forEach(clean);
    expect(p.now()).toMatchObject({ ...then, read: { state: 'no' }, send: { state: 'no' } });
  });
  it.each(changes)('%s, while the balance is being decrypted: the late answer is dropped', async (_, change) => {
    const p = await page();
    const g = gate();
    p.world.hold.decrypt = g.wait;
    const reading = p.session.read();
    await until(() => p.now().read.state === 'busy' && (p.now().read as { step: string }).step === 'decrypt');
    change(p.wallet, someone());
    g.open();
    await reading;
    p.seen.forEach(clean);
    expect(p.now().read).toEqual({ state: 'no' });
  });
  it('another account while the signature is still being prepared: the wallet is not asked for the former one', async () => {
    const p = await page();
    const g = gate();
    p.world.hold.permit = g.wait;
    const reading = p.session.read();
    await until(() => p.now().read.state === 'busy');
    p.wallet.select(someone());
    g.open();
    await reading;
    expect(p.wallet.asked('eth_signTypedData_v4')).toEqual([]);
  });
  it.each(changes)('%s, while the amount is being encrypted: nothing is sent', async (_, change) => {
    const p = await page();
    await p.session.read();
    const g = gate();
    p.world.hold.encrypt = g.wait;
    const sending = p.session.send(someone(), PAY);
    await until(() => p.world.inputs.size === 1);
    p.seen.length = 0;
    change(p.wallet, someone());
    g.open();
    await sending;
    p.seen.forEach(clean);
    expect(p.wallet.asked('eth_sendTransaction')).toEqual([]);
    expect(p.now().handed).toBeNull();
    expect(['changed-stopped', 'gone-stopped']).toContain(p.now().note);
  });
  it.each(['signature', 'transaction'])('another account without a word right before the %s: the wallet does not get it', async (what) => {
    const p = await page();
    const other = someone();
    if (what === 'transaction') await p.session.read();
    p.wallet.speaks = false;
    const g = gate();
    p.world.hold.permit = p.world.hold.encrypt = g.wait;
    const working = what === 'signature' ? p.session.read() : p.session.send(someone(), PAY);
    await until(() => (what === 'signature' ? p.now().read.state === 'busy' : p.world.inputs.size === 1));
    p.wallet.select(other);
    g.open();
    await working;
    expect(p.wallet.asked(what === 'signature' ? 'eth_signTypedData_v4' : 'eth_sendTransaction')).toEqual([]);
    expect(p.now()).toMatchObject({ account: other, read: { state: 'no' }, send: { state: 'no' }, handed: null });
  });
  it('the new account reads its own balance, also while the answer for the former one is on its way', async () => {
    const p = await page();
    const other = p.world.give(someone(), 7n);
    const g = gate();
    p.world.hold.decrypt = g.wait;
    const old = p.session.read();
    await until(() => p.world.permits === 1);
    p.wallet.select(other);
    p.world.hold.decrypt = undefined;
    await p.session.read();
    expect([p.now().account, has(p.now())]).toEqual([other, 7n]);
    g.open();
    await old;
    expect(has(p.now())).toBe(7n);
    expect(p.wallet.asked('eth_signTypedData_v4').map((c) => (c.params as string[])[0])).toEqual([p.me, other]);
  });
  it('another account while the code for the former one still loads: its reader is not kept', async () => {
    const p = await page();
    const other = p.world.give(someone(), 77_000n);
    const g = gate();
    p.world.hold.open = g.wait;
    const old = p.session.read();
    await until(() => p.now().read.state === 'busy');
    await new Promise((r) => setTimeout(r, 5));
    p.wallet.select(other);
    g.open();
    await old;
    await p.session.read(); // the first click is enough
    expect(has(p.now())).toBe(77_000n);
    expect(p.world.decrypted.map(([who]) => who)).toEqual([other]);
  });
  it('nor does it replace the reader that the new account has by then', async () => {
    const p = await page();
    const other = p.world.give(someone(), 77_000n);
    const g = gate();
    p.world.hold.open = g.wait;
    const old = p.session.read();
    await new Promise((r) => setTimeout(r, 5));
    p.wallet.select(other);
    p.world.hold.open = undefined;
    await p.session.read();
    g.open();
    await old;
    await p.session.send(someone(), 7_000n);
    expect(p.now().send).toMatchObject({ state: 'read', moved: 7_000n, left: 70_000n });
    expect(new Set(p.world.decrypted.map(([who]) => who))).toEqual(new Set([other]));
    expect(p.wallet.asked('eth_signTypedData_v4').map((c) => (c.params as string[])[0])).toEqual([other]);
  });
  it('late failures of two former accounts do not count against the present one', async () => {
    const p = await page();
    const [second, third] = [p.world.give(someone(), 1n), p.world.give(someone(), 77_000n)];
    const g = gate();
    p.world.hold.permit = g.wait;
    const old = [p.session.read()];
    await until(() => p.world.opened.length === 1);
    p.wallet.select(second);
    old.push(p.session.read());
    await until(() => p.world.opened.length === 2);
    await new Promise((r) => setTimeout(r, 5));
    p.wallet.select(third);
    p.world.hold.permit = undefined;
    await p.session.read();
    g.open();
    await Promise.all(old);
    await p.session.send(someone(), 7_000n);
    expect(p.now().send).toMatchObject({ state: 'read', moved: 7_000n });
  });
  it('another account while BNB Chain is asked: no reader is opened for the former one', async () => {
    const p = await page();
    const g = gate();
    p.world.hold.holding = g.wait;
    const old = p.session.read();
    p.wallet.select(someone());
    g.open();
    await old;
    expect(p.world.opened).toEqual([]);
    expect(p.now().read).toEqual({ state: 'no' });
  });
  it('the transfer of a former account is not followed under the new one', async () => {
    const p = await page({ speed: 20_000 });
    await p.session.read();
    p.world.mines = false;
    await p.session.send(someone(), PAY);
    p.world.mines = true;
    p.wallet.select(someone());
    const n = p.world.receipts;
    await p.session.look();
    expect([p.world.receipts - n, p.now().send]).toEqual([0, { state: 'no' }]);
  });
  it('a signature that the former account still wanted neither reaches the wallet nor shows with the new one', async () => {
    const p = await page();
    const other = p.world.give(someone(), 77_000n);
    const [first, second] = [gate(), gate()];
    p.world.hold.permit = first.wait;
    const old = p.session.read();
    await new Promise((r) => setTimeout(r, 5));
    p.wallet.select(other);
    p.world.hold = { decrypt: second.wait };
    const now = p.session.read();
    await until(() => p.world.decrypted.length === 1);
    first.open();
    await old;
    expect(p.now().read).toEqual({ state: 'busy', step: 'decrypt' });
    second.open();
    await now;
    expect(has(p.now())).toBe(77_000n);
    expect(p.wallet.asked('eth_signTypedData_v4')).toHaveLength(1);
  });
  it('the signature question of the former account is answered after the change: nothing of its is decrypted', async () => {
    const p = await page();
    const other = p.world.give(someone(), 77_000n);
    const g = gate<string>();
    p.wallet.on1.eth_signTypedData_v4 = () => g.wait;
    const old = p.session.read();
    await until(() => p.wallet.asked('eth_signTypedData_v4').length === 1);
    p.wallet.select(other);
    delete p.wallet.on1.eth_signTypedData_v4;
    await p.session.read();
    g.open('0xsigned');
    await old;
    expect(has(p.now())).toBe(77_000n);
    expect(p.world.decrypted).toEqual([[other, [p.world.accounts.get(other)!.handle]]]);
  });
  it('another account while the transfer is on its way: its amounts are gone, its link and the warning stay', async () => {
    const p = await page();
    await p.session.read();
    const g = gate();
    p.world.hold.receipt = g.wait;
    const sending = p.session.send(someone(), PAY);
    await until(() => p.now().send.state === 'mining');
    const other = p.world.give(someone(), 9n);
    p.seen.length = 0;
    p.wallet.select(other);
    g.open();
    await sending;
    p.seen.forEach(clean);
    expect(p.now()).toMatchObject({ account: other, send: { state: 'no' }, handed: { open: false, tx: [...p.world.sent.keys()][0] } });
    await p.session.read();
    await p.session.send(someone(), 1n);
    expect(p.wallet.asked('eth_sendTransaction')).toHaveLength(1); // not before the visitor has looked
  });
  it.each([['balance', 'holding'], ['decryption', 'decrypt']] as const)('another account while the %s after a transfer is awaited: neither "sent" nor a number of the former one shows', async (_, at) => {
    const p = await page();
    await p.session.read();
    const g = gate();
    const take = p.world.take.bind(p.world);
    p.world.take = (t) => ((p.world.hold[at] = g.wait), take(t));
    const n = p.world.decrypted.length;
    const sending = p.session.send(someone(), PAY);
    await until(() => p.now().send.state === 'reading' && (at === 'holding' || p.world.decrypted.length > n));
    await new Promise((r) => setTimeout(r, 5));
    p.seen.length = 0;
    p.wallet.select(someone());
    g.open();
    await sending;
    p.seen.forEach(clean);
    expect(p.now()).toMatchObject({ read: { state: 'no' }, send: { state: 'no' }, handed: { open: false } });
  });
  it('another account while the last question before sending fails: only the change is told', async () => {
    const p = await page();
    await p.session.read();
    const g = gate();
    const sending = p.session.send(someone(), PAY);
    p.wallet.on1.eth_chainId = async () => {
      await g.wait;
      throw new Error('boom');
    };
    const n = p.wallet.asked('eth_chainId').length;
    await until(() => p.wallet.asked('eth_chainId').length > n);
    p.wallet.select(someone());
    g.open();
    await sending;
    expect(p.now()).toMatchObject({ send: { state: 'no' }, note: 'changed-stopped' });
  });
  it('another account while the wallet asks, and then an unclear error: nothing about it with the new one but the warning', async () => {
    const p = await page();
    await p.session.read();
    const g = gate<string>();
    p.wallet.on1.eth_sendTransaction = () => g.wait;
    const sending = p.session.send(someone(), PAY);
    await until(() => p.now().handed !== null);
    p.wallet.select(someone());
    g.fail(coded(-32603, 'Internal error'));
    await sending;
    expect(p.now()).toMatchObject({ send: { state: 'no' }, handed: { tx: null, open: false } });
  });
  it('another account while the wallet asks: the hash comes later, without amounts', async () => {
    const p = await page();
    await p.session.read();
    const g = gate<string>();
    p.wallet.on1.eth_sendTransaction = () => g.wait;
    const sending = p.session.send(someone(), PAY);
    await until(() => p.now().handed !== null);
    p.wallet.select(someone());
    expect(p.now().handed).toEqual({ tx: null, open: true });
    p.session.looked(); // the question is still open in the wallet
    expect(p.now().handed).toEqual({ tx: null, open: true });
    g.open(`0x${'c'.repeat(64)}`);
    await sending;
    expect(p.now()).toMatchObject({ send: { state: 'no' }, handed: { tx: `0x${'c'.repeat(64)}`, open: false } });
  });
  it('the same account or chain named again changes nothing', async () => {
    const p = await page();
    await p.session.read();
    p.wallet.select(p.me.toLowerCase() as typeof p.me, someone());
    p.wallet.move('0x61');
    expect(has(p.now())).toBe(310_500n);
  });
  it('after "Disconnect here" and after leaving the page the wallet is no longer listened to', async () => {
    const p = await page();
    await p.session.read();
    p.session.forget();
    expect(p.now()).toEqual(NOTHING);
    expect([...p.wallet.listeners.values()].every((s) => s.size === 0)).toBe(true);
  });
});

describe('sending', () => {
  it('goes to the token, on chain 97, with an encrypted amount; the amount is said only after it was read', async () => {
    const p = await page();
    await p.session.read();
    p.seen.length = 0;
    const to = someone();
    await p.session.send(to, PAY);
    const [tx] = p.wallet.asked('eth_sendTransaction')[0]!.params as [{ data: Hex }];
    expect(tx).toMatchObject({ from: p.me, to: TOKEN, value: '0x0', chainId: '0x61', gas: '0xb8b78', gasPrice: '0x7270e00' });
    expect(decodeFunctionData({ abi: tokenAbi, data: tx.data })).toMatchObject({ functionName: 'confidentialTransfer', args: [to, expect.any(String), '0x01'] });
    expect(p.now()).toMatchObject({ handed: null, read: { state: 'ok', value: 260_500n }, send: { state: 'read', to, amount: PAY, moved: PAY, left: 260_500n, also: false } });
    expect(p.seen.map((s) => (s.send.state === 'busy' ? s.send.step : s.send.state)).filter((x, i, a) => x !== a[i - 1])).toEqual(['no', 'check', 'encrypt', 'cost', 'wallet', 'mining', 'reading', 'read']);
    expect(p.wallet.asked('eth_signTypedData_v4')).toHaveLength(1);
    const order = p.wallet.calls.map((c) => c.method);
    expect(order.slice(-3)).toEqual(['eth_chainId', 'eth_accounts', 'eth_sendTransaction']); // right before it
  });
  it('the wallet is only ever asked what is on the list, over a whole visit', async () => {
    const p = await page();
    p.wallet.knows = ['0x1'];
    p.wallet.move('0x1');
    await p.session.switch();
    await p.session.read();
    await p.session.send(someone(), PAY);
    await p.session.read();
    const used = new Set(p.wallet.calls.map((c) => c.method));
    expect([...used].sort()).toEqual([...METHODS].sort());
    expect(p.wallet.asked('eth_sendTransaction')).toHaveLength(1);
  });
  it('two clicks at once: one transaction', async () => {
    const p = await page();
    await p.session.read();
    const to = someone();
    await Promise.all([p.session.send(to, PAY), p.session.send(to, PAY), p.session.send(to, PAY)]);
    expect(p.wallet.asked('eth_sendTransaction')).toHaveLength(1);
    expect(has(p.now())).toBe(260_500n);
  });
  it.each([['more than the balance', 310_501n], ['zero', 0n], ['less than zero', -1n]])('%s is not even encrypted', async (_, amount) => {
    const p = await page();
    await p.session.read();
    await p.session.send(someone(), amount);
    expect(p.world.inputs.size).toBe(0);
  });
  it('nor is a transfer to a forbidden address, or one before the balance was read', async () => {
    const p = await page();
    await p.session.send(someone(), PAY);
    await p.session.read();
    for (const to of [p.me, TOKEN, DESK, `0x${'0'.repeat(40)}` as const]) await p.session.send(to, PAY);
    expect(p.world.inputs.size).toBe(0);
  });
  it('the balance has changed since it was read: it is read again, and too small stops it', async () => {
    const p = await page();
    await p.session.read();
    p.world.give(p.me, 10n);
    await p.session.send(someone(), PAY);
    expect(p.now()).toMatchObject({ read: { state: 'ok', value: 10n }, send: { state: 'stopped', why: 'less' }, handed: null });
    p.world.give(p.me, 20n);
    p.world.zama = 'silent';
    await p.session.send(someone(), 5n);
    expect(p.now().send).toEqual({ state: 'stopped', why: 'zama' });
    expect(p.world.inputs.size).toBe(0);
  });
  it('too little gas is said before the wallet opens', async () => {
    const p = await page();
    p.world.accounts.get(p.me)!.wei = 50_000_000_000_000n;
    await p.session.read();
    await p.session.send(someone(), PAY);
    expect(p.now().send).toEqual({ state: 'stopped', why: 'gas', text: 'It may need up to 0.00007566 tBNB, and this address has 0.00005' });
    expect(p.wallet.asked('eth_sendTransaction')).toEqual([]);
  });
  it('the token would refuse; the encryption fails; BNB Chain is silent: nothing reaches the wallet', async () => {
    for (const [why, break_] of [
      ['token', (w) => (w.token = 'refuses')], ['encrypt', (w) => (w.hold.encrypt = Promise.reject(new Error('no key')))], ['chain', (w) => (w.chainUp = false)],
    ] as [string, (w: Awaited<ReturnType<typeof page>>['world']) => void][]) {
      const p = await page();
      await p.session.read();
      break_(p.world);
      await p.session.send(someone(), PAY);
      expect(p.now().send).toEqual({ state: 'stopped', why });
      expect(p.wallet.asked('eth_sendTransaction')).toEqual([]);
      expect(p.now().handed).toBeNull();
    }
  });
  it('declined, or refused before it could be sent: nothing was sent, and the form is there again', async () => {
    const p = await page();
    await p.session.read();
    for (const [e, why] of [[coded(4001), 'declined'], [coded(-32002, 'busy'), 'pending'], [coded(4100, 'not authorized'), 'wallet']] as const) {
      p.wallet.on1.eth_sendTransaction = () => Promise.reject(e);
      await p.session.send(someone(), PAY);
      expect(p.now()).toMatchObject({ handed: null, send: { state: 'stopped', why }, read: { state: 'ok', value: 310_500n } });
      expect((p.storage as ReturnType<typeof memory>).map.size).toBe(0);
    }
    delete p.wallet.on1.eth_sendTransaction;
    await p.session.send(someone(), PAY);
    expect(p.now().send.state).toBe('read');
  });
  it('the transaction fails on chain: nothing moved, and the balance is asked for anew', async () => {
    const p = await page();
    await p.session.read();
    p.world.token = 'reverts';
    await p.session.send(someone(), PAY);
    expect(p.now()).toMatchObject({ handed: null, read: { state: 'no' }, send: { state: 'reverted' } });
  });
  it('it succeeds and moves an encrypted 0: that is what is said, never "sent"', async () => {
    const p = await page();
    await p.session.read();
    const take = p.world.take.bind(p.world);
    p.world.take = (t) => {
      p.world.accounts.get(p.me)!.value = 0n; // spent elsewhere in the meantime
      return take(t);
    };
    await p.session.send(someone(), PAY);
    expect(p.now().send).toMatchObject({ state: 'read', amount: PAY, moved: 0n, left: 0n });
    expect(p.seen.some((s) => s.send.state === 'read' && s.send.moved === PAY)).toBe(false);
  });
  it('it succeeds and the balance on chain does not change: not confirmed', async () => {
    const p = await page({ speed: 9_000 });
    await p.session.read();
    p.world.token = 'does nothing';
    await p.session.send(someone(), PAY);
    expect(p.now()).toMatchObject({ send: { state: 'unread' }, read: { state: 'no' }, handed: { open: false } });
    expect(p.seen.some((s) => s.send.state === 'read')).toBe(false);
  });
  it('it succeeds and Zama does not answer: not confirmed, no second transfer, and read later without sending again', async () => {
    const p = await page({ speed: 9_000 });
    await p.session.read();
    const encrypt = gate();
    p.world.hold.encrypt = encrypt.wait;
    const sending = p.session.send(someone(), PAY);
    await until(() => p.world.inputs.size === 1);
    p.world.zama = 'silent';
    encrypt.open();
    await sending;
    expect(p.now()).toMatchObject({ send: { state: 'unread', amount: PAY }, read: { state: 'no' }, handed: { open: false } });
    await p.session.send(someone(), PAY);
    p.world.zama = 'up';
    await p.session.read(); // the button of the balance leads to the same place
    expect(p.now()).toMatchObject({ handed: null, send: { state: 'read', moved: PAY, left: 260_500n } });
    expect([p.wallet.asked('eth_sendTransaction').length, p.wallet.asked('eth_signTypedData_v4').length]).toEqual([1, 1]);
  });
  it('the right to read has ended when a transfer needs it: the wallet gets no signature question that nobody clicked for', async () => {
    const p = await page();
    await p.session.read();
    p.world.lapsed = true;
    p.world.give(p.me, 300_000n); // so that it has to be read again before sending
    await p.session.send(someone(), PAY);
    expect(p.wallet.asked('eth_signTypedData_v4')).toHaveLength(1);
    expect(p.now()).toMatchObject({ mayRead: false, read: { state: 'no' }, send: { state: 'stopped', why: 'lapsed' }, handed: null });
    await p.session.read();
    expect(has(p.now())).toBe(300_000n);
  });
  it('nor after a transfer: it is not confirmed, and the click on "Read it again" asks', async () => {
    const p = await page();
    await p.session.read();
    const take = p.world.take.bind(p.world);
    p.world.take = (t) => ((p.world.lapsed = true), take(t));
    await p.session.send(someone(), PAY);
    expect(p.now()).toMatchObject({ send: { state: 'unread' }, read: { state: 'no' } });
    expect(p.wallet.asked('eth_signTypedData_v4')).toHaveLength(1);
    p.wallet.on1.eth_signTypedData_v4 = () => Promise.reject(coded(4001));
    await p.session.look();
    expect(p.now().send.state).toBe('unread');
    delete p.wallet.on1.eth_signTypedData_v4;
    p.seen.length = 0;
    await p.session.look();
    expect(p.seen.some((s) => s.send.state === 'reading' && s.send.sign)).toBe(true);
    expect(p.now()).toMatchObject({ send: { state: 'read', moved: PAY, left: 260_500n }, handed: null });
    expect([p.wallet.asked('eth_sendTransaction').length, p.wallet.asked('eth_signTypedData_v4').length]).toEqual([1, 3]);
  });
  it('the right to read cannot be prepared after a click on "Read it again": given up, and the buttons are back', async () => {
    const p = await page({ speed: 9_000 });
    await p.session.read();
    const take = p.world.take.bind(p.world);
    p.world.take = (t) => ((p.world.zama = 'silent'), take(t));
    await p.session.send(someone(), PAY);
    p.world.hold.permit = new Promise(() => {});
    await p.session.look();
    expect(p.now().send.state).toBe('unread');
    p.session.looked();
    expect(p.now().handed).toBeNull();
  });
  it('other transfers in the same transaction are not taken for this one', async () => {
    const p = await page();
    await p.session.read();
    p.world.beside = [{ from: someone(), to: p.me, amount: p.world.accounts.get(p.world.give(someone(), 1n))!.handle }, { from: p.me, to: someone(), amount: p.world.accounts.get(p.world.give(someone(), 2n))!.handle }];
    const to = someone();
    p.world.beside.push({ from: someone(), to, amount: p.world.beside[0]!.amount }); // to the same payee, from somebody else
    await p.session.send(to, PAY);
    expect(p.now().send).toMatchObject({ state: 'read', moved: PAY });
  });
  it('two transfers that both could be this one: not confirmed', async () => {
    const p = await page();
    await p.session.read();
    const to = someone();
    p.world.beside = [{ from: p.me, to, amount: p.world.accounts.get(p.world.give(someone(), 2n))!.handle }];
    await p.session.send(to, PAY);
    expect(p.now()).toMatchObject({ send: { state: 'unread' }, handed: { open: false } });
  });
  it('whatever goes wrong after the wallet has sent it, the page never says that nothing was sent', async () => {
    const p = await page({ speed: 9_000 });
    await p.session.read();
    const deps = p.world.deps(p.storage, 9_000);
    const receipt = deps.chain.receipt;
    deps.chain.receipt = async (tx) => ({ ...(await receipt(tx))!, transfers: undefined as never }); // one that this page cannot take apart
    const session = new HoldingSession(deps);
    await session.connect(p.found);
    await session.read();
    await session.send(someone(), PAY);
    expect(p.wallet.asked('eth_sendTransaction')).toHaveLength(1);
    expect(session.snapshot()).toMatchObject({ send: { state: 'unread' }, handed: { open: false } });
    session.looked();
    await session.read();
    deps.chain.receipt = () => { throw new Error('a mistake of this page'); };
    await session.send(someone(), 1n);
    expect(p.wallet.asked('eth_sendTransaction')).toHaveLength(2);
    expect(session.snapshot()).toMatchObject({ send: { state: 'unknown', text: null }, handed: { open: false } });
  });
  it('something else changes the balance too', async () => {
    const p = await page();
    await p.session.read();
    const take = p.world.take.bind(p.world);
    p.world.take = (t) => {
      const tx = take(t);
      p.world.give(p.me, 400_000n);
      return tx;
    };
    await p.session.send(someone(), PAY);
    expect(p.now().send).toMatchObject({ state: 'read', moved: PAY, left: 400_000n, also: true });
  });
});

describe('no clear answer after the wallet got it', () => {
  it.each([['an error that does not say', () => Promise.reject(coded(-32603, 'Internal error'))], ['no transaction named', () => null], ['something that is no hash', () => '0x12']])('%s: it may have been sent, and no second one goes out', async (_, answer) => {
    const p = await page();
    await p.session.read();
    p.wallet.on1.eth_sendTransaction = answer;
    await p.session.send(someone(), PAY);
    expect(p.now()).toMatchObject({ send: { state: 'unknown' }, handed: { tx: null, open: false } });
    await p.session.send(someone(), PAY);
    await p.session.read();
    expect(p.now()).toMatchObject({ read: { state: 'ok' }, send: { state: 'unknown' } }); // reading does not wipe the warning
    await p.session.send(someone(), PAY);
    expect(p.wallet.asked('eth_sendTransaction')).toHaveLength(1);
    p.session.looked();
    expect(p.now()).toMatchObject({ handed: null, send: { state: 'no' }, read: { state: 'no' } }); // read again first
    await p.session.send(someone(), PAY);
    expect(p.wallet.asked('eth_sendTransaction')).toHaveLength(1);
  });
  it('two clicks on "Look for it again": one look', async () => {
    const p = await page({ speed: 20_000 });
    await p.session.read();
    p.world.mines = false;
    await p.session.send(someone(), PAY);
    p.world.mines = true;
    const n = p.world.receipts;
    await Promise.all([p.session.look(), p.session.look()]);
    expect(p.world.receipts - n).toBe(1);
    expect(p.now().send.state).toBe('read');
  });
  it('the balance after a transfer is asked for as of a block that has it', async () => {
    const p = await page();
    await p.session.read();
    p.world.since.length = 0;
    await p.session.send(someone(), PAY);
    expect(p.world.since).toEqual([undefined, 7n]);
  });
  it('never final: it can be looked for again, and is not sent again', async () => {
    const p = await page({ speed: 20_000 });
    await p.session.read();
    p.world.mines = false;
    await p.session.send(someone(), PAY);
    expect(p.now()).toMatchObject({ send: { state: 'mining', slow: true }, handed: { open: false } });
    await p.session.read(); // not a way around it
    expect(p.now()).toMatchObject({ read: { state: 'no' }, send: { state: 'mining', slow: true } });
    p.world.mines = true;
    await p.session.look();
    expect(p.now()).toMatchObject({ send: { state: 'read', moved: PAY }, handed: null });
    expect(p.wallet.asked('eth_sendTransaction')).toHaveLength(1);
  });
  it('a reload while the wallet asks: the new page sends nothing by itself and offers nothing before the visitor has looked', async () => {
    const p = await page();
    await p.session.read();
    p.wallet.on1.eth_sendTransaction = () => new Promise(() => {});
    void p.session.send(someone(), PAY);
    await until(() => p.now().handed !== null);
    const again = new HoldingSession(p.world.deps(p.storage));
    expect(again.snapshot()).toEqual({ ...NOTHING, handed: { tx: null, open: false } });
    await again.connect(p.found);
    await again.read();
    await again.send(someone(), PAY);
    expect(p.wallet.asked('eth_sendTransaction')).toHaveLength(1);
    const g = gate();
    p.world.hold.decrypt = g.wait;
    const reading = again.read();
    again.looked(); // not while something is under way
    expect(again.snapshot().handed).not.toBeNull();
    g.open();
    await reading;
    again.looked();
    expect(new HoldingSession(p.world.deps(p.storage)).snapshot()).toEqual(NOTHING);
  });
  it('an unclear error of the wallet, then a reload: the mark is still there', async () => {
    const p = await page();
    await p.session.read();
    p.wallet.on1.eth_sendTransaction = () => Promise.reject(coded(-32603, 'Internal error'));
    await p.session.send(someone(), PAY);
    expect(new HoldingSession(p.world.deps(p.storage)).snapshot().handed).toEqual({ tx: null, open: false });
  });
  it('what is kept is one mark, without address, amount or transaction', async () => {
    const p = await page();
    await p.session.read();
    const map = (p.storage as ReturnType<typeof memory>).map;
    expect(map.size).toBe(0);
    p.wallet.on1.eth_sendTransaction = () => null;
    await p.session.send(someone(), PAY);
    expect([...map]).toEqual([['test/handed/1', '1']]);
  });
  it('a browser that keeps nothing: the wallet does not get the transfer', async () => {
    const p = await page({ storage: { ...memory(), setItem: () => { throw new Error('blocked'); } } });
    await p.session.read();
    await p.session.send(someone(), PAY);
    expect(p.now()).toMatchObject({ send: { state: 'stopped', why: 'note' }, handed: null });
    expect(p.wallet.asked('eth_sendTransaction')).toEqual([]);
  });
});

describe('the form', () => {
  const me = someone();
  it('amounts: whole millionths, nothing else', () => {
    expect(['0.05', '1', '0.000001', ' 0.3105 ', '0310.5'].map(parseUsd)).toEqual([50_000n, 1_000_000n, 1n, 310_500n, 310_500_000n]);
    for (const t of ['', '-1', '+1', '1e3', '0,05', '1.', '.5', '0x1', '1 000', '0.0000001', 'NaN', 'Infinity', '1.2.3', '9'.repeat(14)]) expect(parseUsd(t), t).toBeNull();
    expect(parseUsd('9007199.254741')).toBe(9_007_199_254_741n);
    const has = 310_500n;
    expect(['', '0', '0.000000', '-1', '1e3', '0,05', '0.0000001', '0.310501', '0.3105', '0.000001'].map((t) => usdError(t, has))).toEqual([
      'Enter an amount.', 'The amount must be more than 0.', 'The amount must be more than 0.', 'Write the amount as a number with a point, like 0.05.', 'Write the amount as a number with a point, like 0.05.',
      'Write the amount as a number with a point, like 0.05.', 'This token has 6 decimals, not more.', 'That is more than the balance of 0.3105.', null, null,
    ]);
  });
  it('addresses', () => {
    const good: Address = '0x5307FCdD4696fC4c33e0677560A1Ad90e3d5a21D';
    expect([good, good.toLowerCase(), ` ${good} `].map((a) => payeeError(a, me))).toEqual([null, null, null]);
    for (const a of ['', '0x12', good.slice(2), good.replace('0x', '0X'), `${good}0`, 'vitalik.eth', `0x${'0'.repeat(40)}`, TOKEN, TOKEN.toLowerCase(), DESK, me, me.toLowerCase()]) expect(payeeError(a, me), a).not.toBeNull();
    expect(payeeError('0x5307FCdD4696fC4c33e0677560A1Ad90e3d5a21d', me)).toContain('checksum');
  });
});

it('the code of this page keeps nothing in localStorage and names no other host', () => {
  for (const f of ['lib/holding.ts', 'lib/wallet.ts', 'components/balance.tsx']) {
    const text = readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
    expect(text, f).not.toMatch(/localStorage|indexedDB|document\.cookie|\bfetch\(/);
    expect((text.match(/https?:\/\/[^'"`\s]+/g) ?? []).filter((u) => u !== 'https://testnet.bscscan.com'), f).toEqual([]);
  }
});

it('the page claims nothing that the owner has ruled out, and names no wallet as one that it works with', () => {
  const words = ['components/balance.tsx', 'app/balance/page.tsx', 'lib/holding.ts', 'lib/wallet.ts']
    .map((f) => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\/|(^|\s)\/\/ .*$/gm, '')).join('\n');
  expect(words).toContain('Your wallet will ask you to');
  expect(words.match(/.*\b(?:anonymous(?:ly)?|anonymity|first|partners?|metamask)\b.*/gi)).toBeNull();
});
