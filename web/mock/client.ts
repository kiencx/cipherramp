// The browser half of the mock: chain 97 and Zama, answered by mock/server.ts. Loaded only by the mock ribbon's page
// switch, never in a production build.
import { ZERO_HANDLE } from '@cipherramp/protocol/constants';
import { type Address, type Hex, parseEther } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import type { DeskReader, HolderChain, OnchainOrder, Receipt } from '../lib/chain';
import { group } from '../lib/format';
import type { OpenHolder, OpenReader, OpenSender } from '../lib/fhe';
import type { Health } from '../lib/health';
import { DESK, PERMIT_DAYS, TOKEN } from '../lib/config';
import { type FoundWallet, isStandIn } from '../lib/wallet';

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
const asker = (fetcher: Fetch) => async (path: string, body?: unknown) => {
  const r = await fetcher(`/api/mock/${path}`, body ? { method: 'POST', body: JSON.stringify(body) } : undefined);
  if (!r.ok) throw new Error('the mock did not answer');
  return r.json();
};
export function mockWorld(fetcher: Fetch = (url, init) => fetch(url, init)): { chain: DeskReader; openReader: OpenReader; openSender: OpenSender; health: Health; holding: { holder: HolderChain; open: OpenHolder; usable: (w: FoundWallet) => boolean } } {
  const ask = asker(fetcher);
  const chain: DeskReader = {
    async info() {
      const j = await ask('info');
      return { ...j, maxOrder: BigInt(j.maxOrder), gasDrip: BigInt(j.gasDrip) };
    },
    async order(id) {
      const j = await ask(`order/${id}`);
      return { ...j, drip: BigInt(j.drip ?? 0) } as OnchainOrder;
    },
    async receipt(tx) {
      const j = await ask(`receipt/${tx}`);
      return j && ({ ...j, block: BigInt(j.block), cost: BigInt(j.cost ?? 0), transfers: j.transfers ?? [] } as Receipt);
    },
    includes: async () => false,
    now: async () => (await ask('now')).now,
    minedAt: async () => (await ask('now')).now * 1000,
    balanceHandle: async (a: Address) => (await ask(`balance/${a}`)).handle,
    gas: async (a: Address) => BigInt((await ask(`gas/${a}`)).wei),
  };
  const openReader: OpenReader = async (key: Hex) => {
    const account = privateKeyToAccount(key).address;
    return {
      async decrypt(handle) {
        if (handle === ZERO_HANDLE) return 0n; // as the SDK does, without asking anybody
        const j = await ask('decrypt', { handle, account });
        if (j.value !== undefined) return BigInt(j.value);
        throw Object.assign(new Error(j.error), { name: j.error });
      },
    };
  };
  const openSender: OpenSender = async (key: Hex) => ({
    async prepare(to, amount) {
      const j = await ask('prepare', { from: privateKeyToAccount(key).address, to, amount: String(amount) });
      if (j.error) throw new Error(j.error);
      return j as { raw: Hex; tx: Hex };
    },
    spent: async () => (await ask(`spent/${privateKeyToAccount(key).address}`)).spent,
    broadcast: async (raw) => void (await ask('broadcast', { raw })),
  });
  const probe = (id: string, name: string, words: (j: { block: number; tip: number }) => string) => ({
    id, name,
    ask: async () => {
      const j = await ask('health');
      if (j.down.includes(id)) throw new Error('down');
      return words(j);
    },
  });
  const health: Health = {
    probes: [
      probe('rpc-0', 'BNB Chain testnet (mock)', (j) => `block ${group(j.block)}`), probe('zama', 'Zama’s relayer (mock)', () => 'answers'),
      probe('zcash', 'Zcash testnet (mock)', (j) => `block ${group(j.tip)}`),
    ],
    async accounts() {
      const { accounts: a } = await ask('health');
      const names = [['Desk contract', 'gives each order its gas'], ['Reserver', 'pays for locks'], ['Settler', 'pays for releases']] as const;
      return { ...a, gas: names.map(([name, use], i) => ({ name, use, address: DESK, wei: parseEther(a.gas[i]) })) };
    },
  };
  const holder: HolderChain = {
    async holding(a) {
      const j = await ask(`hold-ing/${a}`);
      return { handle: j.handle, wei: BigInt(j.wei) };
    },
    async cost(from, data) {
      const j = await ask('hold-cost', { from, data });
      return j === 'refused' ? j : { gas: BigInt(j.gas), price: BigInt(j.price), wei: BigInt(j.wei) };
    },
  };
  /** Zama's part: the same message to sign as the SDK's, and then the mock's ledger. */
  const open: OpenHolder = async (account, wallet) => {
    let signed = false;
    return {
      async permit() {
        if (signed) return;
        const message = { publicKey: '0xdeadbeef', contractAddresses: [TOKEN], startTimestamp: String(Math.floor(Date.now() / 1000)), durationDays: String(PERMIT_DAYS), extraData: '0x00' };
        const typed = { domain: { name: 'Decryption', version: '1', chainId: 97, verifyingContract: DESK }, primaryType: 'UserDecryptRequestVerification', types: {}, message };
        await wallet({ method: 'eth_signTypedData_v4', params: [account, JSON.stringify(typed)] });
        signed = true;
      },
      async decrypt(handles) {
        const j = await ask('hold-decrypt', { account, handles });
        if (j.error) throw Object.assign(new Error(j.error), { name: j.error });
        return (j.values as string[]).map(BigInt);
      },
      async encrypt(amount, _, from) {
        await new Promise((r) => setTimeout(r, 400));
        return ask('hold-encrypt', { amount: String(amount), from });
      },
    };
  };
  return { chain, openReader, openSender, health, holding: { holder, open, usable: isStandIn } };
}
