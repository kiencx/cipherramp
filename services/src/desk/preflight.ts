// Checks before a run: DESIGN section 12, item 6.
import { type Address, formatEther, isAddressEqual, type PublicClient } from 'viem';
import { hcuAbi, tokenAbi, versionAbi } from '../bsc/abi.ts';
import type { DeskChain } from '../bsc/chain.ts';
import { CHAIN_ID, HOST, RELAYER_KEY_URL, TOKEN } from '../core/constants.ts';
import { errorText } from '../core/util.ts';
import type { Lightwalletd } from '../zcash/lightwalletd.ts';
import type { WalletInfo } from '../zcash/types.ts';
import type { Checked } from './verify.ts';

/** Fifteen reservations as measured in G1 (668,150 gas at 0.1 gwei), or six transactions of 1.5 million gas. */
const MIN_ROLE_BALANCE = 1_000_000_000_000_000n;

export interface PreflightInput {
  client: PublicClient;
  chain: DeskChain;
  server: Lightwalletd;
  /** Null: the wallet is not opened for this check; the watcher refuses one with a spending key when it starts. */
  watch: WalletInfo | null;
  roles: { owner: Address; reserver: Address; settler: Address; quoteSigner: Address };
  free: () => Promise<bigint>;
  payout: bigint;
  simulated: boolean;
}

export async function preflight(p: PreflightInput): Promise<Checked[]> {
  const out: Checked[] = [];
  const check = async (id: string, f: () => Promise<{ ok: boolean; detail: string }>) => {
    out.push({ id, ...(await f().catch((e) => ({ ok: false, detail: errorText(e) }))) });
  };
  const { client, chain, roles } = p;
  await check('chain id', async () => {
    const id = await client.getChainId();
    return { ok: id === CHAIN_ID, detail: String(id) };
  });
  for (const [name, h] of Object.entries(HOST)) {
    await check(`host contract ${name}`, async () => {
      const v = await client.readContract({ address: h.address, abi: versionAbi, functionName: 'getVersion' });
      return { ok: v === h.version, detail: v };
    });
  }
  await check('HCU allowlist off', async () => {
    const on = await client.readContract({ address: HOST.hcuLimit.address, abi: hcuAbi, functionName: 'isAllowlistActivated' });
    return { ok: !on, detail: on ? 'on: FHE calls of a new contract would fail' : 'off' };
  });
  await check('token not paused', async () => {
    const paused = await client.readContract({ address: TOKEN, abi: tokenAbi, functionName: 'paused' });
    return { ok: !paused, detail: paused ? 'paused' : 'not paused' };
  });
  await check('relayer', async () => {
    if (p.simulated) return { ok: true, detail: 'not used: simulated' };
    const { status } = await fetch(RELAYER_KEY_URL, { signal: AbortSignal.timeout(20_000) });
    return { ok: status === 200, detail: `HTTP ${status}` };
  });
  await check('lightwalletd', async () => {
    const i = await p.server.info();
    return { ok: i.chain === 'test', detail: `chain ${i.chain}, height ${i.height}` };
  });
  const { watch } = p;
  if (watch) await check('watch-only wallet', async () => ({ ok: watch.has_spend_key === false, detail: watch.has_spend_key ? 'holds a spending key' : 'no spending key' }));
  await check('desk roles', async () => {
    const i = await chain.info();
    const wrong = (Object.keys(roles) as (keyof typeof roles)[]).filter((r) => !isAddressEqual(i[r], roles[r]));
    if (wrong.length) return { ok: false, detail: `the keys do not match the desk: ${wrong.join(', ')}` };
    const distinct = new Set(Object.values(roles).map((a) => a.toLowerCase())).size === 4;
    if (!distinct) return { ok: false, detail: 'two roles share an address' };
    if (!isAddressEqual(i.token, TOKEN)) return { ok: false, detail: 'the desk uses another token' };
    return { ok: !i.paused, detail: i.paused ? 'the desk is paused' : 'match, distinct' };
  });
  await check('desk not on the token deny list', async () => {
    const blocked = await chain.isBlocked(chain.desk);
    return { ok: !blocked, detail: blocked ? 'blocked, or the list cannot be read' : 'not blocked' };
  });
  // The owner lowers and restores the inventory of case e2, and has to be able to act at any time after that.
  for (const r of ['owner', 'reserver', 'settler'] as const) {
    await check(`${r} funded`, async () => {
      const b = await client.getBalance({ address: roles[r] });
      return { ok: b >= MIN_ROLE_BALANCE, detail: `${formatEther(b)} tBNB` };
    });
  }
  await check('desk gas', async () => {
    const [b, i] = await Promise.all([client.getBalance({ address: chain.desk }), chain.info()]);
    return { ok: b >= i.gasDrip, detail: `${formatEther(b)} tBNB, one order takes ${formatEther(i.gasDrip)}` };
  });
  await check('free inventory', async () => {
    const free = await p.free();
    return { ok: free >= p.payout, detail: `${free} base units, needed ${p.payout}` };
  });
  return out;
}
