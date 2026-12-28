// Stand-ins for /balance: a browser wallet (EIP-1193), and chain 97 with Zama as far as that page asks them. Nothing here is real;
// no real wallet was ever tried in these tests.
import { type Address, decodeFunctionData, type Hex, parseAbi } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { tokenAbi } from '@cipherramp/protocol/abi';
import type { Receipt } from '../../lib/chain';
import { PERMIT_DAYS, TOKEN } from '../../lib/config';
import { type Holding, type HoldingDeps, HoldingSession } from '../../lib/holding';
import type { FoundWallet, Provider } from '../../lib/wallet';

export const someone = (): Address => privateKeyToAccount(generatePrivateKey()).address;
export const coded = (code: number, message = 'the wallet said no'): Error => Object.assign(new Error(message), { code });
let n = 0;
export const newHash = (): Hex => `0x${(++n).toString(16).padStart(64, 'a')}`;
/** A promise somebody else settles. */
export function gate<T = void>() {
  let open!: (v: T) => void;
  let fail!: (e: unknown) => void;
  const wait = new Promise<T>((y, no) => ((open = y), (fail = no)));
  return { wait, open, fail };
}

export class StandIn implements Provider {
  calls: { method: string; params?: unknown }[] = [];
  chain = '0x61';
  /** Chains it can switch to. */
  knows = ['0x61', '0x1', '0x38'];
  /** Instead of the usual answer. */
  on1: Record<string, (params: any) => unknown> = {};
  /** False: it changes and tells nobody. */
  speaks = true;
  listeners = new Map<string, Set<(v: unknown) => void>>();
  constructor(public accounts: Address[], public world?: World) {}
  on = (e: string, f: (v: unknown) => void) => void (this.listeners.get(e) ?? this.listeners.set(e, new Set()).get(e)!).add(f);
  removeListener = (e: string, f: (v: unknown) => void) => void this.listeners.get(e)?.delete(f);
  emit(e: string, v: unknown): void {
    if (this.speaks) for (const f of [...(this.listeners.get(e) ?? [])]) f(v);
  }
  select(...accounts: Address[]): void {
    this.accounts = accounts;
    this.emit('accountsChanged', accounts);
  }
  move(chain: string): void {
    this.chain = chain;
    this.emit('chainChanged', chain);
  }
  request = async ({ method, params }: { method: string; params?: any }): Promise<unknown> => {
    this.calls.push({ method, params });
    if (this.on1[method]) return this.on1[method]!(params);
    switch (method) {
      case 'eth_requestAccounts': case 'eth_accounts': return this.accounts;
      case 'eth_chainId': return this.chain;
      case 'wallet_switchEthereumChain':
        if (!this.knows.includes(params[0].chainId)) throw coded(4902, 'Unrecognized chain ID');
        return void this.move(params[0].chainId);
      case 'wallet_addEthereumChain': return void (this.knows.push(params[0].chainId), this.move(params[0].chainId));
      case 'eth_signTypedData_v4': return '0xsigned';
      case 'eth_sendTransaction': return this.world!.take(params[0]);
    }
    throw coded(4200, 'method not supported');
  };
  asked = (method: string) => this.calls.filter((c) => c.method === method);
}

