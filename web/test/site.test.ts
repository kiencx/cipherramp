import { readFileSync } from 'node:fs';
import type { Address, Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it, vi } from 'vitest';
import { parseRunView, parseStatus } from '../lib/api';
import type { OpenReader } from '../lib/fhe';
import { ONWARD } from '../lib/config';
import { buildCsp, SECURITY_HEADERS } from '../lib/csp';
import { about, bnb, group, short, usd, usdRound, zec } from '../lib/format';
import { type CheckDeps, CHECKS, checksOf, fromRecorded, lastStep, PATIENCE_MS, type Recorded, runCheck, startOf } from '../lib/recorded';
import { recorded } from '../lib/recorded-run';
import { lastAt } from '../components/home';
import { quoteDigest } from '@cipherramp/protocol/quote';
import { parseSignedQuote } from '../lib/taker';
import { mockEnabled } from '../mock/scenarios';
import nextConfig from '../next.config';
import { PUBLISHED_CHECKER } from '@cipherramp/protocol/constants';
import { findKeys, ROLE_ADDRESSES } from '../scripts/keys.mjs';

describe('headers of 6.6', () => {
  const value = (csp: string, name: string) => csp.split('; ').find((d) => d.startsWith(`${name} `))!.split(' ').slice(1);
  it('allow the endpoints of the design and nothing else', () => {
    const csp = buildCsp('n0');
    expect(value(csp, 'connect-src')).toEqual([
      "'self'", 'data:', 'https://bsc-testnet-rpc.publicnode.com', 'https://data-seed-prebsc-1-s1.bnbchain.org:8545', 'https://bsc-testnet.drpc.org', 'https://relayer.testnet.zama.org',
      'https://zama-mpc-testnet-public-efd88e2b.s3.eu-west-1.amazonaws.com', 'https://ethereum-sepolia-rpc.publicnode.com',
    ]);
    expect(value(csp, 'script-src')).toEqual(["'self'", "'nonce-n0'", "'strict-dynamic'", "'wasm-unsafe-eval'"]);
    expect(csp).not.toContain("'unsafe-eval'");
    expect(value(csp, 'frame-ancestors')).toEqual(["'none'"]);
    expect(SECURITY_HEADERS).toMatchObject({ 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'credentialless' });
  });
});

describe('the mock cannot be mistaken for live', () => {
  it('needs the development server and the flag', () => {
    for (const [env, flag, on] of [['development', '1', true], ['development', '', false], ['development', 'true', false], ['production', '1', false], ['test', '1', false]] as const) {
      vi.stubEnv('NODE_ENV', env);
      vi.stubEnv('CIPHERRAMP_MOCK', flag);
      expect(mockEnabled(), `${env} ${flag}`).toBe(on);
    }
    vi.unstubAllEnvs();
  });
  it('stops a build and a production server', () => {
    vi.stubEnv('CIPHERRAMP_MOCK', '1');
    expect(() => nextConfig('phase-production-build')).toThrow('refused in a production build');
    expect(() => nextConfig('phase-production-server')).toThrow('refused');
    expect(() => nextConfig('phase-development-server')).not.toThrow();
    vi.unstubAllEnvs();
    expect(() => nextConfig('phase-production-build')).not.toThrow();
  });
});

