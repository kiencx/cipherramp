// Orders of /pay and "Pay with it", against the mock desk.
import { type Address, getAddress, type Hex, keccak256, parseTransaction, type PublicClient } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { addressError } from '../components/pay';
import { HandedContext } from '../components/noir';
import { PaymentRequest } from '../components/request';
import { makeApi } from '../lib/api';
import { DESK, ONWARD, TOKEN } from '../lib/config';
import { ALREADY_SPENT, priceFor, senderOf, TOO_LITTLE_GAS } from '../lib/fhe';
import type { Snapshot } from '../lib/run-session';
import { fromSession, noticeFor, onwardWords, payWindow, receiptOf } from '../lib/slip';
import { base64url, ownAmountError, ownPayout, parseZec, paymentUri, zingoCommand } from '../lib/zip321';
import { mockWorld } from '../mock/client';
import type { Scenario } from '../mock/scenarios';
import { ZERO_HANDLE } from '@cipherramp/protocol/constants';
import { desk, settled, until } from './support/desk';
import { someAddress } from './support/world';

const STALE = 60_000;
const start = async (scenario: Scenario, recipient: Address = someAddress(), speed = 40) => {
  const d = desk(scenario, { speed });
  const s = d.open();
  await s.start({ recipient, zatoshi: 50_000n });
  return { d, s, recipient };
};
const asks = (x: Snapshot) => fromSession(x, STALE).request?.state === 'open';

it.each(['an older block', 'a handle of zero'])('the receipt of a server that is behind (%s) is asked for again, not refused', async (what) => {
  const d = desk('happy');
  const w = mockWorld(d.fetcher);
  let old = 0;
  const s = d.open({ chain: { ...w.chain, order: async (id, final) => {
    const o = await w.chain.order(id, final);
    if (o.status !== 'Settled' || old++ >= 2) return o;
    return what === 'an older block' ? { ...o, paid: `0x${'9'.repeat(64)}` as Hex, asOf: 1n } : { ...o, paid: ZERO_HANDLE };
  } }, openReader: async (key) => {
    const x = await w.openReader(key);
    return { decrypt: async (h, c) => (h === `0x${'9'.repeat(64)}` ? 1n : x.decrypt(h, c)) }; // what that older block says is wrong
  } });
  const states = new Set<string>();
  s.subscribe(() => states.add(s.snapshot().arrival.state));
  await s.start({ recipient: someAddress(), zatoshi: 50_000n });
  const x = await until(s, (y) => ['ok', 'refused', 'unavailable'].includes(y.arrival.state));
  expect(x.arrival).toMatchObject({ state: 'ok', value: x.signed!.quote.payout });
  expect(old).toBeGreaterThan(2);
  expect(states.has('refused')).toBe(false);
});

