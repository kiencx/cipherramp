// SIMULATED chain (support/world.ts). A good file passes; one changed fact, in the file or on the chain, and it fails.
import { readFileSync } from 'node:fs';
import type { Address, Hex } from 'viem';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { TOKEN } from '../../protocol/constants.ts';
import { verifyEvidence } from '../../services/src/desk/verify.ts';
import { type AppId, APPS } from '../spend/apps.ts';
import { evidenceOf } from '../spend/evidence.ts';
import { verifySpend } from '../spend/verify.ts';
import { type Bench, bench, start, status } from './support/drive.ts';
import { DESK, PAYOUT, World } from './support/world.ts';

const runs = {} as Record<AppId, { b: Bench; text: string }>;
beforeAll(async () => {
  vi.stubGlobal('fetch', status());
  for (const app of ['conclave', 'veilline'] as const) {
    const b = bench(app);
    runs[app] = { b, text: readFileSync((await start(b)).path, 'utf8') };
  }
});
afterAll(() => void vi.unstubAllGlobals());

const read = (app: AppId) => JSON.parse(runs[app].text) as any; // eslint-disable-line
const context = (w: World) => ({ client: w.client(), server: w.server, deployment: w.deployment }) as unknown as Parameters<typeof verifySpend>[1];
const verify = (app: AppId, file: unknown = read(app)) => verifySpend(file, context(runs[app].b.world));
/** The names of the checks that fail. */
const failing = async (app: AppId, change: (f: any) => void) => { // eslint-disable-line
  const f = read(app);
  change(f);
  return (await verify(app, f)).checks.filter((c) => !c.ok).map((c) => c.id);
};
/** Changes the chain for one look at it. */
async function meanwhile<T>(w: World, change: () => () => void, go: () => Promise<T>): Promise<T> {
  const back = change();
  try {
    return await go();
  } finally {
    back();
  }
}

describe('a good file', () => {
  for (const app of ['conclave', 'veilline'] as const) {
    it(`${app}: every check holds, those of its order among them`, async () => {
      const { checks, notChecked } = await verify(app);
      expect(checks.filter((c) => !c.ok)).toEqual([]);
      expect(checks.filter((c) => c.id.startsWith('order: ')).length).toBeGreaterThan(5);
      expect(checks.map((c) => c.id)).toEqual(expect.arrayContaining(['app', 'transactions', 'new address', 'gas', 'dollars from the order', 'dollars before the order', 'dollars since the order', app === 'conclave' ? 'payment' : 'deposit']));
      // What it cannot see, it says.
      expect(notChecked.find((c) => c.id === 'amounts')?.why).toMatch(/needs a key.*encrypted/);
      expect(notChecked.map((c) => c.id)).toEqual(expect.arrayContaining(['the other team', 'value', 'words']));
    });
    it(`${app}: \`pnpm verify\` reads it as the receipt that it is, and says that it left the rest out`, async () => {
      const { checks, notChecked } = await verifyEvidence(read(app), context(runs[app].b.world));
      expect(checks.every((c) => c.ok)).toBe(true);
      expect(JSON.stringify(notChecked)).toContain('elsewhere');
    });
  }
  it('with a node that forgot the old blocks, says which looks were not possible, and goes by what is there today', async () => {
    const w = runs.veilline.b.world;
    const { checks, notChecked } = await meanwhile(w, () => ((w.noLogs = w.forgetful = true), () => (w.noLogs = w.forgetful = false)), () => verify('veilline'));
    expect(checks.filter((c) => !c.ok)).toEqual([]);
    expect(checks.find((c) => c.id === 'gas')!.detail).toMatch(/of today/);
    expect(notChecked.map((c) => c.id)).toEqual(expect.arrayContaining(['dollars before the order', 'dollars since the order']));
  });
});

