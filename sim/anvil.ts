// A local chain 97: an Anvil fork with the real cUSDCMock bytecode and storage, in which Zama's host contracts are
// replaced by the cleartext variants from @fhevm/forge (cleartext-stack.jsonl, made by script/CleartextStack.s.sol).
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { type AddressInfo, createServer } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { type Address, createPublicClient, http, toHex } from 'viem';
import { DEFAULT_RPC } from '../services/src/core/constants.ts';
import { waitFor } from '../services/src/core/util.ts';

export interface Sim {
  rpcUrl: string;
  rpc(method: string, params?: unknown[]): Promise<unknown>;
  setBalance(address: Address, wei: bigint): Promise<void>;
  warp(seconds: number): Promise<void>;
  stop(): void;
}

const foundry = (name: string) => {
  const p = join(homedir(), '.foundry/bin', name);
  return existsSync(p) ? p : name;
};

/** A port nobody uses, so that two simulations cannot end up on one chain. */
const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const probe = createServer().once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });

export async function startSim({ forkUrl = process.env.BNB_SMART_CHAIN_TESTNET_RPC_URL ?? DEFAULT_RPC, blockTime = 1 } = {}): Promise<Sim> {
  const port = await freePort();
  // Chain 97 asks 0.1 gwei and has no base fee. Anvil's own default of 1 gwei would make the gas drip look too small.
  const price = ['--gas-price', '100000000', '--block-base-fee-per-gas', '0', '--disable-min-priority-fee'];
  const args = ['--fork-url', forkUrl, '--port', String(port), '--block-time', String(blockTime), '--slots-in-an-epoch', '1', '--silent', ...price];
  const child = spawn(foundry('anvil'), args, { stdio: ['ignore', 'ignore', 'inherit'] });
  const kill = () => child.kill('SIGKILL');
  process.once('exit', kill);
  let exited = false;
  child.once('exit', () => (exited = true));

  const rpcUrl = `http://127.0.0.1:${port}`;
  const client = createPublicClient({ transport: http(rpcUrl, { timeout: 60_000 }) });
  const rpc = (method: string, params: unknown[] = []) => client.request({ method, params } as never) as Promise<unknown>;
  await waitFor('Anvil to start', 60_000, 200, async () => {
    if (exited) throw new Error('Anvil exited; is the port free?');
    return rpc('eth_chainId').catch(() => null);
  });

  const writes = readFileSync(join(import.meta.dirname, 'cleartext-stack.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const slots = new Map<string, string[]>();
  for (const w of writes) {
    if (w.code) await rpc('anvil_setCode', [w.code, w.value]);
    else slots.set(w.store + w.slot, [w.store, w.slot, w.value]);
  }
  for (const args of slots.values()) await rpc('anvil_setStorageAt', args);
  // Decryption permits start at this machine's clock; keep the chain's clock slightly ahead of it.
  await rpc('evm_increaseTime', [15]);
  await rpc('evm_mine');

  return {
    rpcUrl,
    rpc,
    setBalance: async (address, wei) => void (await rpc('anvil_setBalance', [address, toHex(wei)])),
    warp: async (seconds) => {
      await rpc('evm_increaseTime', [seconds]);
      await rpc('evm_mine');
    },
    stop: () => {
      process.off('exit', kill);
      kill();
    },
  };
}
