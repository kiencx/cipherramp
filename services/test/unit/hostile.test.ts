// What a stranger, a server that is wrong or a block that is replaced must not be able to bring about.
import http2 from 'node:http2';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Hex, parseTransaction, type PublicClient } from 'viem';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RunView } from '../../../protocol/api.ts';
import { Lightwalletd } from '../../../protocol/lightwalletd.ts';
import { deskChain, MAX_GAS_PRICE, MIN_GAS_PRICE, reprice } from '../../src/bsc/chain.ts';
import { LIVE_DEPLOYMENT, loadDeployment } from '../../src/core/config.ts';
import { TOKEN } from '../../src/core/constants.ts';
import { nullifierOf, paymentKey } from '../../src/core/nullifier.ts';
import { quoteToJson } from '../../src/core/quote.ts';
import { NEVER_MINED_BLOCKS } from '../../src/desk/matching.ts';
import { verifyEvidence } from '../../src/desk/verify.ts';
import type { ZcashServer } from '../../src/zcash/types.ts';
import { type ApiBench, apiBench, visitor } from '../support/api.ts';
import { type Bench, bench } from '../support/bench.ts';
import { account, DESK, DESK_KEY, OWNER, QUOTE_SIGNER, RESERVER, SETTLER, txid } from '../support/fakes.ts';
import { unpack } from '../support/remote.ts';
import { replaying } from '../support/replay.ts';

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});
type Quote = Awaited<ReturnType<Bench['reserved']>>;
const pay = (b: Bench, q: Quote) => {
  const t = b.zcash.add([{ memo: q.memo, zat: q.zatoshi }], b.zcash.tip + 1);
  b.zcash.tip += 3;
  return t;
};
/** Like the real loop: an error ends the pass, not the loop. */
const passes = async (b: Bench, n: number) => {
  for (let i = 0; i < n; i++) await b.tick().catch(() => undefined);
};

describe('a payment that is never mined', () => {
  /** Reserved, "paid" by a note in the mempool, and long past the expiry of the order. */
  async function pending() {
    const b = await bench();
    const q = await b.reserved();
    const { txid: id } = b.zcash.add([{ memo: q.memo, zat: 300_000 }], null);
    await b.ticks(2);
    expect(b.state(q)).toBe('PAYMENT_SEEN');
    b.chain.time = q.expiry + 86_400;
    return { b, q, id };
  }
  it('does not hold an order for ever', async () => {
    const { b, q } = await pending();
    const { free } = b.chain;
    b.zcash.tip = q.payByHeight + NEVER_MINED_BLOCKS - 1;
    await b.ticks(6);
    expect(b.state(q)).toBe('PAYMENT_SEEN'); // a reorganisation could still bring it into a block in time
    b.zcash.tip++;
    await b.ticks(6);
    expect([b.state(q), b.chain.free - free]).toEqual(['EXPIRED', q.payout]);
  });
  it('is not taken for one while the wallet is behind: mined in the last allowed block and read much later, it is released', async () => {
    for (const behind of ['height', 'complete'] as const) {
      const { b, q, id } = await pending();
      b.zcash.serverHeight.set(id, null); // the server is of no help either
      const now = q.payByHeight + NEVER_MINED_BLOCKS + 50;
      const scan = vi.spyOn(b.zcash, 'scan', 'get').mockReturnValue(behind === 'height' ? { height: q.payByHeight - 1, complete: true } : { height: now, complete: false });
      b.zcash.tip = now;
      await b.ticks(6);
      expect(b.state(q)).toBe('PAYMENT_SEEN');
      b.zcash.serverHeight.clear();
      scan.mockRestore();
      b.zcash.set(id, 'confirmed', q.payByHeight);
      await b.ticks(6);
      expect([b.state(q), b.chain.settles().length]).toEqual(['SETTLED', 1]);
    }
  });
  it('is not taken for one against the word of the public server, or while that is silent', async () => {
    const { b, q, id } = await pending();
    b.zcash.tip = q.payByHeight + 1000;
    b.zcash.up = false;
    await b.ticks(3);
    b.zcash.up = true;
    b.zcash.serverHeight.set(id, q.payByHeight);
    await b.ticks(6);
    expect([b.chain.mined.filter((t) => t.fn === 'expire').length, b.db.alarms().length]).toEqual([0, 1]);
    b.zcash.serverHeight.set(id, q.payByHeight + 1); // too late to count
    await b.ticks(6);
    expect(b.state(q)).toBe('EXPIRED');
  });
  it('does not keep /pay closed, and its order does not give back a token that was out for so long', async () => {
    const t = await apiBench();
    let last = 0;
    const ids: string[] = [];
    const first = visitor({ mode: 'own', zatoshi: '20000' });
    for (let i = 0; i < 4; i++) {
      const { id } = t.create(i ? visitor({ mode: 'own', zatoshi: '20000' }) : first);
      ids.push(id);
      await t.until(id, 'RESERVED');
      const { quote } = t.db.order(t.view(id).orderId!)!;
      t.zcash.add([{ memo: quote.memo, zat: 300_000 }], null);
      last = quote.payByHeight;
    }
    await t.go(2);
    expect(ids.map(t.state)).toEqual(['PAID', 'PAID', 'PAID', 'PAID']);
    expect(t.view(ids[0]!, first).payment?.height).toBeNull();
    t.zcash.tip = last + 1000;
    t.skip(2 * 3_600_000);
    await t.go(70);
    expect(ids.map(t.state)).toEqual(['EXPIRED', 'EXPIRED', 'EXPIRED', 'EXPIRED']);
    expect(t.view(ids[0]!, first).payment).toBeUndefined(); // over, and its page names no payment
    expect(t.db.sql.prepare('SELECT * FROM given_back').all()).toEqual([]);
    expect(t.create(visitor({ mode: 'own', zatoshi: '20000' })).status).toBe(201);
  });
});

