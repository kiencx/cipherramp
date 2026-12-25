// Sending: DESIGN section 9.4. One open transaction per role, higher gas prices for a stuck one, and what an RPC node
// that lags behind may make us believe.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseTransaction } from 'viem';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_GAS_PRICE } from '../../src/bsc/chain.ts';
import { DeskDb } from '../../src/desk/db.ts';
import { MAX_REPLACEMENTS, Outbox } from '../../src/desk/outbox.ts';
import { bench, type Bench } from '../support/bench.ts';
import { RESERVER, SETTLER, txid } from '../support/fakes.ts';

const dir = mkdtempSync(join(tmpdir(), 'cipherramp-outbox-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'] }));
afterEach(() => void vi.useRealTimers());
const pass = (seconds: number) => void vi.setSystemTime(Date.now() + seconds * 1000);

/** A paid order whose settlement was sent but is not mined. */
async function stuckSettle(b: Bench) {
  const q = await b.reserved();
  b.zcash.add([{ memo: q.memo }], b.zcash.tip + 1);
  b.chain.minPrice = b.chain.price + 1n;
  await b.blocks(3);
  expect(b.state(q)).toBe('SETTLE_SENT');
  return q;
}
const priceOf = (raw: `0x${string}`) => parseTransaction(raw).gasPrice!;

