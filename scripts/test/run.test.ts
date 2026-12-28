// SIMULATED chain and Zama (support/world.ts). What is real here is the code of scripts/spend, down to the signed bytes.
import { readdirSync, readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TOKEN } from '../../protocol/constants.ts';
import { APPS, STEPS } from '../spend/apps.ts';
import { render } from '../spend/evidence.ts';
import { look } from '../spend/run.ts';
import { Secrets } from '../spend/secrets.ts';
import { type Bench, bench, eachOnce, keysOf, SITE, start, status } from './support/drive.ts';
import { GIFT, helperOf, World } from './support/world.ts';

beforeEach(() => void vi.stubGlobal('fetch', status()));
afterEach(() => void vi.unstubAllGlobals());

const file = (path: string) => JSON.parse(readFileSync(path, 'utf8')) as any; // eslint-disable-line
const nothingSent = (b: Bench) => {
  expect(b.world.sentRaw).toEqual([]);
  expect(readdirSync(b.out)).toEqual([]);
};
describe('conclave', () => {
  it('makes the eight steps, pays the third address and writes what happened', async () => {
    const b = bench('conclave');
    const { path } = await start(b);
    eachOnce(b, path);
    const e = file(path).elsewhere;
    expect(path).toMatch(/\/g4-2026-12-29T[\d-]+Z-spend-conclave\.json$/);
    expect(e.steps.map((s: { by: string }) => s.by)).toEqual(['helper', 'new', 'new', 'new', 'helper', 'new', 'helper', 'helper']);
    expect(e.closedBy.by).toBe('new');
    expect(b.world.holds(e.parties.payee)).toBe(50_000n);
    expect(b.world.holds(e.council)).toBe(100_000n);
    expect(b.world.holds(e.parties.new)).toBe(98_400n);
    expect(e.gas.leftOfNew).toBe(String(b.world.bnb(e.parties.new)));
    expect(BigInt(e.gas.usedByNew) + BigInt(e.gas.leftOfNew)).toBe(GIFT);
    expect(e.checks.map((c: { ok: boolean }) => c.ok)).toEqual([true, true, true]);
    expect(e.fresh).toMatchObject({ nonce: 0, gas: String(GIFT), dollars: '248400', before: { gas: '0', nonce: 0 } });
  });
  it('lets the helper close the vote when the gas got dearer on the way, and says why', async () => {
    const b = bench('conclave');
    b.world.price = 115_000_000n;
    const { path } = await start(b);
    const e = file(path).elsewhere;
    expect(e.steps.find((s: { id: string }) => s.id === 'close')).toMatchObject({ by: 'helper', gasPaidFrom: 'the helper wallet, which is ours' });
    expect(e.closedBy.why).toMatch(/under the 5%/);
    expect(BigInt(e.gas.leftOfNew) >= GIFT / 20n).toBe(true);
    expect(b.world.count(e.parties.new)).toBe(3);
  });
  it('stops, and adds no gas, when the price rises after the order', async () => {
    const b = bench('conclave');
    const order = b.order;
    b.order = async (d) => {
      const r = await order(d);
      b.world.price = 400_000_000n;
      return r;
    };
    // The helper can pay its first step at any price up to its limit; the new address cannot.
    await expect(start(b)).rejects.toThrow(/the step "fund" was not signed: .*less than 5% of its gas\. No gas was added/);
    b.world.price = 100_000_000n;
    const { path } = await start(b); // the same command later
    eachOnce(b, path);
  });
  it('stops when the council holds an encrypted zero in place of the dollars', async () => {
    const b = bench('conclave');
    const zama = b.world.zama();
    vi.spyOn(b.world, 'zama').mockReturnValue({ ...zama, encrypt: (s, c, v) => zama.encrypt(s, c, v === 150_000n ? 9_000_000n : v) });
    await expect(start(b)).rejects.toThrow(/did not get the amount/);
    expect(b.world.txs.some((t) => t.nonce === 1 && t.to === TOKEN)).toBe(false);
  });
});

describe('veilline', () => {
  it('opens an account, allows the pool and deposits', async () => {
    const b = bench('veilline');
    const { path } = await start(b);
    eachOnce(b, path);
    const e = file(path).elsewhere;
    expect(e.steps.map((s: { id: string; nonce: number }) => [s.id, s.nonce])).toEqual([['open', 0], ['operator', 1], ['deposit', 2]]);
    expect(b.world.holds(APPS.veilline.contract)).toBe(150_000n);
    expect(e.gas.usedByHelper).toBe('0');
  });
});