/** Chain 97 and Zama for one token. */
export class World {
  accounts = new Map<Address, { handle: Hex; value: bigint; wei: bigint }>();
  sent = new Map<Hex, { from: Address; to: Address; amount: bigint; moved: Hex }>();
  inputs = new Map<Hex, bigint>();
  chainUp = true;
  zama: 'up' | 'silent' | 'refuses' = 'up';
  permits = 0;
  /** For which accounts a reader was opened. */
  opened: Address[] = [];
  receipts = 0;
  /** Which account's reader was asked for which handles. */
  decrypted: [Address, readonly Hex[]][] = [];
  /** The right to read has ended: the next decryption asks the wallet for a new signature by itself, as Zama's SDK does. */
  lapsed = false;
  /** The same, but only the decryption finds out (Zama's keys have changed). */
  lapsesLate = false;
  since: (bigint | undefined)[] = [];
  /** Other transfers of the token in the same transaction. */
  beside: { from: Address; to: Address; amount: Hex }[] = [];
  /** What the token does with a transfer. */
  token: 'moves' | 'reverts' | 'refuses' | 'does nothing' = 'moves';
  mines = true;
  gas = { gas: 582_000n, price: 100_000_000n };
  /** Something to wait for before the answer. */
  hold: { afterSign?: Promise<unknown>; open?: Promise<unknown>; decrypt?: Promise<unknown>; encrypt?: Promise<unknown>; receipt?: Promise<unknown>; permit?: Promise<unknown>; holding?: Promise<unknown> } = {};
  values = new Map<Hex, bigint>();
  give(a: Address, value: bigint, wei = 200_000_000_000_000n): Address {
    const handle = newHash();
    this.values.set(handle, value);
    this.accounts.set(a, { handle, value, wei });
    return a;
  }
  /** The wallet broadcasts. */
  take(t: { from: Address; to: Address; data: Hex }): Hex {
    const { args } = decodeFunctionData({ abi: tokenAbi, data: t.data });
    const [to, input] = args as [Address, Hex, Hex];
    const asked = this.inputs.get(input)!;
    const from = this.accounts.get(t.from)!;
    const amount = this.token === 'moves' && asked <= from.value ? asked : 0n;
    const [tx, moved] = [newHash(), newHash()];
    this.values.set(moved, amount);
    if (this.token === 'moves') this.give(t.from, from.value - amount, from.wei - 58_200_000_000_000n); // a new handle also when 0 moves
    this.sent.set(tx, { from: t.from, to, amount, moved });
    return tx;
  }
  deps(storage: HoldingDeps['storage'], speed = 1000): HoldingDeps {
    return {
      storage, storageKey: 'test/handed/1', speed,
      chain: {
        receipt: async (tx): Promise<Receipt | null> => {
          this.receipts++;
          await this.hold.receipt;
          if (!this.chainUp) throw new Error('silent');
          const s = this.sent.get(tx);
          if (!s || !this.mines) return null;
          return {
            ok: this.token !== 'reverts', block: 7n, final: true, reserved: null, settled: null, dripFailed: false, cost: 58_200_000_000_000n,
            transfers: this.token === 'reverts' ? [] : [...this.beside, { from: s.from, to: s.to, amount: s.moved }],
          };
        },
      },
      holder: {
        holding: async (a, since) => {
          this.since.push(since);
          await this.hold.holding;
          if (!this.chainUp) throw new Error('silent');
          return this.accounts.get(a) ?? { handle: `0x${'0'.repeat(64)}`, wei: 0n };
        },
        cost: async (a) => (this.token === 'refuses' ? 'refused' : { ...this.gas, wei: this.accounts.get(a)!.wei }),
      },
      open: async (account, wallet) => {
        this.opened.push(account);
        let signed = false;
        const permit = async () => {
          await this.hold.permit;
          if (signed && !this.lapsed) return;
          await wallet({ method: 'eth_signTypedData_v4', params: permitFor(account) });
          this.permits++;
          signed = true;
          this.lapsed = false;
        };
        await this.hold.open;
        return {
          permit,
          decrypt: async (handles) => {
            this.decrypted.push([account, handles]);
            await this.hold.decrypt;
            this.lapsed ||= this.lapsesLate;
            this.lapsesLate = false;
            const before = this.permits;
            await permit();
            if (this.permits > before) await this.hold.afterSign;
            if (this.zama === 'silent') throw new Error('Failed to fetch');
            if (this.zama === 'refuses') throw Object.assign(new Error('wrapped'), { cause: Object.assign(new Error('no'), { name: 'NotEntitledError' }) });
            return handles.map((h) => this.values.get(h)!);
          },
          encrypt: async (amount) => {
            const handle = newHash();
            this.inputs.set(handle, amount);
            await this.hold.encrypt;
            return { handle, proof: '0x01' };
          },
        };
      },
    };
  }
}
/** The message Zama's SDK 3.9.2 has signed (its version 1), as viem hands it to a wallet. */
export const permitFor = (account: Address, message: object = {}, rest: object = {}): [Address, string] => [account, JSON.stringify({
  domain: { name: 'Decryption', version: '1', chainId: 97, verifyingContract: someone() }, primaryType: 'UserDecryptRequestVerification', types: {},
  message: { publicKey: '0x00', contractAddresses: [TOKEN], startTimestamp: '1798000000', durationDays: String(PERMIT_DAYS), extraData: '0x00', ...message }, ...rest,
})];
export const otherAbi = parseAbi(['function approve(address spender, uint256 amount) returns (bool)', 'function confidentialTransferFrom(address from, address to, bytes32 amount, bytes proof) returns (bytes32)']);

export function memory(): Storage & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return { map, getItem: (k) => map.get(k) ?? null, setItem: (k, v) => void map.set(k, v), removeItem: (k) => void map.delete(k), clear: () => map.clear(), key: () => null, length: 0 };
}
export const until = async (what: () => boolean): Promise<void> => {
  for (let i = 0; i < 2000; i++) {
    if (what()) return;
    await new Promise((r) => setTimeout(r, 1));
  }
  throw new Error('it did not come to that');
};
/** A connected page: one account with 0.3105 and gas for a transfer. */
export async function page(more: { value?: bigint; storage?: Storage; speed?: number } = {}) {
  const world = new World();
  const me = world.give(someone(), more.value ?? 310_500n);
  const wallet = new StandIn([me], world);
  const storage = more.storage ?? memory();
  const session = new HoldingSession(world.deps(storage, more.speed));
  /** Every state there was, to see that nothing false was shown even for a moment. */
  const seen: Holding[] = [];
  session.subscribe(() => seen.push(session.snapshot()));
  const found: FoundWallet = { id: 'a', name: 'Stand-in', provider: wallet };
  await session.connect(found);
  return { world, me, wallet, storage, session, found, seen, now: session.snapshot };
}
