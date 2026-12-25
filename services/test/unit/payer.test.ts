import { fork } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import type { PaymentRequest } from '../../src/desk/taker.ts';
import { Payer } from '../../src/zcash/payer.ts';
import { txid } from '../support/fakes.ts';
import { EXPIRY, FakeNetwork, FakePayerWallet } from '../support/payer.ts';
import { serve } from '../support/remote.ts';

const dir = mkdtempSync(join(tmpdir(), 'cipherramp-payer-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(() => void vi.useRealTimers());
let files = 0;
const newFile = () => join(dir, `${++files}.db`);

const requestFor = (n: number, over: Partial<PaymentRequest> = {}): PaymentRequest => ({
  orderId: `0x${txid(n)}`, to: 'utest1desk', zat: 20_000n, memo: `CR1:${txid(n)}`, payByHeight: 1200, ...over,
});
const REQUEST = requestFor(1);
const payer = (w: FakePayerWallet, db = ':memory:', o: ConstructorParameters<typeof Payer>[3] = {}) => new Payer(db, w, w.net, { pollMs: 0, ...o });
const until = async (test: () => boolean) => {
  while (!test()) await new Promise((r) => setTimeout(r, 0));
};
/** Lets the wall clock jump by `minutes`; timers stay real. */
const later = (minutes: number) => {
  const now = Date.now();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now + minutes * 60_000);
};

describe('R3 an order is paid at most once', () => {
  it('pays, and a second call finds the first payment', async () => {
    const w = new FakePayerWallet();
    const p = payer(w);
    const first = await p.pay(REQUEST);
    expect(first).toMatchObject({ kind: 'paid', attempts: 1, mined: true });
    expect(await p.pay(REQUEST)).toEqual(first);
    expect(w.net.builds).toBe(1);
  });

  it.each([5, EXPIRY - 1])('server accepted it, the reply was lost, it is mined %i blocks later: no second payment', async (blocks) => {
    const w = new FakePayerWallet();
    w.mode = 'lost-reply';
    w.net.mineAfter = blocks;
    expect(await payer(w).pay(REQUEST)).toMatchObject({ kind: 'paid', attempts: 1, mined: true });
    expect([w.net.builds, w.net.mined()]).toEqual([1, 1]);
  });

  it('the wallet never learns that it was mined, the server knows: paid, not an endless wait', async () => {
    const w = new FakePayerWallet();
    w.mode = 'lost-reply';
    w.blind = true;
    expect(await payer(w).pay(REQUEST)).toMatchObject({ kind: 'paid', attempts: 1, mined: true });
    expect(w.net.builds).toBe(1);
  });

  it('really lost: pays again only after the block of its expiry height was scanned and one more', async () => {
    const w = new FakePayerWallet();
    w.mode = 'refused';
    const paying = payer(w).pay(REQUEST);
    await until(() => w.net.builds === 1);
    const { expiry_height } = [...w.txs.values()][0]!;
    await until(() => w.net.tip >= expiry_height!);
    w.mode = 'ok';
    expect(await paying).toMatchObject({ kind: 'paid', attempts: 2 });
    expect(w.builtAt[1]).toBe(expiry_height! + 1);
    expect(w.net.mined()).toBe(1);
  });

  it('gives up when the expiry leaves too little of the pay window', async () => {
    const w = new FakePayerWallet();
    w.mode = 'refused';
    const r = await payer(w).pay({ ...REQUEST, payByHeight: 1036 }); // the G1 window of 36 blocks
    expect(r).toMatchObject({ kind: 'not_paid', attempts: 1 });
    expect(w.net.tip).toBeGreaterThan(1000 + EXPIRY); // not said before it was certain
    expect(w.net.arrived.size).toBe(0);
  });

  it('does not decide anything while the server or the scan is behind', async () => {
    const w = new FakePayerWallet();
    w.mode = 'refused';
    const result = payer(w).pay({ ...REQUEST, payByHeight: 5_000_000 });
    w.net.up = false;
    await until(() => w.net.tip > 1000 + 3 * EXPIRY);
    expect(w.net.builds).toBe(1);
    w.complete = false;
    w.net.up = true;
    for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
    expect(w.net.builds).toBe(1);
    w.mode = 'ok';
    w.complete = true;
    expect(await result).toMatchObject({ kind: 'paid', attempts: 2 });
  });

  it('a server that lags behind the expiry height proves nothing', async () => {
    const w = new FakePayerWallet();
    w.mode = 'refused';
    let lag = 100;
    const server = { txHeight: (id: string) => w.net.txHeight(id), latest: async () => ({ height: w.net.tip - lag, hash: '' }) };
    const result = new Payer(':memory:', w, server, { pollMs: 0 }).pay({ ...REQUEST, payByHeight: 5_000_000 });
    await until(() => w.net.tip > 1000 + EXPIRY + 50);
    expect(w.net.builds).toBe(1);
    lag = 0;
    w.mode = 'ok';
    expect(await result).toMatchObject({ kind: 'paid', attempts: 2 });
  });

  it.each(['crash-before-send', 'crash-after-send'] as const)('%s: the restarted payer sends the same transaction', async (mode) => {
    const w = new FakePayerWallet();
    w.mode = mode;
    const p = payer(w);
    await expect(p.pay(REQUEST)).rejects.toThrow('zwallet ended');
    w.mode = 'ok';
    expect(await p.pay(REQUEST)).toMatchObject({ kind: 'paid', attempts: 1 });
    expect([w.net.builds, w.net.mined()]).toEqual([1, 1]);
  });

  it('finds the payment by its memo even when its own database is lost', async () => {
    const w = new FakePayerWallet();
    await payer(w).pay(REQUEST);
    expect(await payer(w).pay(REQUEST)).toMatchObject({ kind: 'paid', attempts: 1 });
    expect(w.net.builds).toBe(1);
  });

  it('remembers a transaction the wallet lost: no second payment before it is dead', async () => {
    const w = new FakePayerWallet();
    w.mode = 'lost-reply';
    w.net.mineAfter = 20;
    const broadcast = w.broadcast.bind(w);
    w.broadcast = async (id) => {
      try {
        await broadcast(id);
      } finally {
        w.txs.clear();
      }
    };
    expect(await payer(w).pay(REQUEST)).toMatchObject({ kind: 'paid', attempts: 1, mined: true });
    expect([w.net.builds, w.net.mined()]).toEqual([1, 1]);
  });

  it('a failed transaction whose expiry nobody knows may live as long as any', async () => {
    const w = new FakePayerWallet();
    w.mode = 'refused';
    await w.broadcast((await w.build(REQUEST.to, REQUEST.zat, REQUEST.memo)).txid).catch(() => {});
    for (const [id, t] of w.txs) w.txs.set(id, { ...t, expiry_height: null });
    w.mode = 'ok';
    expect(await payer(w).pay({ ...REQUEST, payByHeight: 5000 })).toMatchObject({ kind: 'paid', attempts: 2 }); // its own database is new
    expect(w.builtAt[1]).toBe(1000 + 120 + 1);
  });

  it('does not take a payment of another amount with the same memo for this one', async () => {
    const w = new FakePayerWallet();
    const short = await w.build(REQUEST.to, REQUEST.zat - 1n, REQUEST.memo);
    await w.broadcast(short.txid);
    await w.list();
    await w.list();
    expect(w.txs.get(short.txid)!.status).toBe('confirmed');
    const r = await payer(w).pay(REQUEST);
    expect(r).toMatchObject({ kind: 'paid', attempts: 1 });
    expect(r).not.toMatchObject({ txid: short.txid });
  });

  it('waits for change instead of failing, one try per block', async () => {
    const w = new FakePayerWallet();
    w.noFunds = 3;
    expect(await payer(w).pay(REQUEST)).toMatchObject({ kind: 'paid', attempts: 1 });
    expect(new Set(w.builtAt).size).toBe(4);
  });

  it('refuses other terms for the same order, a memo of another order, and a window that is too short', async () => {
    const w = new FakePayerWallet();
    const p = payer(w);
    await p.pay(REQUEST);
    await expect(p.pay({ ...REQUEST, zat: 1n })).rejects.toThrow('other terms');
    await expect(p.pay({ ...REQUEST, orderId: `0x${txid(2)}` })).rejects.toThrow('another order');
    expect(await payer(new FakePayerWallet()).pay({ ...REQUEST, payByHeight: 1005 })).toMatchObject({ kind: 'not_paid', attempts: 0 });
  });
});

describe('a signed payment that could not be sent', () => {
  const ID = txid(0xa001);
  /** The window of the demo. The transaction lives longer, as on the testnet since NU7. */
  const demo = (n = 1) => requestFor(n, { payByHeight: 1036 });
  const wallet = (net?: FakeNetwork) => Object.assign(new FakePayerWallet(net), { expiryDelta: 120 });
  const PAID = { kind: 'paid', txid: ID, attempts: 1, mined: true };
  /** All tries were for one transaction, no two at the same height, and none with fewer than twelve blocks left. */
  const inOrder = (tries: FakePayerWallet['tries'], id = ID) => {
    expect(new Set(tries.map((t) => t.id))).toEqual(new Set([id]));
    expect(new Set(tries.map((t) => t.at)).size).toBe(tries.length);
    expect(Math.max(...tries.map((t) => t.at))).toBeLessThanOrEqual(1036 - 12);
  };

  it('an outage that ends in time: the same transaction is sent again and mined, once', async () => {
    const w = wallet();
    w.net.up = false;
    const paying = payer(w).pay(demo());
    await until(() => w.net.tip >= 1017);
    expect(w.tries).toHaveLength(1); // nothing is sent to a server that does not answer
    w.net.up = true;
    expect(await paying).toEqual(PAID);
    expect(w.tries).toHaveLength(2);
    inOrder(w.tries);
    expect([w.net.builds, w.net.arrived.size, w.net.mined()]).toEqual([1, 1, 1]);
    expect(w.txs.get(ID)!.height).toBeLessThanOrEqual(1036);
  });

  it('an outage that ends when the window is too short: not paid, and nothing is sent late', async () => {
    const w = wallet();
    w.net.up = false;
    const paying = payer(w).pay(demo());
    await until(() => w.net.tip >= 1025);
    w.net.up = true;
    expect(await paying).toMatchObject({ kind: 'not_paid', attempts: 1 });
    expect(w.net.tip).toBeGreaterThan(1120); // not said before it was certain
    expect([w.tries.length, w.net.builds, w.net.arrived.size]).toEqual([1, 1, 0]);
  });

  it('nor when only the server knows how late it is, because the wallet has not scanned the new blocks yet', async () => {
    const w = wallet();
    w.net.up = false;
    const path = newFile();
    w.mode = 'crash-before-send';
    await expect(payer(w, path).pay(demo())).rejects.toThrow('zwallet ended');
    w.mode = 'ok';
    let behind = true;
    const seen = w.net.tip;
    Object.defineProperty(w, 'scan', { get: () => ({ height: behind ? seen : w.net.tip, complete: true }) });
    w.net.tip = 1030;
    w.net.up = true;
    const paying = payer(w, path).pay(demo());
    await until(() => w.net.tip > 1050);
    behind = false;
    expect(await paying).toMatchObject({ kind: 'not_paid', attempts: 1 });
    expect([w.tries.length, w.net.arrived.size]).toEqual([1, 0]);
  });

  it('the server took it although it answered with an error: sending it again changes nothing', async () => {
    const w = wallet();
    w.mode = 'lost-reply';
    w.net.mineAfter = 6;
    const paying = payer(w).pay(demo());
    await until(() => w.net.arrived.size === 1);
    const first = w.net.arrived.get(ID);
    w.mode = 'ok';
    expect(await paying).toEqual(PAID);
    expect(w.net.arrived.get(ID)).toBe(first);
    inOrder(w.tries);
    expect([w.net.builds, w.net.arrived.size, w.net.mined()]).toEqual([1, 1, 1]);
  });

  it('a server that refuses it each time: one try per block, as long as the window is long enough', async () => {
    const w = wallet();
    w.mode = 'refused';
    expect(await payer(w).pay(demo())).toMatchObject({ kind: 'not_paid', attempts: 1 });
    expect(w.tries.length).toBeGreaterThan(5);
    inOrder(w.tries);
    expect(w.net.arrived.size).toBe(0);
  });
  it('no new block, no new try, however often it looks and is called', async () => {
    const w = wallet();
    w.mode = 'refused';
    w.net.block = () => {};
    const p = payer(w);
    for (let i = 0; i < 20; i++) expect(await p.pay(demo(), true, 3)).toEqual({ kind: 'pending', txid: ID, attempts: 1 });
    expect(w.tries).toHaveLength(1);
  });

  it('a transaction that expires before the window ends is not sent after that; the next one pays, once', async () => {
    const w = new FakePayerWallet(); // lives 40 blocks
    w.net.up = false;
    const paying = payer(w).pay(REQUEST); // may be paid for 200 blocks
    await until(() => w.net.tip > 1000 + EXPIRY + 5);
    w.net.up = true;
    expect(await paying).toMatchObject({ kind: 'paid', attempts: 2, mined: true });
    expect([w.tries.filter((t) => t.id === ID).length, w.net.arrived.size, w.net.arrived.has(ID)]).toEqual([1, 1, false]);
  });

  it('two transactions for one order that can both still be mined: neither is sent', async () => {
    const w = wallet();
    const { to, zat, memo } = demo();
    await w.build(to, zat, memo); // the older one, never sent
    await w.build(to, zat, memo);
    expect(await payer(w).pay(demo())).toMatchObject({ kind: 'not_paid', attempts: 2 });
    expect([w.tries.length, w.net.arrived.size]).toEqual([0, 0]);
  });
  it('one that has expired by the height of the server is not sent, although the scan is not there yet', async () => {
    const w = new FakePayerWallet(); // lives 40 blocks
    await w.build(REQUEST.to, REQUEST.zat, REQUEST.memo);
    const scan = { height: 1000 + EXPIRY - 5, complete: true };
    Object.defineProperty(w, 'scan', { get: () => scan });
    w.net.tip = 1000 + EXPIRY; // too late already; 160 blocks of the pay window are left
    const paying = payer(w).pay(REQUEST);
    await until(() => w.net.tip > 1000 + EXPIRY + 20);
    expect(w.tries).toHaveLength(0);
    w.net.block = () => {};
    scan.height = w.net.tip;
    const block = FakeNetwork.prototype.block.bind(w.net);
    await until(() => w.tries.length === 1); // the second one, after the first is certainly dead
    w.net.block = () => (block(), void (scan.height = w.net.tip));
    expect(await paying).toMatchObject({ kind: 'paid', attempts: 2 });
    expect(w.tries.map((t) => t.id)).toEqual([txid(0xa002)]);
  });

  it('another order is not held up by one that is refused again and again', async () => {
    const w = wallet();
    const broadcast = w.broadcast.bind(w);
    let busy = 0;
    w.broadcast = async (id) => {
      expect(++busy).toBe(1);
      await new Promise((r) => setTimeout(r, 2));
      w.mode = id === ID ? 'refused' : 'ok';
      await broadcast(id).finally(() => busy--);
    };
    const p = payer(w);
    const done: number[] = [];
    const stuck = p.pay(requestFor(1, { payByHeight: 1060 })).then((r) => (done.push(1), r));
    await until(() => w.tries.length > 2);
    const others = await Promise.all([2, 3, 4].map((n) => p.pay(requestFor(n, { payByHeight: 1060 })).then((r) => (done.push(n), r))));
    expect(others.map((r) => r.kind)).toEqual(['paid', 'paid', 'paid']);
    expect(await stuck).toMatchObject({ kind: 'not_paid' });
    expect(done.at(-1)).toBe(1);
    expect(w.net.mined()).toBe(3);
  });

  it('several orders in one outage are all paid, each once', async () => {
    const w = wallet();
    w.net.up = false;
    const p = payer(w);
    const paying = Promise.all([1, 2, 3].map((n) => p.pay(requestFor(n, { payByHeight: 1060 }))));
    await until(() => w.tries.length === 3 && w.net.tip > 1020);
    w.net.up = true;
    const results = await paying;
    expect(new Set(results.map((r) => r.kind === 'paid' && r.mined && r.txid)).size).toBe(3);
    expect([w.net.builds, w.net.arrived.size, w.net.mined()]).toEqual([3, 3, 3]);
  });

  it.each(['crash-before-send', 'crash-as-failed', 'crash-after-send'] as const)('%s in the outage, and the restarted payer goes on with the same transaction', async (mode) => {
    const w = wallet();
    const path = newFile();
    w.net.up = mode === 'crash-after-send';
    w.net.mineAfter = 8;
    w.mode = mode;
    const before = payer(w, path);
    await expect(before.pay(demo())).rejects.toThrow('zwallet ended');
    before.close();
    w.mode = 'ok';
    w.net.up = false;
    const paying = payer(w, path).pay(demo());
    await until(() => w.net.tip >= 1007);
    w.net.up = true;
    expect(await paying).toEqual(PAID);
    inOrder(w.tries);
    expect([w.net.builds, w.net.arrived.size, w.net.mined()]).toEqual([1, 1, 1]);
  });

  it('a caller with short calls gets there too', async () => {
    const w = wallet();
    w.net.up = false;
    const p = payer(w, newFile(), { pollMs: 1 });
    const kinds: string[] = [];
    for (let r: { kind: string } = { kind: '' }; r.kind !== 'paid'; ) {
      r = await p.pay(demo(), true, 4);
      kinds.push(r.kind);
      if (w.net.tip >= 1010) w.net.up = true;
      if (w.net.tip > 1200) throw new Error('it never came to that');
    }
    expect(kinds.filter((k) => k === 'pending').length).toBeGreaterThan(0);
    inOrder(w.tries);
    expect([w.net.builds, w.net.arrived.size, w.net.mined()]).toEqual([1, 1, 1]);
  });
});

describe('two calls for one order at the same time', () => {
  it.each([true, false])('on one payer: one payment (wait until mined: %s)', async (untilMined) => {
    const w = new FakePayerWallet();
    const p = payer(w);
    const upper = { ...REQUEST, orderId: `0x${txid(1).toUpperCase()}` as const }; // the same order, written differently
    const results = await Promise.all([p.pay(REQUEST, untilMined), p.pay(upper, untilMined), p.pay(REQUEST, untilMined)]);
    expect(new Set(results.map((r) => r.kind === 'paid' && r.txid)).size).toBe(1);
    expect([w.net.builds, w.net.arrived.size]).toEqual([1, 1]);
  });

  it.each(['one wallet', 'a wallet each'])('on two payers over one database, %s: one payment', async (wallets) => {
    const path = newFile();
    const a = new FakePayerWallet();
    const b = wallets === 'one wallet' ? a : new FakePayerWallet(a.net);
    const results = await Promise.all([payer(a, path).pay(REQUEST), payer(b, path).pay(REQUEST)]);
    expect(results).toMatchObject([{ kind: 'paid', mined: true }, { kind: 'paid', mined: true }]);
    expect([a.net.builds, a.net.arrived.size]).toEqual([1, 1]);
  });

  it('a wallet that signed but did not send holds back once another wallet has paid', async () => {
    const path = newFile();
    const net = new FakeNetwork();
    const [a, b] = [new FakePayerWallet(net), new FakePayerWallet(net)];
    a.mode = 'crash-before-send';
    a.expiryDelta = 100;
    await expect(payer(a, path).pay({ ...REQUEST, payByHeight: 1500 })).rejects.toThrow('zwallet ended');
    // The other wallet waits until the first transaction is dead, then pays with one of its own.
    expect(await payer(b, path).pay({ ...REQUEST, payByHeight: 1500 })).toMatchObject({ kind: 'paid', attempts: 2 });
    a.mode = 'ok';
    expect(await payer(a, path).pay({ ...REQUEST, payByHeight: 1500 })).toMatchObject({ kind: 'paid', attempts: 2 });
    expect(net.arrived.size).toBe(1);
  });

  it('does not make another order wait', async () => {
    const w = new FakePayerWallet();
    const p = payer(w, newFile());
    w.net.mineAfter = Infinity;
    const stuck = p.pay(requestFor(1, { payByHeight: 9_000_000 }));
    await until(() => w.net.arrived.size === 1);
    expect(await p.pay(requestFor(2, { payByHeight: 9_000_000 }), false)).toMatchObject({ kind: 'paid', mined: false });
    w.net.mineAfter = 0;
    expect(await stuck).toMatchObject({ kind: 'paid' });
  });

  it('holds across processes, also when the one that pays is killed before it sends', async () => {
    const net = new FakeNetwork();
    const wallet = new FakePayerWallet(net);
    const { url, server } = await serve(wallet, net);
    const path = newFile();
    const start = (killAt: string) => {
      const child = fork(join(import.meta.dirname, '../support/payer-child.ts'), [url, path, killAt], { execArgv: ['--no-warnings'], stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
      const said: string[] = [];
      child.on('message', (m) => void said.push(String(m)));
      return { said, ended: new Promise<string | null>((r) => child.once('exit', (_, signal) => r(signal))) };
    };
    const first = start('db:attempt');
    await until(() => first.said.includes('db:request'));
    const [second, third] = [start(''), start('')];
    expect(await Promise.all([first.ended, second.ended, third.ended])).toEqual(['SIGKILL', null, null]);
    expect([second.said.at(-1), third.said.at(-1)]).toEqual(['paid 1', 'paid 1']);
    expect([net.builds, net.arrived.size, net.mined()]).toEqual([1, 1, 1]);
    server.close();
  }, 30_000);
});

describe('a payment whose fate stays open ends the call with `unknown`', () => {
  it('a transaction that never expires, once the pay window is over', async () => {
    const w = new FakePayerWallet();
    w.mode = 'refused';
    w.expiryDelta = 0;
    expect(await payer(w).pay({ ...REQUEST, payByHeight: 1300 })).toMatchObject({ kind: 'unknown', attempts: 1, txid: txid(0xa001) });
    expect(w.net.tip).toBeGreaterThan(1300);
    expect(w.net.builds).toBe(1);
  });

  it('an old record without an expiry height that the wallet does not know', async () => {
    const w = new FakePayerWallet();
    const path = newFile();
    payer(w, path).close();
    const sql = new DatabaseSync(path);
    sql.prepare('INSERT INTO attempts VALUES(?,?,NULL,1)').run(txid(77), REQUEST.memo);
    sql.close();
    expect(await payer(w, path).pay({ ...REQUEST, payByHeight: 1300 })).toMatchObject({ kind: 'unknown', attempts: 1, txid: txid(77) });
    expect(w.net.builds).toBe(0);
  });

  it('a server that does not answer for a long time', async () => {
    const w = new FakePayerWallet();
    w.mode = 'refused';
    const result = payer(w).pay(REQUEST);
    await until(() => w.net.builds === 1);
    w.net.up = false;
    await until(() => w.net.tip > 1000 + 2 * EXPIRY);
    later(16);
    expect(await result).toMatchObject({ kind: 'unknown', attempts: 1 });
  });

  it('a wallet that stops scanning; also with nothing on record, since the wallet may know of a payment', async () => {
    const w = new FakePayerWallet();
    w.net.mineAfter = Infinity;
    const result = payer(w).pay(REQUEST);
    await until(() => w.net.arrived.size === 1);
    w.complete = false;
    const idle = new FakePayerWallet();
    idle.complete = false;
    const nothing = payer(idle).pay(REQUEST);
    await new Promise((r) => setTimeout(r, 5)); // let both calls look at the clock
    later(16);
    expect(await result).toMatchObject({ kind: 'unknown', attempts: 1 });
    expect(await nothing).toMatchObject({ kind: 'unknown', txid: null, attempts: 0 });
    expect(idle.net.builds).toBe(0);
  });

  it('a transaction that sits in the mempool past its expiry is dead, not on its way', async () => {
    const w = new FakePayerWallet();
    w.net.mineAfter = Infinity;
    expect(await payer(w).pay({ ...REQUEST, payByHeight: 1036 })).toMatchObject({ kind: 'not_paid', attempts: 1 });
  });

  it('a payment that never expires and is never mined, although the network has it', async () => {
    const w = new FakePayerWallet();
    w.expiryDelta = 0;
    w.net.mineAfter = Infinity;
    expect(await payer(w).pay({ ...REQUEST, payByHeight: 1100 })).toMatchObject({ kind: 'unknown', attempts: 1, txid: txid(0xa001) });
    expect(w.net.tip).toBeGreaterThan(1100);
  }, 5000);
});

describe('what a hosted payer relies on', () => {
  it('a lost database and a wallet behind the payment: not decided, and found once the scan is there', async () => {
    const w = new FakePayerWallet();
    await payer(w).pay(REQUEST);
    const list = w.list.bind(w);
    w.list = async () => (await list()) && []; // the scan has not reached it
    w.complete = false;
    const asked = payer(w).pay(REQUEST);
    await new Promise((r) => setTimeout(r, 5));
    later(16);
    expect(await asked).toMatchObject({ kind: 'unknown', txid: null });
    w.complete = true;
    w.list = list;
    expect(await payer(w).pay(REQUEST)).toMatchObject({ kind: 'paid', attempts: 1 });
    expect(w.net.builds).toBe(1);
  });

  it.each(['', '0x', '../../etc/passwd', `0x${'g'.repeat(64)}`, `0x${txid(1)}/..`, `0x${txid(1)}\n`, `0x${txid(1).slice(1)}`])('refuses %j as an order id before it writes anything', async (orderId) => {
    const w = new FakePayerWallet();
    const path = newFile();
    const p = payer(w, path);
    await expect(p.pay({ ...REQUEST, orderId: orderId as `0x${string}`, memo: `CR1:${orderId.slice(2)}` })).rejects.toThrow('not an order id');
    expect(existsSync(`${path}.locks`)).toBe(false);
    p.close();
    const sql = new DatabaseSync(path);
    expect(sql.prepare('SELECT * FROM requests').all()).toEqual([]);
    sql.close();
  });

  it('every term of the request counts, also the last height', async () => {
    const p = payer(new FakePayerWallet());
    await p.pay(REQUEST);
    for (const other of [{ to: 'utest1other' }, { zat: 20_001n }, { payByHeight: 1201 }]) await expect(p.pay({ ...REQUEST, ...other })).rejects.toThrow('other terms');
  });

  it('a payment signed before a crash is not sent any more when the window is over', async () => {
    const w = new FakePayerWallet();
    const path = newFile();
    w.mode = 'crash-before-send';
    await expect(payer(w, path).pay({ ...REQUEST, payByHeight: 1040 })).rejects.toThrow('zwallet ended');
    w.mode = 'ok';
    w.net.tip = 1029; // eleven blocks left, twelve needed
    expect(await payer(w, path).pay({ ...REQUEST, payByHeight: 1040 })).toMatchObject({ kind: 'not_paid', attempts: 1 });
    expect(w.net.arrived.size).toBe(0);
  });
  it('and is sent when just enough blocks are left', async () => {
    const w = new FakePayerWallet();
    const path = newFile();
    w.mode = 'crash-before-send';
    await expect(payer(w, path).pay({ ...REQUEST, payByHeight: 1041 })).rejects.toThrow('zwallet ended');
    w.mode = 'ok';
    w.net.tip = 1028; // the look at the wallet makes it 1029
    expect(await payer(w, path).pay({ ...REQUEST, payByHeight: 1041 })).toMatchObject({ kind: 'paid', attempts: 1 });
  });

  it('killed between signing and writing down: the wallet knows the transaction, and the same one is sent', async () => {
    const w = new FakePayerWallet();
    const build = w.build.bind(w);
    w.build = async (...a) => {
      await build(...a);
      throw new Error('killed');
    };
    const path = newFile();
    await expect(payer(w, path).pay(REQUEST)).rejects.toThrow('killed');
    w.build = build;
    expect(await payer(w, path).pay(REQUEST)).toMatchObject({ kind: 'paid', attempts: 1 });
    expect([w.net.builds, w.net.arrived.size]).toEqual([1, 1]);
  });

  it('a call with a time limit answers `pending` in time, whatever holds it up, and never pays twice', async () => {
    const w = new FakePayerWallet();
    const p = payer(w, newFile(), { pollMs: 1 });
    w.net.mineAfter = Infinity;
    w.expiryDelta = 1_000_000;
    const far = { ...REQUEST, payByHeight: 9_000_000 };
    const id = txid(0xa001);
    const timed = async (untilMined?: boolean) => {
      const began = performance.now();
      const r = await p.pay(far, untilMined, 60);
      expect(performance.now() - began).toBeLessThan(1000);
      return r;
    };
    expect(await timed()).toEqual({ kind: 'pending', txid: id, attempts: 1 });
    expect(await timed(false)).toMatchObject({ kind: 'paid', txid: id, mined: false });
    // Behind another call for the same order, in this process or in another one.
    const waiting = p.pay(far);
    expect(await timed()).toEqual({ kind: 'pending', txid: id, attempts: 1 });
    // A wallet that hangs.
    w.net.mineAfter = 0;
    expect(await waiting).toMatchObject({ kind: 'paid', mined: true });
    w.list = () => new Promise(() => {});
    expect(await timed()).toEqual({ kind: 'pending', txid: id, attempts: 1 });
    expect([w.net.builds, w.net.arrived.size]).toEqual([1, 1]);
  });

  it('a time limit also ends the wait for a payer in another process', async () => {
    const path = newFile();
    const [a, b] = [new FakePayerWallet(), new FakePayerWallet()];
    a.net.mineAfter = Infinity;
    a.expiryDelta = 1_000_000;
    const far = { ...REQUEST, payByHeight: 9_000_000 };
    const holder = payer(a, path, { pollMs: 1 }).pay(far, true, 500);
    await until(() => a.net.arrived.size === 1);
    const other = payer(b, path, { pollMs: 1 });
    let looks = 0;
    const list = b.list.bind(b);
    b.list = () => (looks++, list());
    expect(await other.pay(far, true, 50)).toMatchObject({ kind: 'pending' });
    expect(await holder).toMatchObject({ kind: 'pending' });
    await new Promise((r) => setTimeout(r, 50)); // the lock is free now, but that call is over
    expect(b.net.builds).toBe(0);
    expect(looks).toBe(0);
  });

  it('H4: five calls for one order make one payment; five orders are signed and sent one at a time', async () => {
    const w = new FakePayerWallet();
    let busy = 0;
    let most = 0;
    for (const name of ['build', 'broadcast'] as const) {
      const f = w[name].bind(w) as (...a: unknown[]) => Promise<never>;
      w[name] = (async (...a: unknown[]) => {
        most = Math.max(most, ++busy);
        await new Promise((r) => setTimeout(r, 2));
        return f(...a).finally(() => busy--);
      }) as never;
    }
    const p = payer(w, newFile());
    const far = (n: number) => requestFor(n, { payByHeight: 9_000_000 });
    const same = await Promise.all([1, 1, 1, 1, 1].map((n) => p.pay(far(n))));
    expect(new Set(same.map((r) => r.kind === 'paid' && r.txid)).size).toBe(1);
    expect(w.net.builds).toBe(1);
    const each = await Promise.all([2, 3, 4, 5, 6].map((n) => p.pay(far(n))));
    expect(new Set(each.map((r) => r.kind === 'paid' && r.txid)).size).toBe(5);
    expect([w.net.builds, w.net.arrived.size, most]).toEqual([6, 6, 1]);
    // Also those that were signed before a crash and are only sent now.
    w.mode = 'crash-before-send';
    for (const n of [7, 8, 9]) await expect(p.pay(far(n))).rejects.toThrow('zwallet ended');
    w.mode = 'ok';
    most = 0;
    await Promise.all([7, 8, 9].map((n) => p.pay(far(n))));
    expect([w.net.builds, w.net.arrived.size, most]).toEqual([9, 9, 1]);
  });

  it('an order whose window closes while others are being sent is not paid', async () => {
    const w = new FakePayerWallet();
    w.expiryDelta = 1000;
    const p = payer(w);
    const broadcast = w.broadcast.bind(w);
    w.broadcast = async (id) => {
      w.net.tip += 100; // it took very long
      return broadcast(id);
    };
    const [first, second] = await Promise.all([p.pay(requestFor(1, { payByHeight: 5000 })), p.pay(requestFor(2, { payByHeight: 1100 }))]);
    expect(first).toMatchObject({ kind: 'paid' });
    expect(second).toMatchObject({ kind: 'not_paid', attempts: 0 });
  });
});