describe('the recorded run', () => {
  const evidence = JSON.parse(readFileSync(new URL(`../../${recorded.source}`, import.meta.url), 'utf8'));
  const deployment = JSON.parse(readFileSync(new URL('../../contracts/deployments/97.json', import.meta.url), 'utf8'));
  const { quote: q, publicOnPurpose } = recorded;
  const paid = recorded.paid.handle; // the receipt of a one-button run has the balance, not this handle
  const minedOf = (o: NonNullable<Recorded['onward']>) => ({
    ok: true, block: BigInt(o.block), final: true, reserved: null, settled: null, dripFailed: false, cost: 70_000_000_000_000n, transfers: [{ from: q.recipient as Address, to: o.to, amount: o.handle }],
  });
  /** The two chains and Zama's network, as they answered: from the receipt, with the access list of the contract. */
  const world = (onward: Recorded['onward'] = evidence.onward): CheckDeps => ({
    chain: {
      info: async () => ({ token: evidence.quote.token, quoteSigner: deployment.roles.quoteSigner, maxOrder: 0n, gasDrip: 0n }),
      order: async (id) => {
        const none = `0x${'0'.repeat(64)}` as Hex;
        const it = { recipient: evidence.quote.recipient, checker: evidence.quote.checker, expiry: evidence.quote.expiry, drip: BigInt(evidence.quote.drip), locked: evidence.lock.handle, paid };
        if (id !== evidence.quote.orderId) return { ...it, status: 'None', quoteHash: none, locked: none, paid: none };
        const p = parseSignedQuote(evidence);
        if (!p.ok) throw new Error(p.failure.why);
        return { ...it, status: 'Settled', quoteHash: quoteDigest(evidence.desk, p.signed.quote) };
      },
      receipt: async (tx) => {
        const orderId = evidence.quote.orderId as Hex;
        const base = { ok: true, final: true, dripFailed: false, reserved: null, settled: null, cost: 0n, transfers: [] };
        if (tx === evidence.reserve.tx) return { ...base, block: BigInt(evidence.reserve.block), reserved: { orderId, quoteHash: (await world().chain.order(orderId)).quoteHash } };
        if (tx === evidence.settle.tx) return { ...base, block: BigInt(evidence.settle.block), settled: { orderId, nullifier: evidence.settle.nullifier } };
        return onward && tx === onward.tx ? minedOf(onward) : null;
      },
      includes: async (block, tx) => [evidence.reserve, evidence.settle, ...(onward ? [onward] : [])].some((x: { tx: string; block: string }) => x.tx === tx && x.block === String(block)),
    },
    zcash: {
      zcashTx: async (txid) => ({
        ...(txid === evidence.payment.txid ? { height: evidence.payment.height, blockHash: evidence.payment.blockHash } : { height: null, blockHash: null }), tip: evidence.payment.height + 900,
      }),
    },
    open: reader(BigInt(evidence.quote.payout)),
  });
  const reader = (value: bigint, paidValue = value): OpenReader => async (key) => ({
    async decrypt(handle) {
      const may = privateKeyToAccount(key).address === evidence.quote.checker && [evidence.lock.handle, paid].includes(handle);
      if (!may) throw Object.assign(new Error('wrapped'), { cause: Object.assign(new Error('no right'), { name: 'NotEntitledError' }) });
      return handle === paid ? paidValue : value;
    },
  });
  const failed = async (r: Recorded, d = world()) => (await Promise.all(checksOf(r).map((c) => runCheck(c, r, d)))).filter((x) => x.state !== 'ok').map((x) => `${x.id} ${x.state}`);
  const one = (id: string, d: CheckDeps, r = recorded) => runCheck(CHECKS.find((c) => c.id === id)!, r, d);

  it('holds only values of the receipt of a hosted run, unchanged', () => {
    expect(recorded.source).toMatch(/^evidence\/g2-.*-hosted-web-receipt\.json$/);
    expect(recorded.site).toBe('https://cipherramp.vercel.app');
    const { settle, payment, recipient, ...same } = evidence;
    for (const k of ['chainId', 'desk', 'quote', 'signature', 'reserve', 'lock', 'opening'] as const) expect(recorded[k], k).toEqual(same[k]);
    expect(payment).toMatchObject(recorded.payment);
    expect(settle).toMatchObject(recorded.settle);
    expect(recorded.arrival).toEqual({ balance: recipient.balance, gas: recipient.gasBalance });
    const { at: _, ...onward } = recorded.onward ?? { at: 0 };
    expect(onward).toEqual(evidence.onward ?? {});
    expect(evidence.mock ?? evidence.simulated).toBeUndefined();
  });
  describe('with a payment at its end', () => {
    const [to, handle, tx] = [privateKeyToAccount(generatePrivateKey()).address, `0x${'5'.repeat(64)}`, `0x${'6'.repeat(64)}`] as [Address, Hex, Hex];
    const at = recorded.read.balance + 30_000;
    const paidOn: Recorded = { ...structuredClone(recorded), onward: { tx, block: '777', to, handle, received: String(ONWARD), left: String(BigInt(q.payout) - ONWARD), at } };
    const mined = minedOf(paidOn.onward!);
    const check = (r: Recorded, x: Partial<typeof mined> = {}) => {
      const w = world();
      return one('onward', { ...w, chain: { ...w.chain, receipt: async (h) => (h === tx ? { ...mined, ...x } : null), includes: async () => false } }, r);
    };
    it('is checked only when there is one', () => {
      const plain = { ...recorded, onward: undefined };
      expect(checksOf(plain).map((c) => c.id)).not.toContain('onward');
      expect(checksOf(paidOn)).toHaveLength(checksOf(plain).length + 1);
    });
    it('holds against the chain, and fails for another transaction, block, payer, payee, amount or price', async () => {
      expect(await check(paidOn)).toMatchObject({ state: 'ok', detail: expect.stringContaining('0.00007 tBNB of the 0.0002') });
      const other = `0x${'7'.repeat(40)}` as Address;
      for (const x of [{ ok: false }, { block: 778n }, { cost: 200_000_000_000_001n }, { transfers: [] }, { transfers: [...mined.transfers, ...mined.transfers] },
        { transfers: [{ ...mined.transfers[0]!, from: other }] }, { transfers: [{ ...mined.transfers[0]!, to: other }] }, { transfers: [{ ...mined.transfers[0]!, amount: tx }] }]) {
        expect((await check(paidOn, x)).state, JSON.stringify(Object.keys(x))).toBe('failed');
      }
      for (const x of [{ tx: handle }, { block: '778' }, { to: other }, { handle: tx }, { received: '50001' }, { left: '1' }]) expect((await check({ ...paidOn, onward: { ...paidOn.onward!, ...x } })).state, JSON.stringify(x)).toBe('failed');
    });
    it('the replay prints it last, and its numbers only when it was over', () => {
      expect(lastStep(paidOn)).toBe(at - startOf(paidOn));
      const last = lastStep(paidOn);
      expect(fromRecorded(paidOn, recorded.read.balance - startOf(paidOn) - 1).onward).toBeUndefined();
      expect(fromRecorded(paidOn, last - 1)).toMatchObject({ over: true, onwardAt: null, onward: { state: 'sent', tx: null } });
      expect(fromRecorded(paidOn)).toMatchObject({ onwardAt: at, onward: { state: 'ok', tx, received: ONWARD } });
      expect(fromRecorded(paidOn).seconds).toBe(fromRecorded({ ...recorded, onward: undefined }).seconds);
    });
  });
  /** The file as it is, and as it is with a payment at its end. */
  const later = { tx: `0x${'6'.repeat(64)}`, block: '777', to: privateKeyToAccount(generatePrivateKey()).address, handle: `0x${'5'.repeat(64)}`, received: String(ONWARD), left: String(BigInt(q.payout) - ONWARD) } as const;
  const both: [string, Recorded][] = [['the file', recorded], ['a run that ends with a payment', { ...structuredClone(recorded), onward: { ...later, at: recorded.read.balance + 30_000 } }]];
  it.each(both)('passes every check: %s', async (_, r) => expect(await failed(r, world(r.onward))).toEqual([]));

  /** Every single value in the file, by its path. */
  const leaves = (v: unknown, path: string[] = []): string[][] => (typeof v === 'object' && v !== null ? Object.entries(v).flatMap(([k, x]) => leaves(x, [...path, k])) : [path]);
  /** What no public network can confirm. The page says so of the times; `source` is compared above. */
  const WORD_ONLY = /^(source|site|events\.\d+\.(at|code)|read\.(lock|balance)|publicOnPurpose\.note|onward\.at)$/;
  it.each(both)('fails when any single value is changed, but for the few that nobody can check: %s', async (_, recorded) => {
    const flip = (v: unknown): unknown =>
      typeof v === 'number' ? v + 1 : typeof v === 'string' && /^\d+$/.test(v) ? String(BigInt(v) + 1n) : String(v).replace(/.$/, (c) => (c === '0' ? '1' : '0'));
    const passed: string[] = [];
    for (const path of leaves(recorded)) {
      const r = structuredClone(recorded);
      let o = r as unknown as Record<string, unknown>;
      for (const k of path.slice(0, -1)) o = o[k] as Record<string, unknown>;
      o[path.at(-1)!] = flip(o[path.at(-1)!]);
      if (!(await failed(r, world(recorded.onward))).some((x) => x.endsWith(' failed'))) passed.push(path.join('.')); // "Not checked" is not enough
    }
    expect(passed.filter((p) => !WORD_ONLY.test(p))).toEqual([]);
    expect(leaves(recorded).filter((p) => !WORD_ONLY.test(p.join('.'))).length).toBeGreaterThan(35);
  });

  it('the amounts are what the network answers: another answer fails, for the lock and for the release', async () => {
    const payout = BigInt(q.payout);
    for (const open of [reader(0n), reader(payout + 1n), reader(payout, payout - 1n)]) expect((await one('amounts', { ...world(), open })).state).toBe('failed');
    expect((await one('amounts', world())).detail).toContain(usd(payout));
  });
  it('a published key without the right to read fails; the key of somebody else does too', async () => {
    const never: OpenReader = async () => ({ decrypt: async () => Promise.reject(Object.assign(new Error('no'), { name: 'NotEntitledError' })) });
    expect(await one('amounts', { ...world(), open: never })).toMatchObject({ state: 'failed', detail: 'the published key may not read this order' });
    const r = structuredClone(recorded);
    r.publicOnPurpose.demoCheckerKey = generatePrivateKey();
    expect(await one('amounts', world(), r)).toMatchObject({ state: 'failed', detail: 'the published key is not the checker key of this order' });
  });
  it('a stranger who can read the amount is a failure', async () => {
    const all: OpenReader = async () => ({ decrypt: async () => 1n });
    expect((await one('stranger', { ...world(), open: all })).state).toBe('failed');
  });
  it('a server that is down is "not checked", not a failure and not a pass', async () => {
    const down = async () => Promise.reject(new Error('timeout'));
    const w = world();
    expect((await one('reserve', { ...w, chain: { ...w.chain, receipt: down } })).state).toBe('unavailable');
    expect((await one('payment', { ...w, zcash: { zcashTx: down } })).state).toBe('unavailable');
    for (const open of [down, async () => ({ decrypt: down })]) for (const id of ['amounts', 'stranger']) expect((await one(id, { ...w, open })).state, id).toBe('unavailable');
  });
  it('a receipt that no server shows is "not checked" while its block names the transaction, and a failure when it does not', async () => {
    const w = world();
    const hidden = (named: () => Promise<boolean>) => ({ ...w, chain: { ...w.chain, receipt: async () => null, includes: named } });
    for (const id of ['reserve', 'settle']) {
      expect(await one(id, hidden(async () => true)), id).toMatchObject({ state: 'unavailable', detail: 'could not be checked: no public server of BNB Chain shows its receipt now' });
      expect(await one(id, hidden(async () => Promise.reject(new Error('timeout')))), id).toMatchObject({ state: 'unavailable' });
      expect(await one(id, hidden(async () => false)), id).toMatchObject({ state: 'failed', detail: 'the transaction is not in the recorded block' });
    }
  });
  it('a server that is behind the release does not know the order yet: "not checked"', async () => {
    const w = world();
    const at = (asOf: bigint): CheckDeps => ({ ...w, chain: { ...w.chain, order: async (id) => ({ ...(await w.chain.order(id)), status: 'None', asOf }) } });
    for (const id of ['order', 'amounts', 'stranger']) expect((await one(id, at(BigInt(evidence.settle.block) - 1n))).state, id).toBe('unavailable');
    expect((await one('order', at(BigInt(evidence.settle.block)))).state).toBe('failed');
  });

  it('a network that never answers is "not checked" after two minutes, not checked for ever', async () => {
    vi.useFakeTimers();
    const silent: OpenReader = async () => ({ decrypt: () => new Promise(() => {}) });
    const r = one('amounts', { ...world(), open: silent });
    await vi.advanceTimersByTimeAsync(PATIENCE_MS);
    expect(await r).toMatchObject({ state: 'unavailable', detail: 'could not be checked: no answer within 120 s' });
    vi.useRealTimers();
  });

  it('the replay adds blocks in order and never shows a value before its time', () => {
    let parts = 0;
    const t0 = startOf(recorded);
    for (let ms = 0; ms <= lastStep(recorded); ms += 250) {
      const m = fromRecorded(recorded, ms);
      const n = [m.quote, m.lock?.tx, m.lock?.finalAt, m.lock?.value, m.pay, m.pay?.txid, m.tape, ...(m.tape?.lines ?? []), m.tape?.doneAt, m.release, m.release?.finalAt, m.arrival, m.arrival?.value].filter((v) => v != null).length;
      expect(n).toBeGreaterThanOrEqual(parts);
      parts = n;
      expect(m.lock?.value != null).toBe(t0 + ms >= recorded.read.lock);
      expect(m.arrival?.value != null).toBe(t0 + ms >= recorded.read.balance);
    }
    const all = fromRecorded(recorded);
    expect(all).toMatchObject({ over: true, seconds: Math.round((recorded.read.balance - t0) / 1000), lock: { read: 'ok' }, pay: { mined: true }, tape: { confirmations: 3 }, arrival: { read: 'ok' } });
    expect(all.tape!.lines.map((l) => l.n)).toEqual([1, 2, 3]);
    expect([all.lock!.at, all.lock!.finalAt, all.pay!.at, all.pay!.seenAt, all.tape!.doneAt, all.release!.at, all.release!.finalAt]).not.toContain(null);
  });

  it('the key search knows every address that has or had a role', () => {
    const roles = [deployment, ...deployment.history].flatMap((h: { roles: Record<string, string> }) => Object.values(h.roles));
    expect([...ROLE_ADDRESSES].sort()).toEqual([...new Set(roles)].sort());
  });
  it('exactly one key is published, and it is the checker key of this order', () => {
    const file = { name: 'run.json', text: readFileSync(new URL('../public/recorded/run.json', import.meta.url), 'utf8') };
    expect(privateKeyToAccount(publicOnPurpose.demoCheckerKey).address).toBe(q.checker);
    expect(q.checker).toBe(PUBLISHED_CHECKER);
    expect(file.text.split(publicOnPurpose.demoCheckerKey.slice(2)).length).toBe(2);
    expect(findKeys([file])).toEqual([]);
    // The same file is refused when that key is not the allowed one, and when any other key stands in it.
    expect(findKeys([file], [], q.recipient).length).toBeGreaterThan(0);
    const other = generatePrivateKey();
    const { address } = privateKeyToAccount(other);
    expect(findKeys([file, { name: 'x', text: `"note":"${other}"` }], [address])).toEqual([`x: contains the private key of ${address.toLowerCase()}`]);
    expect(findKeys([{ name: 'x', text: `{address:"${address}",n:"${other.slice(2)}"}` }])).toHaveLength(1);
    for (const text of [`{"recipientKey":"${other}"}`, `runSecret:"${other}"`, `{\\"demoCheckerKey\\":\\"${other}\\"}`]) expect(findKeys([{ name: 'x', text }]), text).toHaveLength(1);
    expect(findKeys([{ name: 'x', text: `{"payKey":"${other}","tx":"${other}"}` }])).toEqual([]);
  });
});

