// Encryption and user decryption through @zama-fhe/sdk. The same code runs live and in the local simulation; only
// the SDK's transport differs: node() talks to Zama's relayer and key management network, cleartext() reads the
// plaintext store of the simulated host contracts (sim/) after the same on-chain permission checks.
import { MemoryStorage, ZamaSDK } from '@zama-fhe/sdk';
import { bscTestnet as zamaBscTestnet } from '@zama-fhe/sdk/chains';
import { cleartext, node } from '@zama-fhe/sdk/node';
import { createConfig } from '@zama-fhe/sdk/viem';
import { type Address, createPublicClient, createWalletClient, type Hex, http, type LocalAccount } from 'viem';
import { bscTestnet } from 'viem/chains';
import { HOST } from '../core/constants.ts';
import { sleep, within } from '../core/util.ts';

export interface Encrypted {
  handle: Hex;
  proof: Hex;
}
export interface Fhe {
  /** Encrypts a uint64 that only `contract` can take in, and only in a call from this account. */
  encrypt(value: bigint, contract: Address): Promise<Encrypted>;
  /** Throws when the value is not ready yet or this account may not read it. Never returns a guess. */
  decrypt(handle: Hex, contract: Address): Promise<bigint>;
  close(): void;
}

/** The first encryption downloads Zama's key and took up to half a minute; the SDK itself has no limit for either. */
export const ENCRYPT_MS = 120_000;
const DECRYPT_MS = 60_000;

/** The SDK, and an encryption without a time limit. Encrypting needs the address of the account and never its key; decrypting needs the key. */
export function zamaEncrypt(account: LocalAccount | Address, rpcUrl: string, simulated: boolean) {
  const transport = http(rpcUrl, { timeout: 60_000 });
  const chain = simulated
    ? { ...zamaBscTestnet, network: rpcUrl, executorAddress: HOST.executor.address }
    : { ...zamaBscTestnet, network: rpcUrl };
  const sdk = new ZamaSDK(
    createConfig({
      chains: [chain],
      publicClient: createPublicClient({ chain: bscTestnet, transport }),
      walletClient: createWalletClient({ account, chain: bscTestnet, transport }),
      storage: new MemoryStorage(),
      relayers: { [chain.id]: simulated ? cleartext() : node() },
    }),
  );
  const userAddress = typeof account === 'string' ? account : account.address;
  return {
    sdk,
    async encrypt(value: bigint, contractAddress: Address): Promise<Encrypted> {
      const r = await sdk.encrypt({ values: [{ value, type: 'euint64' }], contractAddress, userAddress });
      return { handle: r.encryptedValues[0] as Hex, proof: r.inputProof as Hex };
    },
  };
}

/** Encrypting on the thread that calls keeps it from everything else for seconds: a process that answers others uses `encryptThread`. */
export function zamaFhe(account: LocalAccount, rpcUrl: string, simulated: boolean): Fhe {
  const { sdk, encrypt } = zamaEncrypt(account, rpcUrl, simulated);
  return {
    encrypt: (value, contract) => within(ENCRYPT_MS, 'an encryption', encrypt(value, contract)),
    async decrypt(encryptedValue, contractAddress) {
      // Without the signal the SDK goes on asking Zama for an hour after we stopped waiting.
      const values = (await within(DECRYPT_MS, 'a decryption', sdk.decryption.decryptValues([{ encryptedValue, contractAddress }], { signal: AbortSignal.timeout(DECRYPT_MS + 1000) }))) as Record<string, unknown>;
      const v = values[encryptedValue];
      if (typeof v !== 'bigint') throw new Error('the decryption returned no value');
      return v;
    },
    close: () => sdk.terminate?.(),
  };
}

/** Decrypts with retries: right after a transaction the network may not have the value yet. */
export async function decryptSoon(fhe: Fhe, handle: Hex, contract: Address, timeoutMs = 60_000, firstWaitMs = 1000): Promise<bigint> {
  const until = Date.now() + timeoutMs;
  for (let wait = firstWaitMs; ; wait = Math.min(wait * 2, 8000)) {
    try {
      return await fhe.decrypt(handle, contract);
    } catch (e) {
      if (Date.now() + wait > until) throw new Error(`could not decrypt: ${(e as Error).message}`, { cause: e });
      await sleep(wait);
    }
  }
}