describe.concurrent('an order the visitor pays', () => {
  it('shows the request only after the lock is read, never asks our payer, and ends with the receipt', async () => {
    const { d, s, recipient } = await start('happy');
    let early = false;
    let balance = false; // this page has no key for that address, so no answer may speak of its balance
    s.subscribe(() => (balance ||= fromSession(s.snapshot(), STALE).arrival?.what === 'balance'));
    s.subscribe(() => (early ||= Boolean(fromSession(s.snapshot(), STALE).request) && s.snapshot().lock.value === null));
    const x = await until(s, asks);
    const q = x.signed!.quote;
    expect(fromSession(x, STALE).request).toMatchObject({ payTo: q.payTo, memo: q.memo, zatoshi: 50_000n, payByHeight: q.payByHeight });
    expect(q.recipient).toBe(recipient);
    const y = await until(s, settled);
    expect(early).toBe(false);
    expect(balance).toBe(false);
    expect(d.pays()).toBe(0);
    expect(y.arrival.value).toBe(q.payout);
    expect(fromSession(y, STALE)).toMatchObject({ visitorPays: true, over: true, arrival: { what: 'receipt' } });
    expect(fromSession(y, STALE).request).toBeUndefined();
    expect(fromSession(y, STALE).onward).toBeUndefined();
    expect(noticeFor(y, s.now())).toBeNull();
    const saved = JSON.parse([...d.store.values()][0]!);
    expect(saved.recipientKey).toBeNull();
    const receipt = JSON.stringify(receiptOf(y, true), (_, v) => (typeof v === 'bigint' ? String(v) : v));
    for (const k of ['checkerKey', 'runSecret']) expect(receipt).not.toContain(saved[k].slice(2));
  });
  it('is found again after a reload, with the same quote', async () => {
    const { d, s } = await start('own-unpaid');
    const x = await until(s, asks);
    s.close();
    const again = d.open();
    expect(await again.resume()).toBe(true);
    const y = await until(again, asks);
    expect(y.signed).toEqual(x.signed);
    again.close();
  });
  it('is not asked for any more when the window closes, and says so when it is over', async () => {
    const { s } = await start('own-unpaid', undefined, 60); // half an hour of the desk's time
    await until(s, asks);
    await until(s, (y) => fromSession(y, STALE).request?.state === 'over', 45_000);
    const x = await until(s, (y) => y.view?.state === 'EXPIRED', 60_000);
    expect(fromSession(x, STALE).request).toBeUndefined();
    expect(noticeFor(x, s.now())!.text).toMatch(/^This order is over: .* not refunded automatically\.$/);
  }, 90_000);
  it('too little: says what is true, offers no second payment by itself, and stops naming one when time is short', async () => {
    const { s, d } = await start('own-short');
    const x = await until(s, (y) => Boolean(y.view?.received));
    s.close();
    expect(x.view).toMatchObject({ state: 'RESERVED', problem: { code: 'payment_short' } });
    const m = fromSession(x, STALE);
    expect(m.received).toEqual([{ zatoshi: 49_000n, txid: x.view!.received![0]!.txid, code: 'payment_short' }]);
    expect(m.request).toMatchObject({ state: 'open', again: true });
    const says = (y: Snapshot) => noticeFor(y, s.now(), STALE)!;
    expect(says(x)).toMatchObject({ end: false });
    expect(says(x).text).toContain('A payment of 0.00049 test ZEC arrived; the quote asks for 0.0005. It cannot release this order, and it is not refunded automatically.');
    expect(says(x).text).toContain(`with the same memo, mined up to block 4,772,346, would still release it. You do not have to pay again.`);
    const late = { ...x, tip: { ...x.tip!, height: x.signed!.quote.payByHeight - 3 } };
    for (const y of [late, { ...x, tip: null }, { ...x, lost: true }]) {
      expect(says(y).text).toMatch(/Do not pay this order again/);
      expect(says(y).text).not.toContain('would still release');
      expect(fromSession(y, STALE).request!.state).not.toBe('open');
    }
    const other = d.open();
    other.watch(x.view!.runId);
    const z = await until(other, (y) => y.view !== null);
    other.close();
    expect(z.view).toMatchObject({ state: 'RESERVED' });
    expect([z.view!.received, z.view!.problem]).toEqual([undefined, undefined]);
    expect(fromSession(z).received).toBeUndefined();
  });
  it('too little, then the full amount: released', async () => {
    const { s } = await start('own-short-exact');
    await until(s, (y) => Boolean(y.view?.received));
    const x = await until(s, settled);
    expect(noticeFor(x, s.now())).toBeNull();
    expect(fromSession(x, STALE)).toMatchObject({ over: true, received: [{ code: 'payment_short' }] });
  });
  it('too late: nothing can release it any more', async () => {
    const { s } = await start('own-late');
    const x = await until(s, (y) => Boolean(y.view?.received));
    expect(noticeFor(x, s.now(), STALE)!.text).toMatch(/^Your payment was mined after the last allowed block\. .* No other payment can release it any more\. Do not pay this order again\.$/);
    expect(fromSession(x, STALE).request).toMatchObject({ state: 'over', again: true });
    const y = await until(s, (z) => z.view?.state === 'EXPIRED', 60_000);
    expect(noticeFor(y, s.now(), STALE)!.text).toMatch(/^This order is over\. What arrived for it could not release it/);
  }, 70_000);
  it('is told to wait while the desk is blind, and not that it has paid', async () => {
    const { s } = await start('own-unpaid');
    const x = await until(s, asks);
    s.close();
    const blind = { ...x, view: { ...x.view!, problem: { code: 'zcash_unreachable' as const, text: '' } } };
    expect(payWindow(blind, STALE, x.tip!.local)).toMatchObject({ state: 'desk-blind', again: false });
    expect(noticeFor(blind, s.now(), STALE)!.text).toMatch(/^The desk cannot see new Zcash blocks right now\. Do not pay until it can\./);
  });
  describe('when a payment is seen that is in no block', () => {
    /** The words of the request, and whether what it takes to pay is in it: `folded` behind a line to open. */
    const words = (x: Snapshot, at = x.tip!.local, handed: Snapshot['handed'] = null) => {
      const w = payWindow(x, STALE, at)!;
      const q = x.signed!.quote;
      const html = renderToStaticMarkup(createElement(HandedContext.Provider, { value: { handed, hand: () => true, answered: () => {} } },
        createElement(PaymentRequest, { request: { ...w, payTo: q.payTo, zatoshi: q.zatoshi, memo: q.memo, payByHeight: q.payByHeight }, until: null })));
      const [before, inside = ''] = html.split('<details>');
      return { w, text: html.replace(/<[^>]*>/g, ' ').replace(/ +/g, ' '), request: before!.includes(q.memo) ? 'open' : inside.includes(q.memo) ? 'folded' : 'none' };
    };
    const seen = (x: Snapshot): Snapshot => ({ ...x, view: { ...x.view!, state: 'PAID', payment: { txid: 'ab'.repeat(32), pool: 'ironwood', index: 0, height: null, blockHash: null, confirmations: 0 } } });

    it('somebody else’s, from before the browser had checked the lock: the request can still be reached, and time runs on until it is over', async () => {
      const { s } = await start('own-stranger', undefined, 60);
      const states = new Set<string>();
      s.subscribe(() => s.snapshot().accepted && states.add(s.snapshot().view!.state));
      const x = await until(s, asks);
      expect([...states]).toEqual(['PAID']);
      expect(words(x)).toMatchObject({ request: 'folded', w: { state: 'open', seen: x.view!.payment!.txid } });
      expect(words(x).text).toContain('If you have paid, or approved a payment in your wallet, do not pay again.');
      expect(words(x).text).toContain('If you have not paid, somebody else sent it.');
      expect(noticeFor(x, s.now(), STALE)).toBeNull();
      const y = await until(s, (z) => fromSession(z, STALE).request?.state === 'over', 45_000);
      expect(y.tip!.height).toBeGreaterThan(x.tip!.height);
      expect(words(y).request).toBe('none');
      expect(words(y).text).toContain('Do not pay now. Too little time is left for another payment');
      const z = await until(s, (v) => v.view?.state === 'EXPIRED', 60_000);
      expect(noticeFor(z, s.now(), STALE)!.text).toMatch(/^This order is over: the desk saw no payment for it in a block in time/);
    }, 120_000);
    it('the request goes away with its first block', async () => {
      const { s } = await start('happy');
      const kinds: string[] = [];
      s.subscribe(() => {
        const y = s.snapshot();
        const r = fromSession(y, STALE).request;
        const kind = `${y.view?.payment ? (y.view.payment.height === null ? 'seen' : 'mined') : 'none'} ${r ? (r.seen ? 'folded' : 'shown') : 'gone'}`;
        if (y.accepted && y.tip && kind !== kinds.at(-1)) kinds.push(kind);
      });
      await until(s, settled);
      expect(kinds).toEqual(['none shown', 'seen folded', 'mined gone']);
    });
    it('is not offered when it must not be paid now, whoever sent that payment', async () => {
      const { s } = await start('own-unpaid');
      const x = seen(await until(s, asks));
      s.close();
      const at = x.tip!.local;
      expect(words(x).request).toBe('folded');
      const blind = { ...x, view: { ...x.view!, problem: { code: 'zcash_unreachable' as const, text: '' } } };
      for (const y of [blind, { ...x, lost: true }, { ...x, tip: { ...x.tip!, height: x.signed!.quote.payByHeight - 3 } }]) {
        const r = words(y, at);
        expect([r.request, r.w.seen]).toEqual(['none', 'ab'.repeat(32)]);
        expect(r.text).toMatch(/do not pay again\..*Do not pay now\./);
      }
      expect(noticeFor(blind, s.now(), STALE)!.text).toMatch(/Do not pay until it can\./); // and not "Your payment is sent"
    });
    it('after a payment that was too small: nothing says that another one is wanted', async () => {
      const { s } = await start('own-short');
      const x = seen(await until(s, (y) => Boolean(y.view?.received) && asks(y)));
      s.close();
      expect(words(x)).toMatchObject({ request: 'folded', w: { again: true } });
      for (const state of ['PAID', 'RESERVED'] as const) expect(noticeFor({ ...x, view: { ...x.view!, state } }, s.now(), STALE)?.text ?? '').not.toContain('would still release');
    });
    it('the one that the wallet of this browser named is the visitor’s own: no request at all', async () => {
      const { s } = await start('own-unpaid');
      const x = seen(await until(s, asks));
      s.close();
      const by = (txid: string) => words(x, undefined, { state: 'sent', txid, attempt: 'A' });
      expect(by('AB'.repeat(32))).toMatchObject({ request: 'none' });
      expect(by('AB'.repeat(32)).text).toContain('Do not pay again.');
      expect(by('cd'.repeat(32))).toMatchObject({ request: 'folded' });
    });
  });
  it('is refused with a time, never queued', async () => {
    for (const [scenario, kind] of [['full', 'global'], ['full-queue', 'global'], ['visitor-limit', 'visitor'], ['visitor-open', 'open'], ['paused', 'paused']] as const) {
      const { s, d } = await start(scenario);
      expect(s.snapshot()).toMatchObject({ phase: 'idle', startError: { kind } });
      if (kind !== 'paused') expect(s.snapshot().startError!.retryAt).toBeGreaterThan(s.now() - 60_000);
      else expect(s.snapshot().startError!.reason).toBe('the public Zcash testnet server is not answering');
      expect(d.store.size).toBe(0);
    }
    const { s } = await start('queue');
    expect(s.snapshot().view!.state).toBe('RESERVING');
    s.close();
  });
  it('the receipt can be read later', async () => {
    const { s } = await start('own-relayer-down');
    const x = await until(s, (y) => y.arrival.state === 'unavailable');
    expect(noticeFor(x, s.now())).toMatchObject({ action: 'retry-arrival' });
    await s.checkArrival();
    await until(s, settled);
  });
  it.each(['lie-recipient', 'zero-lock'] as Scenario[])('no request after %s', async (scenario) => {
    const { s } = await start(scenario);
    let shown = false;
    s.subscribe(() => (shown ||= Boolean(fromSession(s.snapshot(), STALE).request)));
    await until(s, (y) => y.phase === 'stopped');
    expect(shown).toBe(false);
  });
  it.each([['comes', false], ['does not come', true]])('until the first height arrives it only says that it is looking; the height %s', async (_, lost) => {
    let broken = false;
    const d = desk('own-unpaid', { loseAnswer: (_n, r) => broken && r.url.endsWith('/zcash/tip') });
    const s = d.open();
    const seen: string[] = [];
    s.subscribe(() => {
      const state = fromSession(s.snapshot(), STALE).request?.state;
      if (!state || state === seen.at(-1)) return;
      if (!seen.length) broken = lost;
      seen.push(state);
    });
    await s.start({ recipient: someAddress(), zatoshi: 50_000n });
    await until(s, () => seen.length > 1);
    expect(seen).toEqual(['height-asked', lost ? 'height-unknown' : 'open']);
    broken = false;
    await until(s, asks); // it keeps asking
    s.close();
  });
  it('without a fresh height, or without the desk, the request is not shown as open', async () => {
    const { s } = await start('own-unpaid');
    const x = await until(s, asks);
    s.close();
    const at = x.tip!.local;
    expect(payWindow(x, STALE, at + STALE + 1)!.state).toBe('height-unknown');
    expect(payWindow({ ...x, tip: null }, STALE, at)!.state).toBe('height-asked'); // the first answer is on its way
    expect(payWindow({ ...x, tip: null, tipMissed: true }, STALE, at)!.state).toBe('height-unknown');
    expect(payWindow({ ...x, lost: true }, STALE, at)!.state).toBe('desk-silent');
    expect(payWindow({ ...x, accepted: { ...x.accepted!, open: false } }, STALE, at)!.state).toBe('over');
    const q = x.signed!.quote;
    expect(payWindow({ ...x, tip: { ...x.tip!, height: q.payByHeight - 3 } }, STALE, at)!.state).toBe('over');
    expect(payWindow({ ...x, tip: { ...x.tip!, height: q.payByHeight - 4 } }, STALE, at)!.state).toBe('open');
    expect(payWindow({ ...x, tip: { ...x.tip!, chainTime: q.expiry - 299 } }, STALE, at)!.state).toBe('over');
  });
  it('a desk that forgets a paid order cannot hide its release', async () => {
    const { d, s } = await start('happy');
    const x = await until(s, asks);
    s.close();
    const gone = makeApi(async (url) => (url.startsWith('/api/runs/') ? Response.json({ error: 'not found' }, { status: 404 }) : Response.json({ tip: x.tip!.height })));
    await new Promise((r) => setTimeout(r, 8_000)); // the mock's chain goes on: paid, confirmed, released
    const again = d.open({ api: gone });
    await again.resume();
    const y = await until(again, (z) => z.arrival.state === 'ok');
    expect(y).toMatchObject({ phase: 'gone', arrival: { value: x.signed!.quote.payout } });
    expect(noticeFor(y, again.now())).toBeNull();
  }, 40_000);
});