it('a turn goes to the one with the earliest limit, then to the first that came; one that fails holds up nobody', async () => {
  const b = await bench();
  const box = new Outbox({ db: b.db, chain: b.chain, role: 'settler', account: SETTLER });
  const order: string[] = [];
  let free = () => {};
  const job = (name: string) => async () => void order.push(name);
  const all = [
    box.inTurn(() => new Promise<void>((r) => (free = r))), box.inTurn(job('last'), Infinity), box.inTurn(job('b'), 200), box.inTurn(async () => Promise.reject(new Error('no')), 50),
    box.inTurn(job('a'), 100), box.inTurn(job('c'), 200),
    box.inTurn(() => { throw new Error('at once'); }, 60),
  ].map((p) => p.then(() => 'ok', (e: Error) => e.message));
  free();
  expect(await Promise.all(all)).toEqual(['ok', 'ok', 'ok', 'no', 'ok', 'ok', 'at once']);
  expect(order).toEqual(['a', 'b', 'c', 'last']);
});
describe('a transaction that is not mined', () => {
  it('is replaced by the same call with the same nonce at a higher price, and the mined hash is recorded', async () => {
    const b = await bench();
    const q = await stuckSettle(b);
    const first = b.db.openOutbox('settler')!;
    pass(40);
    await b.ticks(3);
    expect(b.db.openOutbox('settler')).toEqual(first); // too early
    pass(10);
    await b.ticks();
    const row = b.db.outbox('settler')[0]!;
    expect([b.state(q), row.state]).toEqual(['SETTLED', 'done']);
    expect(row.hash).not.toBe(first.hash);
    expect(b.db.settlement(q.orderId)!.txHash).toBe(row.hash);
    const [before, after] = [parseTransaction(first.raw), parseTransaction(row.raw)];
    for (const k of ['to', 'data', 'nonce', 'gas', 'chainId', 'type'] as const) expect(after[k]).toEqual(before[k]);
    expect(after.gasPrice! * 100n).toBeGreaterThanOrEqual(before.gasPrice! * 110n); // less is refused by every node
    expect(b.chain.settles()).toHaveLength(1);
  });

  it('follows the price the network asks for', async () => {
    const b = await bench();
    const q = await b.quoted();
    b.chain.minPrice = 4n * b.chain.price;
    const reserving = b.quotes.reserve(q.orderId);
    while (!b.chain.broadcasts.length) await new Promise((r) => setTimeout(r, 0));
    b.chain.price *= 4n;
    pass(50);
    expect(await reserving).toBe('RESERVED');
    const row = b.db.outbox('reserver')[0]!;
    expect([priceOf(row.raw), b.db.order(q.orderId)!.reserveTx]).toEqual([b.chain.price, row.hash]);
  });

  it('is replaced a limited number of times up to a limited price; then a person is told, once', async () => {
    for (const minPrice of [MAX_GAS_PRICE + 1n, 5n * MAX_GAS_PRICE]) {
      const b = await bench();
      await stuckSettle(b);
      b.chain.minPrice = minPrice;
      if (minPrice > 2n * MAX_GAS_PRICE) b.chain.price = 2n * MAX_GAS_PRICE; // the network asks for more than we pay
      const hashes = new Set<string>();
      for (let i = 0; i < 12; i++) {
        pass(50);
        await b.ticks(2);
        const { raw, hash } = b.db.openOutbox('settler')!;
        hashes.add(hash);
        expect(priceOf(raw)).toBeLessThanOrEqual(MAX_GAS_PRICE);
      }
      expect(hashes.size).toBeLessThanOrEqual(MAX_REPLACEMENTS);
      expect(b.db.alarms()).toMatchObject([{ text: expect.stringContaining('stuck') }]);
      b.chain.minPrice = 0n;
      b.chain.mine();
      await b.ticks();
      expect(b.chain.settles()).toHaveLength(1);
    }
  });

  it('does not send a replacement that every node would refuse as too small a step', async () => {
    const b = await bench();
    b.chain.price = (MAX_GAS_PRICE * 95n) / 100n;
    await stuckSettle(b);
    const { raw } = b.db.openOutbox('settler')!;
    pass(50);
    await b.ticks(3);
    expect(b.db.openOutbox('settler')!.raw).toBe(raw);
    expect(b.db.alarms()).toMatchObject([{ text: expect.stringContaining('stuck') }]);
  });

  it('counts when the older one is mined after all', async () => {
    const b = await bench();
    const q = await stuckSettle(b);
    const first = b.db.openOutbox('settler')!;
    // The replacement is stored, its broadcast is lost, and the producers take the first one.
    const broadcast = b.chain.broadcast.bind(b.chain);
    b.chain.broadcast = async (raw) => {
      if (raw !== first.raw) throw new Error('connection reset');
      return broadcast(raw);
    };
    pass(50);
    await b.ticks(1);
    expect(b.db.openOutbox('settler')!.hash).not.toBe(first.hash);
    b.chain.minPrice = 0n;
    b.chain.mine();
    await b.ticks();
    expect(b.state(q)).toBe('SETTLED');
    expect(b.db.outbox('settler')).toMatchObject([{ state: 'done', hash: first.hash, raw: first.raw, note: null }]);
    expect(b.db.settlement(q.orderId)!.txHash).toBe(first.hash);
  });

  it('gives every price its 45 seconds, counted from the last replacement and not from the first transaction', async () => {
    const b = await bench();
    await stuckSettle(b);
    b.chain.minPrice = 100n * MAX_GAS_PRICE;
    const row = () => b.db.openOutbox('settler')!;
    let last = row().hash;
    for (let i = 0; i < 3; i++) {
      pass(44);
      await b.ticks(3);
      expect(row().hash, `replacement ${i} came early`).toBe(last);
      pass(1);
      await b.ticks(3); // one more, not three
      expect(b.db.replaced(row().id)).toHaveLength(i + 1);
      expect(b.db.replaced(row().id)[0]!.hash).toBe(last);
      last = row().hash;
    }
  });

  it('a new process first sends what is stored, and only then thinks of a higher price', async () => {
    const b = await bench();
    await stuckSettle(b);
    const { hash } = b.db.openOutbox('settler')!;
    pass(3600);
    const sent = b.chain.broadcasts.length;
    const w = await b.newWatcher();
    await w.tick();
    expect(b.db.openOutbox('settler')!.hash).toBe(hash);
    expect(b.chain.broadcasts.slice(sent)).toEqual([hash]);
    expect(b.db.alarms()).toEqual([]); // nothing is wrong with it yet
    await w.tick();
    expect(b.db.openOutbox('settler')!.hash).not.toBe(hash);
  });

  it('H2: a reservation the network took and then lost is sent again dearer within a minute, and the next one follows', async () => {
    const b = await bench();
    const [first, second] = [await b.quoted(), await b.quoted()];
    const broadcast = b.chain.broadcast.bind(b.chain);
    let dropped = 0;
    b.chain.broadcast = async (raw) => {
      if (dropped++ > 0) return broadcast(raw); // the first one vanishes without a word
    };
    const began = Date.now();
    const all = Promise.all([b.quotes.reserve(first.orderId), b.quotes.reserve(second.orderId)]);
    const clock = setInterval(() => pass(1), 1);
    expect(await all).toEqual(['RESERVED', 'RESERVED']);
    clearInterval(clock);
    expect(Date.now() - began).toBeLessThan(60_000);
    expect(b.chain.mined.map((t) => [t.fn, t.ok])).toEqual([['reserve', true], ['reserve', true]]);
  });

  it('is not replaced when the settlement must not go out any more', async () => {
    const b = await bench();
    const q = await stuckSettle(b);
    const id = b.db.payments()[0]!.txid;
    b.zcash.serverHeight.set(id, null);
    const sent = b.chain.broadcasts.length;
    pass(50);
    await b.ticks(2);
    expect(b.db.outbox('settler').map((r) => r.state)).toEqual(['abandoned']);
    expect(b.chain.broadcasts).toHaveLength(sent);
    expect(b.state(q)).not.toBe('SETTLE_SENT');
  });

  it('is not replaced while the network does not even take it', async () => {
    const b = await bench();
    const q = await b.reserved();
    b.zcash.add([{ memo: q.memo }], b.zcash.tip + 1);
    b.chain.network = 'drop';
    await b.blocks(3);
    const { hash } = b.db.openOutbox('settler')!;
    for (let i = 0; i < 10; i++) {
      pass(50);
      await b.ticks(1);
    }
    expect(b.db.openOutbox('settler')!.hash).toBe(hash);
    expect(b.db.alarms()).toMatchObject([{ text: expect.stringContaining('not accepted by the network') }]);
    b.chain.network = 'ok';
    await b.ticks();
    expect(b.state(q)).toBe('SETTLED');
  });

  it.each(['db:replace-settle', 'broadcast'])('killed right after %s: the next process goes on with the replacement', async (at) => {
    const path = join(dir, `${at.replace(':', '-')}.db`);
    let armed = false;
    const onStep = (label: string) => {
      if (armed && label === at) throw new Error('killed');
    };
    const b = await bench(path, { onStep });
    const q = await stuckSettle(b);
    const first = b.db.openOutbox('settler')!;
    const db = new DeskDb(path, onStep);
    const dying = await b.newWatcher(db);
    await dying.tick(); // it knows now that the network has the first one
    armed = true;
    pass(50);
    await expect(dying.tick()).rejects.toThrow('killed');
    armed = false;
    db.close();
    await b.restart();
    b.chain.minPrice = b.chain.price + 2n;
    await b.ticks();
    expect(b.state(q)).toBe('SETTLED');
    expect(b.db.outbox('settler')).toHaveLength(1);
    expect(b.db.outbox('settler')[0]!.hash).not.toBe(first.hash);
    expect(b.chain.settles()).toHaveLength(1);
  });
});