it('the front page names the day of the last run when it is not today, in UTC', () => {
  const at = Date.UTC(2026, 11, 28, 7, 6);
  expect(lastAt(at, Date.UTC(2026, 11, 28, 23, 59))).toBe('07:06 UTC');
  expect(lastAt(at, Date.UTC(2026, 11, 29, 0, 0))).toBe('28 Dec 2026, 07:06 UTC');
});

it('the example on /balance is order E: its release, and what is left adds up', () => {
  const e = JSON.parse(readFileSync(new URL('../../evidence/g2-2026-12-28T13-35-36Z-hosted-web-own-wallet-noir-receipt.json', import.meta.url), 'utf8'));
  const words = readFileSync(new URL('../components/balance.tsx', import.meta.url), 'utf8');
  const part = words.slice(words.indexOf('const Example'), words.indexOf('function SendForm'));
  const [got, sent, left] = [...part.matchAll(/className="num">([\d.]+)</g)].map((m) => Math.round(Number(m[1]) * 1e6));
  expect(String(got)).toBe(e.recipient.paid);
  expect(left).toBe(got! - sent!);
  expect(part).toContain(e.settle.tx);
});

describe('answers of the API', () => {
  const good = { runId: 'a'.repeat(32), mode: 'demo', seq: 1, serverTime: 1, zcashTip: 1, state: 'RESERVED', events: [], reserve: { tx: `0x${'1'.repeat(64)}`, block: '1', final: true } };
  it('of another shape are not used', () => {
    expect(parseRunView(good)).not.toBeNull();
    const bad = [
      { runId: '../x' }, { state: 'PAID!' }, { reserve: { tx: 'javascript:alert(1)', block: '1', final: true } }, { seq: '1' }, { events: [{ seq: 1 }] }, { recipient: '0x1' },
      { payment: { txid: '"><script>', pool: 'x', index: 0, height: null, blockHash: null, confirmations: 0 } }, { mode: 'x' }, { serverTime: null },
      { received: {} }, { received: [{ zat: '1.5', txid: 'a'.repeat(64), code: 'payment_short' }] }, { received: [{ zat: '1', txid: 'javascript:', code: 'payment_short' }] }, { received: [{ zat: '1', txid: 'a'.repeat(64), code: 'x' }] },
    ];
    for (const b of bad) expect(parseRunView({ ...good, ...b }), JSON.stringify(b)).toBeNull();
    for (const b of [null, [], 'x', {}]) expect(parseRunView(b)).toBeNull();
    expect(parseStatus({ backend: 'up', mode: 'live' })).toBeNull();
  });
});