describe.concurrent('"Pay with it"', () => {
  const calls = (d: ReturnType<typeof desk>, what: string) => d.sent.filter((s) => s.url.endsWith(`/mock/${what}`));
  /** Every signed transaction that was sent, however often. */
  const sent = (d: ReturnType<typeof desk>) => new Set(calls(d, 'broadcast').map((c) => c.init.body)).size;
  const arrived = async (scenario: Scenario, more: Parameters<ReturnType<typeof desk>['open']>[0] = {}) => {
    const d = desk(scenario);
    const s = d.open(more);
    await s.start();
    await until(s, settled);
    return { d, s, state: () => s.snapshot().onward.state, words: () => onwardWords(s.snapshot().onward) };
  };
  it('moves 0.05 once and shows both sides', async () => {
    const { d, s } = await arrived('happy');
    expect(calls(d, 'prepare')).toHaveLength(0); // only the visitor's click sends anything
    expect(onwardWords(s.snapshot().onward).button).toBe('Pay 0.05, encrypted');
    await Promise.all([s.sendOnward(), s.sendOnward()]);
    const x = await until(s, (y) => y.onward.state === 'ok');
    expect(x.onward).toMatchObject({ received: ONWARD, left: x.signed!.quote.payout - ONWARD, final: true, block: 150_000_500n, handle: expect.stringMatching(/^0x[0-9a-f]{64}$/) });
    expect(calls(d, 'prepare')).toHaveLength(1);
    expect(receiptOf(x, true)!.onward).toEqual({ state: 'ok', tx: x.onward.tx, block: x.onward.block, to: x.onward.to, handle: x.onward.handle, left: x.onward.left, received: ONWARD });
  });
  it('after a reload the same signed transaction is sent again', async () => {
    const { d, s } = await arrived('happy');
    void s.sendOnward();
    const x = await until(s, (y) => y.onward.state === 'sent' && y.onward.tx !== null);
    s.close();
    const again = d.open();
    await again.resume();
    const y = await until(again, (z) => z.onward.state === 'ok');
    expect(y.onward.tx).toBe(x.onward.tx);
    expect(calls(d, 'prepare')).toHaveLength(1);
    expect(sent(d)).toBe(1);
  });
  it('is not sent when a reload would find the run and not the payment', async () => {
    const { d, s, words } = await arrived('happy');
    const set = d.store.set.bind(d.store);
    d.store.set = () => { throw new Error('full'); };
    await s.sendOnward();
    expect(s.snapshot().onward).toMatchObject({ state: 'failed', tx: null });
    expect(words().text).toBe('Not paid: this browser could not note the payment down. Nothing was sent, and your balance is there.');
    expect(calls(d, 'broadcast')).toHaveLength(0);
    d.store.set = set;
    await s.sendOnward();
    expect(s.snapshot().onward.state).toBe('ok');
    expect(sent(d)).toBe(1);
  });
  it('is sent where the browser stores nothing: there a reload does not find the run', async () => {
    const { d, s } = await arrived('happy', { storage: { getItem: () => null, removeItem: () => {}, setItem: () => { throw new Error('off'); } } });
    await s.sendOnward();
    expect(s.snapshot().onward.state).toBe('ok');
    expect(sent(d)).toBe(1);
  });
  it.each(['a handle of zero', 'the token moved before the payment'])('a server that is behind (%s) does not decide the result', async (what) => {
    const d = desk('happy');
    const w = mockWorld(d.fetcher);
    let old = 0;
    let before: Hex = ZERO_HANDLE;
    const s = d.open({ chain: { ...w.chain, balanceHandle: async (a) => {
      const now = await w.chain.balanceHandle(a);
      if (s.snapshot().onward.state === 'no') before = now;
      return s.snapshot().onward.state === 'reading' && a === s.snapshot().recipient && old++ < 3 ? (what === 'a handle of zero' ? ZERO_HANDLE : before) : now;
    } } });
    await s.start();
    await until(s, settled);
    await s.sendOnward();
    expect(old).toBeGreaterThan(3);
    expect(s.snapshot().onward.state).toBe('ok');
  });
  it('says why nothing was sent, and may be tried again', async () => {
    const { d, s, words } = await arrived('onward-fails');
    await s.sendOnward();
    expect(s.snapshot().onward).toMatchObject({ state: 'failed', tx: null, why: TOO_LITTLE_GAS });
    expect(words()).toEqual({ text: `Not paid: ${TOO_LITTLE_GAS}. Nothing was sent, and your balance is there.`, button: 'Try again' });
    expect(JSON.parse([...d.store.values()][0]!).onward.raw).toBeNull();
    expect(sent(d)).toBe(0);
  });
  it('an encryption that never ends is given up; what comes later is not sent, and a new try sends one', async () => {
    let answer: ((x: { raw: Hex; tx: Hex }) => void) | undefined;
    const late = { raw: `0x${'aa'.repeat(32)}`, tx: `0x${'bb'.repeat(32)}` } as const;
    const d = desk('happy');
    const plain = mockWorld(d.fetcher).openSender;
    let first = true;
    const s = d.open({
      openSender: async (key) => {
        const x = await plain(key);
        if (!first) return x;
        first = false;
        return { ...x, prepare: () => new Promise((r) => (answer = r)) };
      },
    });
    await s.start();
    await until(s, settled);
    await s.sendOnward();
    expect(s.snapshot().onward).toMatchObject({ state: 'failed', tx: null, why: expect.stringContaining('not encrypted within two minutes') });
    answer!(late);
    await new Promise((r) => setTimeout(r, 30));
    expect(calls(d, 'broadcast')).toHaveLength(0);
    await s.sendOnward();
    expect(s.snapshot().onward.state).toBe('ok');
    expect(s.snapshot().onward.tx).not.toBe(late.tx);
    expect(sent(d)).toBe(1);
  });
  it('not confirmed for a while: the same transaction again, then the end', async () => {
    const { d, s, words } = await arrived('onward-stuck');
    await s.sendOnward();
    expect(s.snapshot().onward).toMatchObject({ state: 'unavailable', final: false });
    expect(words().button).toBe('Look again');
    await s.sendOnward();
    expect(s.snapshot().onward.state).toBe('ok');
    expect([calls(d, 'prepare').length, sent(d)]).toEqual([1, 1]);
  });
  it('final, but the amounts cannot be read yet: says that it is paid', async () => {
    const { d, s, words } = await arrived('onward-unread');
    await s.sendOnward();
    expect(s.snapshot().onward).toMatchObject({ state: 'unavailable', final: true, left: null, received: null });
    expect(words()).toMatchObject({ text: expect.stringContaining('Mined and final on BNB Chain.'), button: 'Read again' });
    const shown = new Set<string>();
    s.subscribe(() => shown.add(s.snapshot().onward.state));
    await s.sendOnward();
    expect(s.snapshot().onward.state).toBe('ok');
    expect(shown.has('sent')).toBe(false); // it is final already
    expect([calls(d, 'prepare').length, calls(d, 'broadcast').length]).toEqual([1, 1]);
  });
  it('another tab was faster: no second try, whether that shows before signing or after', async () => {
    const a = await arrived('onward-elsewhere');
    await a.s.sendOnward();
    expect([a.state(), a.words().button, sent(a.d)]).toEqual(['elsewhere', null, 0]);
    // Both signed at once: this tab's transaction is never mined, because the address has used its one nonce.
    const d = desk('onward-stuck');
    const plain = mockWorld(d.fetcher).openSender;
    const s = d.open({ openSender: async (key) => ({ ...(await plain(key)), spent: async () => true }) });
    await s.start();
    await until(s, settled);
    await s.sendOnward();
    expect(s.snapshot().onward).toMatchObject({ state: 'elsewhere', tx: null }); // no link to a transaction that never happened
    expect(onwardWords(s.snapshot().onward).text).toContain('does not make a second one');
  });
  it.each(['the receipt', 'the receipt, after the count', 'the count'])('a server that is silent about %s is not taken for another tab', async (what) => {
    const d = desk('onward-stuck');
    const w = mockWorld(d.fetcher);
    let on = false;
    let counted = 0;
    const down = () => Promise.reject(new Error('down'));
    const s = d.open({
      chain: { ...w.chain, receipt: async (tx) => (on && (what === 'the receipt' || (what === 'the receipt, after the count' && counted)) ? down() : w.chain.receipt(tx)) },
      openSender: async (key) => ({ ...(await w.openSender(key)), spent: async () => (counted++, what === 'the count' ? down() : true) }),
    });
    await s.start();
    await until(s, settled);
    on = true;
    await s.sendOnward();
    expect(s.snapshot().onward).toMatchObject({ state: 'unavailable', final: false });
    expect(counted).toBe(what === 'the receipt' ? 0 : 1); // asked only when the time is over
  });
  it('a copy of the run in another tab, opened after the payment, still finds what the order paid', async () => {
    const { d, s } = await arrived('happy');
    const copy = [...d.store.entries()].map(([key, v]) => [key, JSON.stringify({ ...JSON.parse(v), onward: undefined })] as const);
    await s.sendOnward();
    s.close();
    copy.forEach(([key, v]) => d.store.set(key, v));
    const other = d.open();
    await other.resume();
    const x = await until(other, (y) => ['ok', 'refused'].includes(y.arrival.state));
    expect(x.arrival).toMatchObject({ state: 'ok', what: 'receipt', value: x.signed!.quote.payout });
  });
  it('a broadcast that fails may have arrived: it is looked for, and never called unsigned', async () => {
    const d = desk('happy');
    const plain = mockWorld(d.fetcher).openSender;
    const s = d.open({
      openSender: async (key) => {
        const x = await plain(key);
        return { ...x, broadcast: async (raw) => (await x.broadcast(raw), Promise.reject(new Error('the answer was lost'))) };
      },
    });
    await s.start();
    await until(s, settled);
    await s.sendOnward();
    expect(s.snapshot().onward.state).toBe('ok');
  });
  it.each([1n, ONWARD])('numbers that do not add up are not shown as paid, nor as nothing moved: %s missing', async (by) => {
    const d = desk('happy', { alter: (url, b) => (url.endsWith('/decrypt') && b.value === String(ONWARD) ? { value: String(ONWARD - by) } : b) });
    const s = d.open();
    await s.start();
    await until(s, settled);
    await s.sendOnward();
    expect(s.snapshot().onward.state).toBe('wrong');
    expect(onwardWords(s.snapshot().onward)).toMatchObject({ text: expect.stringContaining('does not confirm'), button: null });
  });
  it('nothing is paid before the balance is read, and nothing is offered when no gas came', async () => {
    const d = desk('happy');
    const s = d.open();
    await s.start();
    await until(s, (y) => y.lock.state === 'ok');
    await s.sendOnward();
    expect(s.snapshot().onward.state).toBe('no');
    expect(calls(d, 'prepare')).toHaveLength(0);
    s.close();
    const { s: dry } = await arrived('drip-failed');
    expect(fromSession(dry.snapshot(), STALE).onward).toBeUndefined();
  });
  it('after the payment a reload shows what the order paid, not a balance that is smaller now', async () => {
    const { d, s } = await arrived('happy');
    await s.sendOnward();
    s.close();
    const again = d.open();
    await again.resume();
    const x = await until(again, (y) => settled(y) && y.onward.state === 'ok');
    expect(x.arrival).toMatchObject({ what: 'receipt', value: x.signed!.quote.payout });
    expect(fromSession(x, STALE).arrival!.what).toBe('receipt');
    expect(receiptOf(x, true)!.recipient).toEqual({ paidHandle: x.arrival.handle, paid: x.signed!.quote.payout });
    expect(x.onward.left).toBe(x.signed!.quote.payout - ONWARD);
  });
  it('signs only as the first transaction of the address, for the payee, on chain 97', async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const to = someAddress();
    const client = (nonce: number, final = 0) => ({ getTransactionCount: async (x: { blockTag?: string }) => (x.blockTag === 'finalized' ? final : nonce), estimateGas: async () => 581_914n, getGasPrice: async () => 100_000_000n, getBalance: async () => 200_000_000_000_000n }) as unknown as PublicClient;
    const asked: unknown[] = [];
    const encrypt = async (...x: unknown[]) => (asked.push(x), { handle: `0x${'1'.repeat(64)}` as Hex, proof: '0x22' as Hex });
    const { raw, tx } = await (await senderOf(client(0), account, encrypt)).prepare(to, ONWARD);
    expect(parseTransaction(raw)).toMatchObject({ chainId: 97, to: TOKEN.toLowerCase(), gas: 756_488n, gasPrice: 120_000_000n });
    expect(parseTransaction(raw).nonce ?? 0).toBe(0);
    expect(parseTransaction(raw).data).toContain(to.slice(2).toLowerCase());
    expect(tx).toBe(keccak256(raw));
    expect(asked).toEqual([[ONWARD, TOKEN, account.address]]);
    await expect((await senderOf(client(1), account, encrypt)).prepare(to, ONWARD)).rejects.toThrow(ALREADY_SPENT);
    expect(asked).toHaveLength(1);
    expect(await (await senderOf(client(1, 0), account, encrypt)).spent()).toBe(false); // mined, but not final
    expect(await (await senderOf(client(1, 1), account, encrypt)).spent()).toBe(true);
  });
  it.each<[Scenario, 'reverted' | 'zero', string]>([
    ['onward-reverts', 'reverted', 'The token refused this payment.'], ['onward-zero', 'zero', 'the token moved an encrypted zero'],
  ])('%s: says so, and there is no second try', async (scenario, state, text) => {
    const { d, s, words } = await arrived(scenario);
    await s.sendOnward();
    expect(s.snapshot().onward.state).toBe(state);
    expect(words()).toMatchObject({ text: expect.stringContaining(text), button: null });
    const before = d.sent.length;
    await s.sendOnward();
    expect(calls(d, 'broadcast').length + calls(d, 'prepare').length).toBe(2);
    expect(d.sent.slice(before).some((x) => /prepare|broadcast/.test(x.url))).toBe(false);
  });
  it('servers that still show the time before the payment are asked again, not believed', async () => {
    const d = desk('happy');
    const w = mockWorld(d.fetcher);
    let old: Hex | null = null;
    let lagging = 6;
    const s = d.open({
      chain: {
        ...w.chain,
        async balanceHandle(a) {
          const now = await w.chain.balanceHandle(a);
          old ??= now;
          if (s.snapshot().onward.state !== 'reading' || lagging-- <= 0) return now;
          return a === s.snapshot().recipient ? old : lagging > 3 ? ZERO_HANDLE : now;
        },
      },
    });
    await s.start();
    await until(s, settled);
    await s.sendOnward();
    expect(lagging).toBeLessThanOrEqual(0);
    expect(s.snapshot().onward.state).toBe('ok');
  });
  it('signs a fifth above the asked price, at the asked price when the gift does not cover that, and else not', () => {
    const gift = 200_000_000_000_000n; // 0.0002 tBNB
    const gas = 756_500n;
    expect(priceFor(gas, 100_000_000n, gift)).toBe(120_000_000n);
    expect(priceFor(gas, 220_000_000n, gift)).toBe(264_000_000n);
    expect(priceFor(gas, 250_000_000n, gift)).toBe(250_000_000n);
    expect(() => priceFor(gas, 265_000_000n, gift)).toThrow(TOO_LITTLE_GAS);
  });
});