describe('a changed file fails', () => {
  const other = '0x000000000000000000000000000000000000dEaD' as Address;
  it('another sender', async () => {
    expect(await failing('conclave', (f) => (f.elsewhere.steps[1].from = other))).toContain('transactions');
    expect(await failing('conclave', (f) => (f.elsewhere.parties.helper = other))).toEqual(expect.arrayContaining(['transactions', 'council']));
    expect(await failing('conclave', (f) => (f.elsewhere.steps[1].by = 'helper'))).toContain('transactions');
    // The file agrees with itself, and only the chain says otherwise.
    expect(await failing('conclave', (f) => {
      f.elsewhere.parties.helper = other;
      for (const s of f.elsewhere.steps) if (s.by === 'helper') s.from = other;
    })).toContain('transactions');
    expect(await failing('veilline', (f) => (f.elsewhere.parties.new = other))).toEqual(expect.arrayContaining(['transactions', 'new address', 'dollars from the order']));
  });
  it('another transaction', async () => {
    const unknown = `0x${'9'.repeat(64)}`;
    expect(await failing('veilline', (f) => (f.elsewhere.steps[2].tx = unknown))).toEqual(expect.arrayContaining(['transactions', 'deposit']));
    expect(await failing('veilline', (f) => ([f.elsewhere.steps[0].tx, f.elsewhere.steps[1].tx] = [f.elsewhere.steps[1].tx, f.elsewhere.steps[0].tx]))).toContain('transactions');
    expect(await failing('conclave', (f) => (f.elsewhere.steps[2].tx = f.elsewhere.steps[1].tx))).toEqual(['spend file']);
    expect(await failing('conclave', (f) => (f.elsewhere.steps[6].tx = f.settle.tx))).toEqual(expect.arrayContaining(['transactions', 'payment']));
  });
  it('another order: that of another run, or one changed number of it', async () => {
    const order = (f: any) => { // eslint-disable-line
      Object.assign(f, { ...read('conclave'), elsewhere: f.elsewhere });
    };
    expect(await failing('veilline', order)).toContain('new address');
    expect((await failing('veilline', (f) => (f.quote.payout = '900000'))).some((c) => c.startsWith('order: '))).toBe(true);
    expect((await failing('veilline', (f) => (f.settle.tx = f.reserve.tx))).length).toBeGreaterThan(1);
    expect(await failing('veilline', (f) => (f.elsewhere.order.release = f.reserve.tx))).toContain('new address');
  });
  it('another contract, council, payee or ciphertext', async () => {
    expect(await failing('veilline', (f) => (f.elsewhere.app.contract = other))).toContain('app');
    expect(await failing('veilline', (f) => (f.elsewhere.steps[2].to = other))).toContain('transactions');
    expect(await failing('conclave', (f) => (f.elsewhere.council = other))).toEqual(expect.arrayContaining(['transactions', 'council', 'treasury']));
    expect(await failing('conclave', (f) => (f.elsewhere.parties.payee = other))).toEqual(expect.arrayContaining(['proposal and votes', 'payment']));
    expect(await failing('conclave', (f) => (f.elsewhere.ciphertexts.paid = f.elsewhere.ciphertexts.moved))).toEqual(['payment']);
  });
  it('other gas, or a step paid by somebody else than it says', async () => {
    expect(await failing('conclave', (f) => (f.elsewhere.gas.leftOfNew = '1'))).toEqual(['gas']);
    expect(await failing('conclave', (f) => (f.elsewhere.gas.words = 'free'))).toEqual(['gas']);
    expect(await failing('conclave', (f) => (f.elsewhere.steps[1].gasPaidFrom = 'nobody'))).toEqual(['transactions']);
    expect(await failing('conclave', (f) => (f.elsewhere.steps[1].gasUsed = '1'))).toEqual(['transactions']);
  });
  it('steps left out or added, amounts not of the script, own checks not passed, a simulation, or nonsense', async () => {
    const bad: ((f: any) => void)[] = [ // eslint-disable-line
      (f) => f.elsewhere.steps.pop(), (f) => f.elsewhere.steps.push(f.elsewhere.steps[0]), (f) => (f.elsewhere.amounts.pay = '150000'), (f) => (f.elsewhere.checks[0].ok = false), (f) => f.elsewhere.checks.pop(),
      (f) => (f.elsewhere.simulated = true), (f) => delete f.elsewhere, (f) => (f.elsewhere.app.id = 'constructor'), (f) => (f.elsewhere.parties.payee = f.elsewhere.parties.helper), (f) => delete f.elsewhere.gas,
      (f) => (f.elsewhere.app.by = 'Binance'), (f) => (f.elsewhere.app.repo = 'https://example.com'), (f) => (f.elsewhere.steps[1].what = 'buys BNB'), (f) => (f.elsewhere.note = 'partners'),
      (f) => (f.elsewhere.partnership = 'x'), (f) => (f.elsewhere.app.endorsed = true), (f) => (f.elsewhere.steps[0].by2 = 'x'), (f) => (f.elsewhere.checks[0].audited = true), (f) => (f.elsewhere.amounts.more = '1'),
    ];
    for (const change of bad) expect(await failing('conclave', change)).toEqual(['spend file']);
    for (const f of [null, 1, 'x', [], {}]) expect((await verify('conclave', f)).checks.map((c) => c.ok)).toEqual([false]);
  });
});