describe('a run that is over', () => {
  it('is not made again', async () => {
    const b = bench('veilline');
    await start(b);
    const sent = b.world.sentRaw.length;
    await expect(start(b)).rejects.toThrow(/this run is over/);
    expect(b.world.sentRaw.length).toBe(sent);
  });
});

// Killed at every single operation: kill-*.test.ts.
describe('a break', () => {
  it('killed again and again, a few operations further each time', async () => {
    const b = bench('conclave');
    for (let n = 12; ; n += 2) {
      const done = await start(b, n).catch((e: unknown) => e);
      if (!(done instanceof Error)) {
        eachOnce(b, (done as { path: string }).path);
        break;
      }
      expect(n).toBeLessThan(400);
    }
  });
  it('an answer that is lost, or a transaction that never arrives: the same bytes again, never new ones', async () => {
    for (const how of ['lost', 'dropped'] as const) {
      const b = bench('conclave');
      b.world.sending = (n) => (n % 2 === 0 ? how : 'ok');
      const { path } = await start(b);
      eachOnce(b, path);
      if (how === 'dropped') expect(b.world.sentRaw.length).toBeGreaterThan(STEPS.conclave.length);
    }
  });
  it('a transaction whose result stays unknown is looked for by its hash at the next start', async () => {
    const b = bench('veilline');
    b.world.sending = () => 'dropped';
    await expect(start(b)).rejects.toThrow(/is not known yet: 0x[0-9a-f]{64}.*makes no other/);
    const first = b.world.sentRaw[0];
    b.world.sending = () => 'ok';
    const { path } = await start(b);
    expect(file(path).elsewhere.steps[0].tx).toBe(first);
    eachOnce(b, path);
  });
  it('a step that failed on chain is not tried again', async () => {
    const b = bench('veilline');
    const good = b.world.gas.setOperator!;
    b.world.sending = () => ((b.world.gas.setOperator = b.world.sentRaw.length === 1 ? good * 2n : good), 'ok'); // it needs more than was estimated
    await expect(start(b)).rejects.toThrow(/the step "operator" failed on chain/);
    const sent = b.world.sentRaw.length;
    await expect(start(b)).rejects.toThrow(/is not tried again/);
    expect(b.world.sentRaw.length).toBe(sent);
  });
});

