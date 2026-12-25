// What /status shows that is not the desk's own word: this browser asks each public service itself.
import { type Address, createPublicClient, http, type PublicClient } from 'viem';
import { bscTestnet } from 'viem/chains';
import type { Api } from './api';
import { publicClient } from './chain';
import { DESK } from './config';
import { RELAYER_URL, RPC_URLS } from './endpoints';
import { group } from './format';
import { deskAbi } from '@cipherramp/protocol/abi';

export interface Probe {
  id: string;
  name: string;
  /** Resolves to a few words about the answer; throws when there is none. */
  ask(): Promise<string>;
}
export interface Accounts {
  paused: boolean;
  openOrders: number;
  gas: { name: string; address: Address; wei: bigint; use: string }[];
}
export interface Health {
  probes: Probe[];
  accounts(): Promise<Accounts>;
}

export function realHealth(api: Api, client: PublicClient = publicClient()): Health {
  return {
    probes: [
      ...RPC_URLS.map((url, i) => ({
        id: `rpc-${i}`, name: `BNB Chain testnet, ${new URL(url).hostname}`,
        ask: async () => `block ${group(Number(await createPublicClient({ chain: bscTestnet, transport: http(url, { timeout: 8_000, retryCount: 0 }) }).getBlockNumber()))}`,
      })),
      {
        id: 'zama', name: 'Zama’s relayer (decryption and encryption)',
        ask: async () => {
          const r = await fetch(`${RELAYER_URL}/v2/keyurl`, { cache: 'no-store', signal: AbortSignal.timeout(8_000) });
          if (!r.ok) throw new Error(`it answered ${r.status}`);
          return 'answers';
        },
      },
      { id: 'zcash', name: 'Zcash testnet, testnet.zec.rocks (asked by this site)', ask: async () => `block ${group(await api.zcashTip())}` },
    ],
    async accounts() {
      const read = <F extends 'reserver' | 'settler' | 'paused' | 'openOrders'>(functionName: F) => client.readContract({ address: DESK, abi: deskAbi, functionName });
      const [reserver, settler, paused, openOrders] = await Promise.all([read('reserver'), read('settler'), read('paused'), read('openOrders')]);
      const who = [
        { name: 'Desk contract', address: DESK, use: 'gives each order its gas' }, { name: 'Reserver', address: reserver as Address, use: 'pays for locks' },
        { name: 'Settler', address: settler as Address, use: 'pays for releases' },
      ];
      const gas = await Promise.all(who.map(async (w) => ({ ...w, wei: await client.getBalance({ address: w.address }) })));
      return { paused: paused as boolean, openOrders: Number(openOrders), gas };
    },
  };
}