describe('what the chain says against the file', () => {
  const look = async (app: AppId, change: (w: World, a: Address) => () => void) => {
    const w = runs[app].b.world;
    const a = read(app).elsewhere.parties.new as Address;
    return meanwhile(w, () => change(w, a), async () => (await verify(app)).checks.filter((c) => !c.ok).map((c) => c.id));
  };
  it('BNB from elsewhere, before the order or after it', async () => {
    const release = BigInt(read('veilline').settle.block);
    expect(await look('veilline', (w, a) => (w.give(a, 5n, release - 9n), () => w.give(a, -5n, release - 9n)))).toEqual(['gas']);
    expect(await look('veilline', (w, a) => (w.give(a, 5n, release + 1n), () => w.give(a, -5n, release + 1n)))).toEqual(['gas']);
    // It had some, and it was gone again before the release: the balance after the release shows nothing.
    const w = runs.veilline.b.world;
    const a = read('veilline').elsewhere.parties.new as Address;
    const { checks } = await meanwhile(w, () => (w.give(a, 5n, release - 9n), w.give(a, -5n, release), () => (w.give(a, -5n, release - 9n), w.give(a, 5n, release))), () => verify('veilline'));
    expect(checks).toContainEqual({ id: 'gas', ok: false, detail: 'it held 5 wei before the release' });
    // A node that only knows today: less than the order left is wrong, and more says nothing, since anybody can send it any day.
    expect(await look('veilline', (w, a) => (w.give(a, -5n), (w.forgetful = true), () => (w.give(a, 5n), (w.forgetful = false))))).toEqual(['gas']);
    const dust = await meanwhile(w, () => (w.give(a, 5n), (w.forgetful = true), () => (w.give(a, -5n), (w.forgetful = false))), () => verify('veilline'));
    expect(dust.checks.filter((c) => !c.ok)).toEqual([]);
    expect(dust.checks.find((c) => c.id === 'gas')!.detail).toMatch(/is not checked/);
    expect(dust.notChecked).toContainEqual({ id: 'BNB from elsewhere', why: expect.stringMatching(/5 wei more today/) });
  });
  it('dollars from elsewhere, before the order or after it', async () => {
    const own = bench('conclave'); // changes that cannot be taken back: a world of its own
    vi.stubGlobal('fetch', status());
    const text = readFileSync((await start(own)).path, 'utf8');
    const f = JSON.parse(text) as { settle: { block: string }; elsewhere: { parties: { new: Address } } };
    const { new: a } = f.elsewhere.parties;
    own.world.record(DESK, TOKEN, [own.world.mint(a, PAYOUT, DESK, BigInt(f.settle.block) + 1n)], BigInt(f.settle.block) + 1n);
    const { checks } = await verifySpend(JSON.parse(text), context(own.world));
    expect(checks.filter((c) => !c.ok).map((c) => c.id)).toEqual(['dollars since the order']);
    vi.spyOn(own.world, 'handleOf').mockReturnValue(`0x${'7'.repeat(64)}` as Hex);
    expect((await verifySpend(JSON.parse(text), context(own.world))).checks.filter((c) => !c.ok).map((c) => c.id)).toContain('dollars before the order');
  });
  it('a transaction of the new address that the file does not name', async () => {
    expect(await look('veilline', (w, a) => {
      for (const t of w.txs) if (t.from === a) t.nonce++;
      return () => w.txs.forEach((t) => t.from === a && t.nonce--);
    })).toEqual(expect.arrayContaining(['new address']));
  });
  it('a step that failed, another chain, other code or token of the app', async () => {
    const last = read('veilline').elsewhere.steps[2].tx;
    expect(await look('veilline', (w) => ((w.txs.find((t) => t.hash === last)!.ok = false), () => (w.txs.find((t) => t.hash === last)!.ok = true)))).toContain('transactions');
    expect((await look('veilline', (w) => ((w.chainId = 56), () => (w.chainId = 97)))).length).toBeGreaterThan(0);
    const at = APPS.veilline.contract.toLowerCase();
    expect(await look('veilline', (w) => {
      const code = w.codes.get(at)!;
      w.codes.set(at, `${code}00`);
      return () => w.codes.set(at, code);
    })).toEqual(['app']);
    expect(await look('veilline', (w) => (w.tokenOf.set(at, APPS.conclave.contract), () => w.tokenOf.set(at, TOKEN)))).toEqual(['app']);
  });
});

it('a simulated run can never be passed off: its file says so and fails', async () => {
  const state = JSON.parse(readFileSync(`${runs.veilline.b.dir}/state.json`, 'utf8')) as Parameters<typeof evidenceOf>[0];
  const file = evidenceOf(state, null, [], '2026-12-29T00:00:00Z', true);
  expect((await verify('veilline', JSON.parse(JSON.stringify(file)))).checks).toEqual([{ id: 'spend file', ok: false, detail: expect.stringMatching(/simulated/) }]);
});