describe('an RPC node that lags behind', () => {
  it('a nonce that looks used, without a receipt, decides nothing until a final block says so too', async () => {
    const b = await bench(':memory:', { lostAfterMs: 30_000 });
    const q = await b.reserved();
    b.zcash.add([{ memo: q.memo }], b.zcash.tip + 1);
    b.chain.finality = 1000n; // the effect is not final either
    const receipt = b.chain.receipt.bind(b.chain);
    b.chain.receipt = async () => null; // that node lags behind, for as long as it likes
    await b.blocks(3);
    for (let i = 0; i < 20; i++) {
      pass(30);
      await b.ticks(3);
      expect(b.state(q)).toBe('SETTLE_SENT');
    }
    b.chain.receipt = receipt;
    b.chain.finality = 0n;
    await b.ticks();
    expect(b.state(q)).toBe('SETTLED');
    expect(b.db.outbox('settler').map((r) => r.state)).toEqual(['done']);
  });

  it('a nonce used by another transaction is believed after a while, once that is final', async () => {
    const b = await bench(':memory:', { lostAfterMs: 30_000 });
    const q = await b.reserved();
    b.zcash.add([{ memo: q.memo }], b.zcash.tip + 1);
    b.chain.network = 'drop';
    await b.blocks(3);
    b.chain.network = 'ok';
    await b.chain.broadcast((await b.chain.sign(SETTLER, { fn: 'expire', args: [`0x${txid(8)}`] }, 0)).raw);
    b.chain.finality = 100_000n;
    for (let i = 0; i < 5; i++) {
      pass(31);
      await b.ticks(2);
      expect(b.state(q)).toBe('SETTLE_SENT');
    }
    b.chain.finality = 0n;
    const b2 = await b.newWatcher(); // a new process starts to count again
    await b2.tick();
    pass(29);
    await b2.tick();
    expect(b.db.outbox('settler').map((r) => r.state)).toEqual(['signed']);
    pass(1);
    await b2.tick();
    await b.ticks();
    expect(b.state(q)).toBe('SETTLED');
    expect(b.db.outbox('settler').map((r) => [r.nonce, r.state])).toEqual([[0, 'failed'], [1, 'done']]);
  });

  it('what one final block says counts, not two answers from different blocks', async () => {
    const b = await bench();
    const q = await b.quoted();
    const outbox = new Outbox({ db: b.db, chain: b.chain, role: 'reserver', account: RESERVER, rebroadcastMs: 0, lostAfterMs: 0 });
    const { handle, proof } = await b.chain.encrypt(q.payout);
    await outbox.send(q.orderId, { fn: 'reserve', args: [q.orderId, q.recipient, q.checker, q.expiry, q.drip, handle, handle, proof] }, () => {});
    b.chain.receipt = async () => null;
    const order = b.chain.order.bind(b.chain);
    let behind = 1;
    b.chain.order = async (id, final) => (behind-- > 0 ? order(`0x${txid(99)}`, final) : order(id, final)); // read a moment too early
    expect(await outbox.advance()).toEqual({ kind: 'waiting' });
    expect(await outbox.advance()).toMatchObject({ kind: 'done', byUs: false });
  });

  it('a nonce count that is too low does not make it use a nonce twice', async () => {
    const b = await bench();
    await b.reserved();
    b.chain.minedNonce = async () => 0;
    const q = await b.quoted();
    expect(await b.quotes.reserve(q.orderId)).toBe('RESERVED');
    expect(b.db.outbox('reserver').map((r) => r.nonce)).toEqual([0, 1]);
  });

  it('the nonce of a transaction whose effect somebody else had is not counted as used', async () => {
    const b = await bench();
    const { orderId } = await b.quoted();
    const add = (nonce: number, state: 'done' | 'failed' | 'abandoned', note: string | null) => {
      b.db.addOutbox({ role: 'settler', orderId, action: 'settle', nonce, raw: '0x01', hash: `0x${txid(nonce)}` });
      b.db.closeOutbox(b.db.openOutbox('settler')!, state, note);
    };
    expect(b.db.nonceAfterOurs('settler')).toBe(0);
    add(4, 'done', null);
    expect(b.db.nonceAfterOurs('settler')).toBe(5);
    add(5, 'done', 'effect was already on chain'); // ours may never have been mined
    add(6, 'abandoned', 'parked');
    expect(b.db.nonceAfterOurs('settler')).toBe(5);
    add(5, 'failed', 'reverted');
    expect(b.db.nonceAfterOurs('settler')).toBe(6);
    expect(b.db.nonceAfterOurs('reserver')).toBe(0);
  });

  it.each(['Reserved', 'Settled', 'Expired'] as const)('a reservation without a receipt is done when the order is %s', async (status) => {
    const b = await bench();
    const q = await b.quoted();
    b.chain.receipt = async () => null; // pruned
    const outbox = new Outbox({ db: b.db, chain: b.chain, role: 'reserver', account: RESERVER, rebroadcastMs: 0 });
    const { handle, proof } = await b.chain.encrypt(q.payout);
    await outbox.send(q.orderId, { fn: 'reserve', args: [q.orderId, q.recipient, q.checker, q.expiry, q.drip, handle, handle, proof] }, () => {});
    b.chain.patchOrder(q.orderId, { status });
    expect(await outbox.advance()).toMatchObject({ kind: 'done', byUs: false });
  });

  it('an order somebody else settled for another note is taken as settled, for a note we cannot name', async () => {
    const b = await bench();
    const q = await b.reserved();
    b.zcash.add([{ memo: q.memo }], b.zcash.tip + 1);
    b.chain.network = 'drop';
    await b.blocks(3);
    expect(b.state(q)).toBe('SETTLE_SENT');
    b.chain.network = 'ok';
    await b.chain.broadcast((await b.chain.sign(SETTLER, { fn: 'settle', args: [q.orderId, `0x${txid(77)}`] }, 0)).raw);
    await b.ticks();
    expect(b.state(q)).toBe('SETTLED');
    expect(b.db.settlement(q.orderId)).toMatchObject({ note: null, nullifier: null, onChain: true });
    expect(b.db.outbox('settler')).toMatchObject([{ state: 'done', note: 'effect was already on chain' }]);
    expect(b.db.alarms()).toMatchObject([{ text: expect.stringContaining('cannot name') }]);
    expect(b.classes()).toEqual(['DUPLICATE']);
  });
});