describe('a request that can never become an order', () => {
  it.each([
    ['owner', { recipient: OWNER.address }], ['reserver', { recipient: RESERVER.address }], ['settler', { recipient: SETTLER.address }], ['quote signer', { recipient: QUOTE_SIGNER.address }],
    ['desk', { recipient: DESK }], ['token', { recipient: TOKEN }], ['token as checker', { checker: TOKEN }],
  ])('is refused before it takes a run: %s', async (_name, over) => {
    const t = await apiBench();
    const before = t.status().budget;
    for (let i = 0; i < 8; i++) {
      expect(t.create(visitor(over, '198.51.100.7')).status).toBe(400);
      await t.go(1);
    }
    expect([t.status().mode, t.status().budget]).toEqual(['live', before]);
  });
  it('counts against the visitor when only the quote finds it out', async () => {
    const t = await apiBench();
    const other = account(0x77).address;
    const ends = [];
    for (let i = 0; i < 4; i++) {
      t.chain.over = { settler: other }; // the roles changed since cr-api looked last
      const made = t.create(visitor({ recipient: other }, '198.51.100.7'));
      ends.push(made.status);
      if (made.status !== 201) break;
      await t.until(made.id, 'FAILED');
      t.chain.over = {};
      await t.go(20);
    }
    expect(ends).toEqual([201, 201, 201, 429]);
  });
});

