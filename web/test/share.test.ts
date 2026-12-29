// A private receipt: who gets a link, what it holds, and what a browser that opens it accepts.
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { privateKeyToAccount } from 'viem/accounts';
import type { Hex } from 'viem';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { random32 } from '@cipherramp/protocol/quote';
import { ZERO_HANDLE } from '@cipherramp/protocol/constants';
import type { Deps } from '../components/deps';
import { ReceiptPage } from '../components/receipt';
import { LiveSlip } from '../components/use-run';
import type { OnchainOrder, Receipt } from '../lib/chain';
import { DESK } from '../lib/config';
import { PATIENCE_MS } from '../lib/recorded';
import { EXAMPLE, recorded } from '../lib/recorded-run';
import type { RunSession } from '../lib/run-session';
import { fromHash, type Reading, readShared, receiptHash, receiptLink, type ShareDeps, type Shared } from '../lib/share';
import { mockWorld } from '../mock/client';
import { desk, settled, until } from './support/desk';
import { someAddress } from './support/world';

const made = (): Shared => ({ orderId: random32(), settleTx: random32(), key: random32() });

describe('the link', () => {
  it('brings back what was put in, and is made of characters that chat programs leave alone', () => {
    const s = made();
    const link = receiptLink('https://cipherramp.vercel.app', s);
    expect(link).toMatch(/^https:\/\/cipherramp\.vercel\.app\/receipt#1(\.[0-9a-f]{64}){3}$/);
    expect(fromHash(new URL(link).hash)).toEqual(s);
    expect(fromHash(new URL(link).hash.toUpperCase())).toEqual(s);
  });
  it('holds everything behind the "#", which a browser sends to no server', () => {
    const s = made();
    const u = new URL(receiptLink('https://x.test', s));
    expect(u.pathname + u.search).toBe('/receipt');
  });
  it('tells a damaged link from no link', () => {
    const h = receiptHash(made());
    for (const bad of [h.slice(0, -1), `${h}0`, h.replace('#1.', '#2.'), h.replace(/\.[0-9a-f]{64}$/, ''), `${h}.`, h.replace(/.$/, 'g'), '#1.']) expect(fromHash(bad), bad).toBe('broken');
    for (const none of ['', '#', '#main', '#trust', '#1']) expect(fromHash(none), none).toBe('none');
  });
});

/** One released order, as the chain and Zama answer for it. */
function order(change: Partial<OnchainOrder> = {}, receipt: Partial<Receipt> | null | 'silent' = {}, more: Partial<ShareDeps['chain']> = {}) {
  const s = made();
  const paid = random32();
  const o: OnchainOrder = {
    status: 'Settled', recipient: someAddress(), checker: privateKeyToAccount(s.key).address, expiry: 1, drip: 200n, quoteHash: random32(), locked: random32(), paid, asOf: 100n, ...change,
  };
  const asked: { key: Hex; handle: Hex; contract: string }[] = [];
  const d: ShareDeps = {
    chain: {
      order: async (id, final) => {
        expect([id, final]).toEqual([s.orderId, true]);
        return o;
      },
      receipt: async (tx) => {
        expect(tx).toBe(s.settleTx);
        if (receipt === 'silent') throw new Error('silent');
        return receipt && { ok: true, block: 90n, final: true, reserved: null, settled: { orderId: s.orderId, nullifier: random32() }, dripFailed: false, cost: 0n, transfers: [], ...receipt };
      },
      minedAt: async (b) => Number(b) * 1000,
      ...more,
    },
    open: async (key) => ({ decrypt: async (handle, contract) => (asked.push({ key, handle, contract }), 124_200n) }),
  };
  return { s, d, o, paid, asked };
}
async function read(s: Shared, d: ShareDeps): Promise<Reading[]> {
  const all: Reading[] = [];
  await readShared(s, d, (r) => all.push(r));
  return all;
}

describe('opening it', () => {
  it('shows the public side first, and then the amount that Zama decrypted from the order on chain', async () => {
    const { s, d, o, paid, asked } = order();
    const all = await read(s, d);
    const seen = { to: o.recipient, checker: o.checker, handle: paid, release: { block: 90n, at: 90_000, gas: 200n } };
    expect(all).toEqual([{ state: 'chain', seen: null }, { state: 'zama', seen }, { state: 'ok', seen, amount: 124_200n }]);
    expect(asked).toEqual([{ key: s.key, handle: paid, contract: DESK }]); // what was paid, not what was locked
  });
  it.each([
    ['another order’s key', { checker: someAddress() }, {}, 'the key in it belongs to another order'],
    ['no such order', { status: 'None' }, {}, 'the desk’s contract has no such order'],
    ['an expired order', { status: 'Expired' }, {}, 'this order ended without a release, so nobody received anything for it'],
    ['a transaction of another order', {}, { settled: { orderId: random32(), nullifier: random32() } }, 'the transaction in it did not release this order'],
    ['a transaction that released nothing', {}, { settled: null }, 'the transaction in it did not release this order'],
    ['a transaction of another order that is not final', {}, { final: false, settled: { orderId: random32(), nullifier: random32() } }, 'the transaction in it did not release this order'],
    ['a failed transaction', {}, { ok: false }, 'the transaction in it did not release this order'],
  ] as const)('refuses %s and asks Zama nothing', async (_, o, r, why) => {
    const { s, d, asked } = order(o, r);
    expect((await read(s, d)).at(-1)).toEqual({ state: 'wrong', seen: null, why });
    expect(asked).toEqual([]);
  });
  it('refuses 32 bytes that are no key', async () => {
    const { s, d } = order();
    expect((await read({ ...s, key: ZERO_HANDLE }, d)).at(-1)).toMatchObject({ state: 'wrong', why: 'the key in it is not a key' });
  });
  it.each([
    ['an order that is only locked', { status: 'Reserved' }, 'the order is not released yet'],
    ['a server without the paid amount', { paid: ZERO_HANDLE }, 'the order is not released yet'],
    ['a server behind the release', { asOf: 89n }, 'a public server of BNB Chain is behind'],
  ] as const)('does not call the link wrong for %s', async (_, o, why) => {
    const { s, d } = order(o);
    expect((await read(s, d)).at(-1)).toEqual({ state: 'unavailable', seen: null, why });
  });
  it.each([['no server shows it', null], ['no server answers', 'silent']] as const)('needs no receipt: %s', async (_, r) => {
    const { s, d } = order({}, r);
    expect((await read(s, d)).at(-1)).toMatchObject({ state: 'ok', amount: 124_200n, seen: { release: null } });
  });
  it('leaves the day out when no server says when the block was made, and says 0 for gas that was not sent', async () => {
    const { s, d } = order({}, { dripFailed: true }, { minedAt: async () => { throw new Error('silent'); } });
    expect((await read(s, d)).at(-1)).toMatchObject({ state: 'ok', seen: { release: { at: null, gas: 0n } } });
  });
  it('tells a refusal of Zama’s from its silence, and never makes a number of either', async () => {
    const { s, d } = order();
    const no = (e: Error): ShareDeps => ({ ...d, open: async () => ({ decrypt: async () => { throw e; } }) });
    expect((await read(s, no(Object.assign(new Error('x'), { name: 'NotEntitledError' })))).at(-1)).toMatchObject({ state: 'wrong', why: 'the key in it may not read this amount' });
    const silent = (await read(s, no(new Error('the relayer is down.')))).at(-1)!;
    expect(silent).toMatchObject({ state: 'unavailable', why: 'the relayer is down', seen: { release: { block: 90n } } }); // the public side stays
    expect(silent).not.toHaveProperty('amount');
  });
  describe('against silence', () => {
    afterEach(() => void vi.useRealTimers());
    it('ends after the same patience as the other checks, and takes no later answer', async () => {
      vi.useFakeTimers();
      const { s, d } = order();
      let answer = (_: bigint) => {};
      const all: Reading[] = [];
      const done = readShared(s, { ...d, open: async () => ({ decrypt: () => new Promise((yes) => (answer = yes)) }) }, (r) => all.push(r));
      await vi.advanceTimersByTimeAsync(PATIENCE_MS + 1);
      await done;
      expect(all.at(-1)).toMatchObject({ state: 'unavailable', why: 'no answer within 120 s' });
      const n = all.length;
      answer(1n);
      await vi.advanceTimersByTimeAsync(10);
      expect(all.length).toBe(n);
    });
    it('takes no late answer of the chain either', async () => {
      vi.useFakeTimers();
      const { s, d, o } = order();
      const all: Reading[] = [];
      const late = async () => (await new Promise((r) => setTimeout(r, PATIENCE_MS + 5_000)), o);
      const done = readShared(s, { ...d, chain: { ...d.chain, order: late } }, (r) => all.push(r));
      await vi.advanceTimersByTimeAsync(PATIENCE_MS + 10_000);
      await done;
      expect(all.map((r) => r.state)).toEqual(['chain', 'unavailable']);
    });
  });
});

const BUTTON = 'Make a private receipt link';
const slip = (session: RunSession) =>
  renderToStaticMarkup(createElement(LiveSlip, { session, run: session.snapshot(), deps: { mock: true, speed: 40, openReader: async () => { throw new Error('not asked'); } } as unknown as Deps, onAgain: () => {} }));
describe('who can make one', () => {
  it.each([false, true])('the browser of a finished order, and another browser reads the same amount with it (own order: %s)', async (own) => {
    const d = desk('happy');
    const s = d.open();
    const early: unknown[] = [];
    s.subscribe(() => s.snapshot().arrival.state !== 'ok' && early.push(s.shared()));
    await s.start(own ? { recipient: someAddress(), zatoshi: 50_000n } : undefined);
    const x = await until(s, settled);
    expect(early.length).toBeGreaterThan(3);
    expect(early.every((y) => y === null)).toBe(true); // not before this browser has read what was paid
    const shared = s.shared()!;
    const saved = JSON.parse([...d.store.values()][0]!) as Record<string, string | null>;
    expect(shared).toEqual({ orderId: x.signed!.quote.orderId, settleTx: x.view!.settle!.tx, key: saved.checkerKey });
    // Neither the key of the address nor the secret of the run is in the link.
    for (const k of [saved.recipientKey, saved.runSecret]) if (k) expect(receiptHash(shared)).not.toContain(k.slice(2));

    const before = d.sent.length;
    const w = mockWorld(d.fetcher);
    const last = (await read(fromHash(receiptHash(shared)) as Shared, { chain: w.chain, open: w.openReader })).at(-1);
    expect(last).toMatchObject({ state: 'ok', amount: x.signed!.quote.payout, seen: { to: x.signed!.quote.recipient, release: { gas: x.signed!.quote.drip } } });
    const asked = d.sent.slice(before);
    expect(asked.every((y) => y.url.startsWith('/api/mock/'))).toBe(true); // the chain and Zama, never the desk
    expect(JSON.stringify(asked)).not.toContain(shared.key.slice(2));

    // A link holds one order: with the key of another one it opens nothing.
    const other = (await read({ ...shared, key: random32() }, { chain: w.chain, open: w.openReader })).at(-1);
    expect(other).toMatchObject({ state: 'wrong' });

    const stranger = d.open({ storage: null });
    stranger.watch(x.view!.runId);
    await until(stranger, (y) => y.view?.settle?.final === true);
    expect(stranger.shared()).toBeNull();
    stranger.close();
    s.reset();
    expect(s.shared()).toBeNull();
  });
  it('nobody while the released amount is not the quoted one', async () => {
    const s = desk('short-release').open();
    await s.start();
    await until(s, (y) => y.arrival.state === 'refused');
    expect(s.shared()).toBeNull();
    expect(slip(s)).not.toContain(BUTTON);
  });
  it('the slip has the button for its owner alone', async () => {
    const d = desk('happy');
    const s = d.open();
    await s.start();
    const x = await until(s, settled);
    expect(slip(s)).toContain(BUTTON);
    const stranger = d.open({ storage: null });
    stranger.watch(x.view!.runId);
    await until(stranger, (y) => y.view?.state === 'SETTLED');
    expect(slip(stranger)).toContain('data-block="Receipt"');
    expect(slip(stranger)).not.toContain(BUTTON);
    stranger.close();
  });
});

describe('the example', () => {
  it('is the recorded order with the key that is public on purpose', () => {
    expect(fromHash(EXAMPLE)).toEqual({ orderId: recorded.quote.orderId, settleTx: recorded.settle.tx, key: recorded.publicOnPurpose.demoCheckerKey });
  });
  it('opens with the answers of the recorded run', async () => {
    const r = recorded;
    const d: ShareDeps = {
      chain: {
        order: async () => ({ status: 'Settled', recipient: r.quote.recipient, checker: r.quote.checker, expiry: r.quote.expiry, drip: BigInt(r.quote.drip), quoteHash: ZERO_HANDLE, locked: r.lock.handle, paid: r.paid.handle }) as OnchainOrder,
        receipt: async () => ({ ok: true, block: BigInt(r.settle.block), final: true, reserved: null, settled: { orderId: r.quote.orderId as Hex, nullifier: r.settle.nullifier }, dripFailed: false, cost: 0n, transfers: [] }),
        minedAt: async () => 1,
      },
      open: async () => ({ decrypt: async (h) => (h === r.paid.handle ? BigInt(r.paid.value) : 0n) }),
    };
    expect((await read(fromHash(EXAMPLE) as Shared, d)).at(-1)).toMatchObject({ state: 'ok', amount: BigInt(r.paid.value) });
  });
});

it('the page says what a receipt does not show, before anything is read', () => {
  const html = renderToStaticMarkup(createElement(ReceiptPage));
  for (const t of ['Not who paid.', 'Not the Zcash payment.', 'It cannot be taken back.', '621 dollars per ZEC']) expect(html).toContain(t);
  expect(readFileSync(new URL('../components/receipt.tsx', import.meta.url), 'utf8')).not.toMatch(/console\.|localStorage|sessionStorage/);
});