it('numbers are written in full, never rounded in a run', () => {
  expect([zec(43_700n), usd(271_377n), usd(1n), bnb(200_000_000_000_000n), usd(2_000_000n)]).toEqual(['0.000437', '0.271377', '0.000001', '0.0002', '2']);
  expect([usdRound(186_300n), usdRound(372_600n), usdRound(2_000_000n)]).toEqual(['0.19', '0.37', '2']);
  expect([short(`0x6099${'0'.repeat(56)}a93e`), short('0x12'), group(4772311), about(61), about(0)]).toEqual(['0x6099…a93e', '0x12', '4,772,311', '01:30', '00:00']);
});

it('text is dark enough on its ground; the red is used for large text and lines only', () => {
  const css = readFileSync(new URL('../app/globals.css', import.meta.url), 'utf8');
  const color = (name: string) => new RegExp(`--${name}: #([0-9a-f]{6});`).exec(css)![1]!;
  const light = (hex: string) => {
    const [r, g, b] = [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const contrast = (a: string, b: string) => {
    const [x, y] = [light(color(a)), light(color(b))].sort((p, q) => q - p);
    return (x! + 0.05) / (y! + 0.05);
  };
  expect(contrast('red', 'paper')).toBeGreaterThanOrEqual(4.5);
  expect(contrast('ink', 'paper')).toBeGreaterThanOrEqual(7);
  expect(contrast('ink', 'lit')).toBeGreaterThanOrEqual(7);
  const redText = css.split('\n').filter((l) => /[{;\s]color: var\(--red\)/.test(l));
  expect(redText.map((l) => l.trim().split(' ')[0])).toEqual(['.stamp-big']);
  expect(css).toMatch(/\.stamp-big \.stamp-text \{ font-size: 34px; \}/);
});