describe('a block of BNB Chain that is replaced', () => {
  it.each(['Settled', 'Expired', 'None'] as const)('said %s: the paid order is released all the same', async (status) => {
    const b = await bench();
    const q = await b.reserved();
    const real = b.chain.order.bind(b.chain);
    let replaced = false;
    vi.spyOn(b.chain, 'order').mockImplementation(async (id, final = false) => {
      const o = await real(id, final);
      return !replaced && final === false && o.status === 'Reserved' ? { ...o, status } : o;
    });
    pay(b, q);
    await b.ticks(2);
    expect(b.state(q)).toBe('CONFIRMED');
    replaced = true;
    await b.ticks(6);
    expect([b.state(q), b.chain.settles().length]).toEqual(['SETTLED', 1]);
  });
  it.each(['Settled', 'Expired'] as const)('said %s: the order that nobody paid is expired all the same', async (status) => {
    const b = await bench();
    const q = await b.reserved();
    const real = b.chain.order.bind(b.chain);
    let replaced = false;
    vi.spyOn(b.chain, 'order').mockImplementation(async (id, final = false) => {
      const o = await real(id, final);
      return !replaced && final === false && o.status === 'Reserved' ? { ...o, status } : o;
    });
    b.zcash.tip = q.payByHeight + 10;
    b.chain.time = q.expiry + 60;
    await b.ticks(3);
    expect(b.state(q)).toBe('RESERVED');
    replaced = true;
    await b.ticks(6);
    expect([b.state(q), b.chain.mined.filter((t) => t.fn === 'expire').length]).toEqual(['EXPIRED', 1]);
  });
  it('said that the payment was used: it is released all the same', async () => {
    const b = await bench();
    const q = await b.reserved();
    const note = { txid: txid(7), pool: 'ironwood' as const, index: 0 };
    const nullifier = nullifierOf(DESK, { ...note, payKey: paymentKey(DESK_KEY, note) });
    b.chain.block += 1_000n; // the reservation is final, the use of the payment is not
    b.chain.finality = 500n;
    b.chain.useNullifier(nullifier, b.chain.block);
    b.zcash.add([{ memo: q.memo, zat: q.zatoshi }], b.zcash.tip + 1, note.txid);
    b.zcash.tip += 3;
    await b.ticks(3);
    expect(b.db.payment(note)!.usedOnChain).toBe(false);
    b.chain.forgetNullifier(nullifier);
    b.chain.finality = 2n;
    await b.ticks(6);
    expect([b.state(q), b.chain.settles().length]).toEqual(['SETTLED', 1]);
  });
});

it('one nonce that is too high stops nothing', async () => {
  const b = await bench();
  const [paid, unpaid] = [await b.reserved(), await b.reserved()];
  const real = b.chain.minedNonce.bind(b.chain);
  vi.spyOn(b.chain, 'minedNonce').mockImplementationOnce(async (a) => (await real(a)) + 1);
  pay(b, paid);
  await passes(b, 12);
  b.zcash.tip += 100;
  b.chain.time = unpaid.expiry + 86_400;
  await passes(b, 12);
  expect([b.state(paid), b.state(unpaid)]).toEqual(['SETTLED', 'EXPIRED']);
});

describe('what another process writes into the database', () => {
  it('a payment that the wallet does not have releases nothing', async () => {
    const b = await bench();
    const q = await b.reserved();
    await b.ticks(3);
    const [id, height] = ['ab'.repeat(32), b.zcash.tip - 5];
    b.zcash.serverHeight.set(id, height); // somebody else's transaction, and the public server knows it
    b.db.write('forged', () => b.db.savePayment({ txid: id, pool: 'ironwood', index: 0, zat: q.zatoshi, memo: q.memo, status: 'confirmed', height, blockHash: b.zcash.hashAt(height), orphaned: false, usedOnChain: false, class: null, surplus: null }));
    await b.ticks(4);
    expect(b.chain.settles()).toHaveLength(0);
  });
  it('a payment for another order, or a larger one than the wallet has, releases nothing', async () => {
    for (const forge of [{ memo: true }, { zat: true }] as { memo?: true; zat?: true }[]) {
      const b = await bench();
      const q = await b.reserved();
      const t = b.zcash.add([{ memo: forge.memo ? `CR1:${'9'.repeat(64)}` : q.memo, zat: forge.zat ? q.zatoshi - 1n : q.zatoshi }], b.zcash.tip + 1);
      b.zcash.tip += 3;
      await b.ticks(3);
      const p = b.db.paymentsOf(t.txid)[0]!;
      b.db.write('forged', () => b.db.savePayment({ ...p, memo: q.memo, zat: q.zatoshi }));
      await b.ticks(4); // no new block: the list of the wallet is not read again by itself
      expect(b.chain.settles()).toHaveLength(0);
    }
  });
  it('a quote with other terms than the one on chain releases nothing', async () => {
    const b = await bench();
    const q = await b.reserved();
    b.db.sql.prepare('UPDATE orders SET quote_json=? WHERE order_id=?').run(JSON.stringify(quoteToJson({ ...q, zatoshi: 1n })), q.orderId);
    b.zcash.add([{ memo: q.memo, zat: 1 }], b.zcash.tip + 1);
    b.zcash.tip += 3;
    await b.ticks(4);
    expect(b.chain.settles()).toHaveLength(0);
  });
  it('a transaction that another key signed is not signed again', async () => {
    const tx = { type: 'legacy', chainId: 97, to: DESK, data: '0x12345678', nonce: 0, gas: 900_000n, gasPrice: MIN_GAS_PRICE } as const;
    await expect(reprice(SETTLER, await account(0x99).signTransaction(tx), MAX_GAS_PRICE)).rejects.toThrow('not signed by this account');
    expect(parseTransaction((await reprice(SETTLER, await SETTLER.signTransaction(tx), MAX_GAS_PRICE)).raw).gasPrice).toBe(MAX_GAS_PRICE);
  });
});

