// The mock's own token, for /balance: what chain 97 and Zama answer about an address whose key is in a wallet. Development only.
// The stand-in wallet of e2e/wallet.ts hands its transactions to `hold-send`; a real wallet is never offered against the mock.
import { randomBytes } from 'node:crypto';
import { type Address, decodeFunctionData, getAddress, type Hex, isAddressEqual } from 'viem';
import { tokenAbi } from '@cipherramp/protocol/abi';
import { ZERO_HANDLE } from '@cipherramp/protocol/constants';
import { TOKEN } from '../lib/config';
import type { Scenario } from './scenarios';

const hash = () => `0xdeadbeef${randomBytes(28).toString('hex')}` as Hex;
const FINAL_MS = 11_000;
const BLOCK = 150_000_600;
interface Account { handle: Hex; value: bigint; wei: bigint }
interface Sent { from: Address; to: Address; moved: Hex; value: bigint; at: number; scenario: Scenario; applied: boolean }
interface Ledger { accounts: Map<Address, Account>; inputs: Map<Hex, { amount: bigint; from: Address }>; sent: Map<Hex, Sent> }
const ledger = ((globalThis as { __crLedger?: Ledger }).__crLedger ??= { accounts: new Map(), inputs: new Map(), sent: new Map() });

function account(a: Address, scenario: Scenario): Account {
  let x = ledger.accounts.get(a);
  if (!x) {
    x = { handle: scenario === 'hold-never' ? ZERO_HANDLE : hash(), value: scenario === 'hold-never' ? 0n : 310_500n, wei: scenario === 'hold-no-gas' ? 10_000_000_000_000n : 200_000_000_000_000n };
    ledger.accounts.set(a, x);
  }
  return x;
}
/** Makes happen what is final by now. */
function settle(now: number): void {
  for (const s of ledger.sent.values()) {
    if (s.applied || s.scenario === 'hold-lost' || now - s.at < FINAL_MS) continue;
    s.applied = true;
    const from = account(s.from, s.scenario);
    from.wei -= 58_191_400_000_000n;
    if (s.scenario === 'hold-reverts') continue;
    // Like the token: a balance that is too small moves an encrypted 0, and every handle is new.
    s.value = s.scenario === 'hold-zero' || s.value > from.value ? 0n : s.value;
    from.value -= s.value;
    from.handle = hash();
    const to = ledger.accounts.get(s.to) ?? { handle: ZERO_HANDLE, value: 0n, wei: 0n };
    ledger.accounts.set(s.to, { ...to, handle: hash(), value: to.value + s.value });
  }
}

/** Undefined: this is none of the ledger's questions. */
export function hold(what: string, id: string | undefined, body: () => Promise<unknown>, now: number, scenario: Scenario): Promise<unknown> | undefined {
  settle(now);
  const answers: Record<string, () => Promise<unknown>> = {
    'hold-ing': async () => {
      const { handle, wei } = account(getAddress(id!), scenario);
      return { handle, wei: String(wei) };
    },
    'hold-encrypt': async () => {
      const { amount, from } = (await body()) as { amount: string; from: Address };
      const handle = hash();
      ledger.inputs.set(handle, { amount: BigInt(amount), from });
      return { handle, proof: '0xdeadbeef' };
    },
    'hold-cost': async () => {
      const { from } = (await body()) as { from: Address };
      return scenario === 'hold-refused' ? 'refused' : { gas: '582000', price: '100000000', wei: String(account(from, scenario).wei) };
    },
    'hold-send': async () => {
      const t = (await body()) as { from: Address; to: Address; data: Hex; chainId: Hex };
      const { functionName, args } = decodeFunctionData({ abi: tokenAbi, data: t.data });
      if (t.chainId !== '0x61' || !isAddressEqual(t.to, TOKEN) || functionName !== 'confidentialTransfer') throw new Error('the mock token has no such call');
      const input = ledger.inputs.get(args[1] as Hex);
      if (!input || !isAddressEqual(input.from, t.from)) throw new Error('the proof is bound to another sender');
      const tx = hash();
      ledger.sent.set(tx, { from: getAddress(t.from), to: args[0] as Address, moved: hash(), value: input.amount, at: now, scenario, applied: false });
      return { tx };
    },
    'hold-decrypt': async () => {
      const { account: who, handles } = (await body()) as { account: Address; handles: Hex[] };
      const mine = ledger.accounts.get(who);
      const spent = [...ledger.sent.values()].some((s) => s.from === who);
      if (scenario === 'hold-no-right') return { error: 'NotEntitledError' };
      if (scenario === 'hold-zama-down' || (scenario === 'hold-unread' && spent)) return { error: 'unavailable' };
      const values = handles.map((h) => {
        if (h === mine?.handle) return String(mine.value);
        const s = [...ledger.sent.values()].find((x) => x.moved === h && [x.from, x.to].includes(who));
        return s ? String(s.value) : null;
      });
      return values.includes(null) ? { error: 'NotEntitledError' } : { values };
    },
  };
  if (what === 'receipt') {
    const s = ledger.sent.get(id as Hex);
    if (!s) return undefined;
    return Promise.resolve(s.scenario === 'hold-lost' ? null : {
      ok: s.scenario !== 'hold-reverts', block: String(BLOCK), final: s.applied, dripFailed: false, reserved: null, settled: null, cost: '58191400000000',
      transfers: s.scenario === 'hold-reverts' ? [] : [{ from: s.from, to: s.to, amount: s.moved }],
    });
  }
  return answers[what]?.();
}