describe('the form and the request of /pay', () => {
  it('takes only an address somebody can spend from', () => {
    const a = someAddress();
    for (const good of [a, a.toLowerCase(), ` ${a} `]) expect(addressError(good), good).toBeNull();
    const swapped = a.replace(/[a-f]|[A-F]/, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()));
    for (const bad of ['', '0x', a.slice(0, -1), `${a}0`, swapped, `0x${'0'.repeat(40)}`, DESK, TOKEN.toLowerCase(), 'utest1abc', 'zs1abc', 'vitalik.eth']) expect(addressError(bad), bad).not.toBeNull();
    expect(addressError('utest1ma7xnnd')).toContain('Zcash address');
    expect(getAddress(a.toLowerCase())).toBe(a);
  });
  it('reads amounts without rounding', () => {
    expect(['0.0005', '0.00050000', '1', '.5', '1e-3', '0,0005', '0.000000001', '-1', ''].map(parseZec)).toEqual([50_000n, 50_000n, 100_000_000n, null, null, null, null, null, null]);
    expect(['0.0002', '0.003'].map((t) => ownAmountError(t, parseZec(t)))).toEqual([null, null]);
    for (const t of ['0.00019999', '0.00300001', 'x', ' ']) expect(ownAmountError(t, parseZec(t)), t).not.toBeNull();
    expect(ownPayout(50_000n)).toBe('0.3105');
  });
  it('writes ZIP-321 as the standard has it', () => {
    const r = { payTo: 'utest1abc', zatoshi: 50_000n, memo: `CR1:${'ab'.repeat(32)}` };
    const u = new URL(paymentUri(r));
    expect([u.protocol, u.pathname, u.searchParams.get('amount')]).toEqual(['zcash:', 'utest1abc', '0.0005']);
    expect(Buffer.from(u.searchParams.get('memo')!, 'base64url').toString()).toBe(r.memo);
    // An example of ZIP-321 itself.
    expect(base64url('This is a simple memo.')).toBe('VGhpcyBpcyBhIHNpbXBsZSBtZW1vLg');
    expect(zingoCommand(r)).toContain(`quicksend utest1abc 50000 "${r.memo}"`);
  });
});