it('a grpc-message that is not percent-encoded is an error like any other', async () => {
  const server = http2.createServer();
  server.on('stream', (s) => {
    s.respond({ ':status': 200, 'content-type': 'application/grpc', 'grpc-status': '2', 'grpc-message': '100% broken' });
    s.end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const lw = new Lightwalletd(`http://127.0.0.1:${(server.address() as { port: number }).port}`, { timeoutMs: 1500, retryWaitsMs: [] });
  await expect(lw.latest()).rejects.toThrow('100% broken');
  lw.close();
  server.close();
});

it('the first gas price has the same limit as a replacement', async () => {
  const at = async (price: bigint) => {
    const client = { getGasPrice: async () => price, estimateGas: async () => 600_000n } as unknown as PublicClient;
    return parseTransaction((await deskChain(client, DESK).sign(SETTLER, { fn: 'expire', args: [`0x${'11'.repeat(32)}`] }, 0)).raw).gasPrice;
  };
  expect([await at(500_000_000_000n), await at(300_000_000n)]).toEqual([MAX_GAS_PRICE, 300_000_000n]);
});

it('the limit of an hour that is over does not hold a paid order in the next one', async () => {
  const b = await bench();
  b.chain.maxSettlesPerHour = 1;
  const [first, second] = [await b.reserved(), await b.reserved()];
  const nextHour = () => (b.chain.time = Math.ceil(b.chain.time / 3600) * 3600);
  nextHour();
  b.chain.time += 3590;
  pay(b, first);
  await b.ticks(6);
  const real = b.chain.dryRun.bind(b.chain);
  vi.spyOn(b.chain, 'dryRun').mockImplementation(async (from, call) => {
    const r = await real(from, call);
    if (r === 'RateLimited') nextHour(); // the hour turns between the two questions
    return r;
  });
  pay(b, second);
  await b.ticks(6);
  b.chain.time += 120;
  await b.ticks(6);
  expect(b.state(second)).toBe('SETTLED');
});

describe('a release that was given up and mined after all is shown', () => {
  /** Its settlement waits in the network when the server seems to lose the payment, so it is given up. */
  async function givenUp() {
    const t = await apiBench();
    const v = visitor();
    const { id } = t.create(v);
    await t.until(id, 'RESERVED');
    t.api.pay(id, v.secret);
    await t.until(id, 'PAID');
    t.chain.network = 'hold';
    t.mine(id);
    for (let i = 0; i < 20 && !t.db.openOutbox('settler'); i++) await t.go(1);
    t.zcash.serverLag = 5;
    await t.go(20);
    expect(t.db.openOutbox('settler')).toBeNull();
    t.zcash.serverLag = 0;
    return { t, v, id, tx: t.db.outbox('settler')[0]!.hash };
  }
  it('mined before the next one is signed', async () => {
    const { t, v, id, tx } = await givenUp();
    t.chain.network = 'ok';
    t.chain.mine();
    await t.go(40);
    expect(t.view(id, v)).toMatchObject({ state: 'SETTLED', settle: { final: true, tx } });
  });
  it.each(['before the next one is signed', 'instead of the next one'])('although a node that lags behind says the payment was not used: mined %s', async (when) => {
    const { t, v, id, tx } = await givenUp();
    const real = t.chain.paymentUsed.bind(t.chain);
    vi.spyOn(t.chain, 'paymentUsed').mockImplementation(async (n, final = false) => final && real(n, true));
    if (when.startsWith('instead')) {
      t.chain.network = 'drop';
      for (let i = 0; i < 20 && !t.db.openOutbox('settler'); i++) await t.go(1);
      expect(t.db.openOutbox('settler')).not.toBeNull();
    }
    t.chain.network = 'ok';
    t.chain.mine();
    await t.go(40);
    expect(t.view(id, v)).toMatchObject({ state: 'SETTLED', settle: { final: true, tx } });
  });
  it('mined instead of the next one, which was lost', async () => {
    const { t, v, id, tx } = await givenUp();
    t.chain.network = 'drop';
    for (let i = 0; i < 20 && !t.db.openOutbox('settler'); i++) await t.go(1);
    expect(t.db.openOutbox('settler')!.hash).not.toBe(tx);
    t.chain.mine();
    await t.go(40);
    expect(t.view(id, v)).toMatchObject({ state: 'SETTLED', settle: { final: true, tx } });
  });
});

describe('an own-wallet order seen without its secret', () => {
  type Seen = { view: RunView; status: unknown; again: unknown };
  /** What anybody can ask, with the names and hashes that differ from one bench to the next taken out. */
  const look = (t: ApiBench, id: string, after = 0): Seen => {
    const plain = (v: unknown) => JSON.parse(JSON.stringify(v).replace(/(0x)?[0-9a-f]{32,}/g, 'hash'));
    return plain({ view: t.view(id, null, after), status: t.status(), again: t.create(visitor({ mode: 'own' })).body });
  };
  /** Two desks at the same moments, each with four own-wallet orders. */
  async function pair() {
    const make = async () => {
      const t = await apiBench({ now: () => Date.now() }); // the clock of the bench that was made last
      const v = visitor({ mode: 'own', zatoshi: '20000' });
      const { id } = t.create(v);
      await t.until(id, 'RESERVED');
      // Later ones, so that the times in the status are about this order.
      t.zcash.tip += 5;
      await t.go(10);
      for (let i = 0; i < 3; i++) t.create(visitor({ mode: 'own' }));
      await t.go(30);
      return { t, v, id, q: t.view(id, v).signedQuote!.quote };
    };
    const at = async <T>(f: () => Promise<T>, time: number) => (vi.setSystemTime(time), f());
    const a = await make();
    const now = Date.now();
    const b = await make();
    expect(Date.now()).toBe(now);
    const both = async (n: number) => {
      const from = Date.now();
      await at(() => a.t.go(n), from);
      await at(() => b.t.go(n), from);
      return [look(a.t, a.id), look(b.t, b.id)] as const;
    };
    return { a, b, both };
  }
  it.each(['short', 'exact'] as const)('does not tell that a payment arrived (%s), was mined and confirmed, nor when: only its release does', async (what) => {
    const { a, b, both } = await pair();
    const same = async (n: number) => {
      const [x, y] = await both(n);
      expect(x).toEqual(y);
      return x;
    };
    const before = await same(1);
    const { txid: id } = a.t.zcash.add([{ memo: a.q.memo, zat: what === 'exact' ? 20_000 : 100 }], null);
    a.t.chain.network = 'hold';
    await same(3);
    if (what === 'exact') expect(a.t.state(a.id)).toBe('PAID');
    for (let i = 0; i < 4; i++) {
      if (i === 0) a.t.zcash.set(id, 'confirmed');
      else a.t.zcash.tip++;
      b.t.zcash.tip = a.t.zcash.tip;
      await same(3);
    }
    if (what === 'short') return expect(a.t.view(a.id, a.v).problem?.code).toBe('payment_short');
    expect(a.t.state(a.id)).toBe('SETTLING');
    expect(a.t.view(a.id, a.v).settle).toBeDefined();
    const last = await same(1);
    expect([last.view.state, last.view.seq]).toEqual(['RESERVED', before.view.seq]);
    a.t.chain.network = 'ok';
    a.t.chain.mine();
    await a.t.go(20);
    const open = a.t.view(a.id);
    expect(open).toMatchObject({ state: 'SETTLED', settle: { final: true } });
    expect(open.events.slice(-3).map((e) => e.code)).toEqual(['settle_sent', 'settle_final', 'done']);
    expect([open.payment, open.opening, open.releaseAt]).toEqual([undefined, undefined, undefined]);
    expect(open.seq).toBe(a.t.view(a.id, a.v).seq);
    // A page that was open all the time gets them too.
    expect(a.t.view(a.id, null, before.view.seq).events.map((e) => e.code)).toEqual(['settle_sent', 'settle_final', 'done']);
  });
  it('nor that it waits for the hourly limit', async () => {
    const { a, b, both } = await pair();
    a.t.chain.maxSettlesPerHour = 0;
    b.t.chain.maxSettlesPerHour = 0;
    a.t.zcash.add([{ memo: a.q.memo, zat: 20_000 }], a.t.zcash.tip + 1);
    b.t.zcash.tip = a.t.zcash.tip += 3;
    const [x, y] = await both(40);
    expect(a.t.state(a.id)).toBe('RELEASE_QUEUED');
    expect(x.view).toEqual(y.view);
  });
  it('nor that the token refuses its recipient, until its lock should be over', async () => {
    const { a, b, both } = await pair();
    a.t.chain.blocked.add(a.v.body.recipient.toLowerCase());
    a.t.zcash.add([{ memo: a.q.memo, zat: 20_000 }], a.t.zcash.tip + 1);
    b.t.zcash.tip = a.t.zcash.tip += 3;
    const [x, y] = await both(8);
    expect(a.t.view(a.id, a.v)).toMatchObject({ state: 'FAILED', problem: { code: 'recipient_blocked' } });
    expect(x.view).toEqual(y.view);
    a.t.skip(31 * 60_000);
    expect(a.t.view(a.id)).toMatchObject({ state: 'FAILED', problem: { code: 'recipient_blocked' } });
  });
});

const { evidence, answers } = unpack(readFileSync(join(import.meta.dirname, '../fixtures/verify-live.json'), 'utf8')) as { evidence: Record<string, any>; answers: never };
const verify = (e: unknown) => verifyEvidence(e as never, { client: replaying<PublicClient>(answers), server: replaying<ZcashServer>(answers), deployment: loadDeployment(LIVE_DEPLOYMENT) });

describe('the check of an evidence file', () => {
  it('names what it did not read of the short payment and of the assertions', async () => {
    const other = (await verify(evidence.e5)).notChecked.find((n) => n.id === 'other')?.why;
    for (const name of ['shortPayment.pool', 'shortPayment.index', 'the text beside the assertions']) expect(other).toContain(name);
  });
  it('a receipt with the payment of another order fails, also when all its fields agree', async () => {
    const { e1, e4 } = evidence;
    const { txid: id, pool, index, height, blockHash } = e1.payment;
    const r = await verify({
      schema: 'cipherramp/receipt/1', chainId: 97, desk: e4.desk, quote: e4.quote, signature: e4.signature, reserve: { tx: e4.reserve.tx, block: e4.reserve.block }, lock: e4.lock,
      payment: { txid: id, pool, index, height, blockHash }, opening: e1.opening, settle: { tx: e4.settle.tx, block: e4.settle.block, nullifier: e1.settle.nullifier },
      recipient: { balance: e4.recipient.balance, gasBalance: e4.recipient.gasBalance },
    });
    expect(r.checks.filter((c) => !c.ok).map((c) => c.id)).toEqual(['d']);
  });
});

describe('what chain 97 is asked', () => {
  const id: Hex = `0x${'22'.repeat(32)}`;
  it('a final block has 20 blocks on top, also when the node calls the newest one final', async () => {
    const asked: unknown[] = [];
    const client = { getBlock: async () => ({ number: 1000n }), getBlockNumber: async () => 1000n, readContract: async (q: { blockNumber?: bigint }) => (asked.push(q.blockNumber), { status: 1 }) } as unknown as PublicClient;
    await deskChain(client, DESK).order(id, true);
    await deskChain(client, DESK).paymentUsed(id, true);
    await deskChain(client, DESK).paymentUsed(id);
    expect(asked).toEqual([980n, 980n, undefined]);
  });
  it('a block list that cannot be read counts as blocked', async () => {
    const client = { readContract: async () => Promise.reject(new Error('no answer')) } as unknown as PublicClient;
    expect(await deskChain(client, DESK).isBlocked(OWNER.address)).toBe(true);
  });
});
