import type { PublicClient } from 'viem';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HOST, TOKEN } from '../../src/core/constants.ts';
import { preflight, type PreflightInput } from '../../src/desk/preflight.ts';
import { DESK, FakeDesk, OWNER, QUOTE_SIGNER, RESERVER, SETTLER } from '../support/fakes.ts';

/** What the chain and the servers say when everything is in order; each test spoils one thing. */
const healthy = () => ({
  chainId: 97, allowlist: false, tokenPaused: false, relayer: 200, lightwalletd: 'test', info: { address: 'utest1x', birthday: 1, has_spend_key: false },
  versions: Object.fromEntries(Object.values(HOST).map((h) => [h.address, h.version])) as Record<string, string>,
  balances: { [RESERVER.address]: 10n ** 15n, [SETTLER.address]: 10n ** 15n, [OWNER.address]: 10n ** 15n, [DESK]: 500_000_000_000_000n } as Record<string, bigint>,
  roles: { owner: OWNER.address, reserver: RESERVER.address, settler: SETTLER.address, quoteSigner: QUOTE_SIGNER.address },
  chain: new FakeDesk(), free: 124_200n as bigint | Error, simulated: false,
});
type World = ReturnType<typeof healthy>;

async function run(w: World) {
  const client = {
    getChainId: async () => w.chainId,
    getBalance: async ({ address }: { address: string }) => w.balances[address],
    async readContract({ address, functionName }: { address: string; functionName: string }) {
      if (functionName === 'getVersion') {
        if (!w.versions[address]) throw new Error('no contract there');
        return w.versions[address];
      }
      if (functionName === 'isAllowlistActivated' && address === HOST.hcuLimit.address) return w.allowlist;
      if (functionName === 'paused' && address === TOKEN) return w.tokenPaused;
      throw new Error(`unexpected question: ${functionName}`);
    },
  } as unknown as PublicClient;
  vi.stubGlobal('fetch', async () => {
    if (!w.relayer) throw new Error('no route to host');
    return { status: w.relayer };
  });
  const input: PreflightInput = {
    client, chain: w.chain, server: { info: async () => ({ chain: w.lightwalletd, branch: '', height: 5 }) } as PreflightInput['server'], watch: w.info,
    roles: w.roles, payout: 124_200n, simulated: w.simulated,
    free: async () => {
      if (w.free instanceof Error) throw w.free;
      return w.free;
    },
  };
  return preflight(input);
}

describe('preflight (DESIGN section 12, item 6)', () => {
  beforeEach(() => void vi.unstubAllGlobals());
  afterEach(() => void vi.unstubAllGlobals());

  it('passes when everything is in order, at the very limits', async () => {
    const checks = await run(healthy());
    expect(checks.filter((c) => !c.ok)).toEqual([]);
    expect(checks).toHaveLength(18);
    expect(new Set(checks.map((c) => c.id)).size).toBe(18);
  });

  it.each([
    ['chain id', (w) => (w.chainId = 56)],
    ...Object.entries(HOST).map(([name, h]) => [`host contract ${name}`, (w: World) => (w.versions[h.address] = `${h.version}-next`)]),
    ['host contract acl', (w) => delete w.versions[HOST.acl.address]],
    ['HCU allowlist off', (w) => (w.allowlist = true)],
    ['token not paused', (w) => (w.tokenPaused = true)],
    ['relayer', (w) => (w.relayer = 503)],
    ['relayer', (w) => (w.relayer = 0)],
    ['lightwalletd', (w) => (w.lightwalletd = 'main')],
    ['watch-only wallet', (w) => (w.info.has_spend_key = true)],
    ['desk roles', (w) => (w.roles.settler = OWNER.address)],
    ['desk roles', (w) => (w.chain.over = { quoteSigner: (w.roles.quoteSigner = RESERVER.address) })],
    ['desk roles', (w) => (w.chain.over = { token: OWNER.address })],
    ['desk roles', (w) => (w.chain.over = { paused: true })],
    ['desk not on the token deny list', (w) => w.chain.blocked.add(DESK.toLowerCase())],
    ['desk not on the token deny list', (w) => (w.chain.unreadable = true)],
    ['owner funded', (w) => (w.balances[OWNER.address] = 10n ** 15n - 1n)],
    ['reserver funded', (w) => (w.balances[RESERVER.address] = 10n ** 15n - 1n)],
    ['settler funded', (w) => (w.balances[SETTLER.address] = 0n)],
    ['desk gas', (w) => (w.balances[DESK] = 499_999_999_999_999n)],
    ['free inventory', (w) => (w.free = 124_199n)],
    ['free inventory', (w) => (w.free = new Error('could not decrypt'))],
  ] as [string, (w: World) => unknown][])('fails on %s alone', async (id, spoil) => {
    const w = healthy();
    spoil(w);
    const failed = (await run(w)).filter((c) => !c.ok);
    expect(failed.map((c) => c.id)).toEqual([id]);
    expect(failed[0]!.detail.length).toBeGreaterThan(0);
  });

  it('does not need the relayer in a simulation, and says so', async () => {
    const w = healthy();
    Object.assign(w, { simulated: true, relayer: 0 });
    expect((await run(w)).find((c) => c.id === 'relayer')).toEqual({ id: 'relayer', ok: true, detail: 'not used: simulated' });
  });
});