describe('nothing is sent', () => {
  const cases: [string, (b: Bench) => void, RegExp][] = [
    ['on another chain', (b) => (b.world.chainId = 56), /on chain 56, not 97/],
    ['when the other contract has no code any more', (b) => b.world.codes.delete(APPS[b.app].contract.toLowerCase()), /nothing was started: contract: there is no contract/],
    ['when it has other code', (b) => b.world.codes.set(APPS[b.app].contract.toLowerCase(), '0x6001'), /functions are missing/],
    ['when one more byte is in its code', (b) => b.world.codes.set(APPS[b.app].contract.toLowerCase(), `${b.world.codes.get(APPS[b.app].contract.toLowerCase())!}00`), /its code is not the code that was read/],
    ['when it takes another token', (b) => b.world.tokenOf.set(APPS[b.app].contract.toLowerCase(), APPS.conclave.contract), /nothing was started: .*token: it takes/],
    ['when the gas price is too high', (b) => (b.world.price = 400_000_000n), /nothing was started: .*gas: /],
  ];
  for (const [name, change, why] of cases) {
    it(name, async () => {
      for (const app of ['conclave', 'veilline'] as const) {
        const b = bench(app);
        change(b);
        await expect(start(b)).rejects.toThrow(why);
        nothingSent(b);
        expect(b.world.orders.size).toBe(0);
      }
    });
  }
  it('when the website is not live, or the helper is poor or missing: no order is made', async () => {
    vi.stubGlobal('fetch', status('replay'));
    const closed = bench('veilline');
    await expect(start(closed)).rejects.toThrow(/website: not live: replay/);
    vi.stubGlobal('fetch', status());
    const poor = bench('conclave');
    poor.helper = helperOf(poor.world, 1n);
    await expect(start(poor)).rejects.toThrow(/helper: .* is asked for/);
    const none = bench('conclave');
    none.helper = null;
    await expect(start(none)).rejects.toThrow(/needs --helper-key/);
    for (const b of [closed, poor, none]) (nothingSent(b), expect(b.world.orders.size).toBe(0));
  });
  it('when the new address is not as an order leaves it', async () => {
    const after = (change: (b: Bench, a: `0x${string}`) => void, order: Parameters<World['order']>[0] = {}) => {
      const b = bench('veilline', order);
      const o = b.order;
      b.order = async (d) => {
        const r = await o(d);
        change(b, (r as { quote: { recipient: `0x${string}` } }).quote.recipient);
        return r;
      };
      return b;
    };
    const cases: [Bench, RegExp][] = [
      [after((b, a) => void b.world.record(a, TOKEN, [])), /has sent transactions already/],
      [after((b, a) => b.world.give(a, 1n)), /holds 200000000000001 wei, and the order gave/],
      [after(() => {}, { short: 1n }), /holds 248399 millionths of a dollar, and the order quoted 248400/],
      [after(() => {}, { drip: GIFT * 2n }), /another amount of gas/],
      [after((b, a) => (b.world.give(a, 1n, 1n), b.world.give(a, -1n))), /was not empty before the order/],
    ];
    for (const [b, why] of cases) {
      await expect(start(b)).rejects.toThrow(why);
      nothingSent(b);
    }
  });
  it('when another transaction of the new address comes in between', async () => {
    const b = bench('veilline');
    const say = b.said.push.bind(b.said);
    b.said.push = (line) => {
      if (line.includes('"final"') && line.includes('"open"')) b.world.record(b.world.txs.at(-1)!.from, TOKEN, []);
      return say(line);
    };
    await expect(start(b)).rejects.toThrow(/has sent 2 transactions, and this run knows of 1/);
    expect(b.world.sentRaw.length).toBe(1);
  });
  it('with another helper than the run began with', async () => {
    const b = bench('conclave');
    await expect(start(b, 90)).rejects.toThrow();
    b.helper = helperOf(b.world);
    await expect(start(b)).rejects.toThrow(/this run began with the helper/);
  });
  it('--check reads only', async () => {
    const w = new World();
    const seen = await look('conclave', w.client(), SITE, helperOf(w).account.address);
    expect(seen.map((x) => [x.id, x.ok])).toEqual([['chain', true], ['contract', true], ['token', true], ['gas', true], ['helper', true], ['website', true]]);
    expect(w.sentRaw).toEqual([]);
  });
});

describe('keys', () => {
  it('are in no line and no file, also after breaks', async () => {
    for (const app of ['conclave', 'veilline'] as const) {
      const b = bench(app);
      for (const n of [5, 40, 80]) await start(b, n).catch((e: unknown) => b.said.push(String(e)));
      const { path } = await start(b).catch(async (e: Error) => {
        if (!/this run is over/.test(e.message)) throw e;
        return { path: `${b.out}/${readdirSync(b.out)[0]}` };
      });
      const all = `${b.said.join('\n')}\n${readFileSync(path, 'utf8')}`.toLowerCase();
      const keys = keysOf(b);
      expect(new Set(keys).size).toBe(app === 'conclave' ? 5 : 3);
      for (const k of keys) {
        expect(all).not.toContain(k.slice(2).toLowerCase());
        expect(all).not.toContain(String(BigInt(k)));
      }
      expect(all).not.toContain('not shown'); // no line even had to be held back
      expect(all).not.toMatch(/"raw"/);
    }
  });
  it('stop the file from being written when one would be in it', () => {
    const s = new Secrets();
    const keys = [1, 2, 3].map((n) => `0x${String(n).repeat(64)}`);
    expect(() => render({ a: 1 }, s)).toThrow(/nothing to look for/);
    s.add(...keys);
    expect(render({ a: 1 }, s)).toContain('"a": 1');
    expect(() => render({ note: `x${keys[1]!.slice(2)}` }, s)).toThrow(/a key would have been written/);
    expect(() => render({ steps: [{ raw: '0x' }] }, s)).toThrow(/may hold a key/);
    expect(() => render({ recipientKey: '0x' }, s)).toThrow(/may hold a key/);
    expect(render({ opening: { payKey: '0x01' } }, s)).toContain('payKey');
  });
});
