// What scripts/spend-elsewhere.ts needs of Zama's network: encrypted inputs, a decryption with the key of an address, and
// the signed public result of a vote. Everything goes through the SDK setup of services/src/bsc/fhe.ts.
import { type Address, getAddress, type Hex, type LocalAccount } from 'viem';
import { decryptSoon, ENCRYPT_MS, zamaEncrypt, zamaFhe } from '../../services/src/bsc/fhe.ts';
import { within } from '../../services/src/core/util.ts';
import type { Input } from './apps.ts';

export interface Zama {
  /** An encrypted input that only `contract` can take in, and only from `sender`. Needs no key and sends nothing to a chain. */
  encrypt(sender: Address, contract: Address, value: bigint | boolean): Promise<Input>;
  /** Asks again for a while: right after a transaction the network may not have the value yet. */
  decrypt(account: LocalAccount, handle: Hex, contract: Address): Promise<bigint>;
  /** The value of a handle that a contract has opened to everybody, with the signatures the contract asks for. */
  opened(handle: Hex): Promise<{ value: unknown; cleartexts: Hex; proof: Hex }>;
}

export function liveZama(rpcUrl: string): Zama {
  const senders = new Map<Address, ReturnType<typeof zamaEncrypt>>();
  const of = (address: Address) => {
    const a = getAddress(address);
    if (!senders.has(a)) senders.set(a, zamaEncrypt(a, rpcUrl, false));
    return senders.get(a)!;
  };
  return {
    async encrypt(sender, contractAddress, value) {
      const { sdk } = of(sender);
      const values = typeof value === 'boolean' ? [{ value, type: 'ebool' as const }] : [{ value, type: 'euint64' as const }];
      const r = await within(ENCRYPT_MS, 'an encryption', sdk.encrypt({ values, contractAddress, userAddress: getAddress(sender) }));
      return { handle: r.encryptedValues[0] as Hex, proof: r.inputProof as Hex };
    },
    async decrypt(account, handle, contract) {
      const fhe = zamaFhe(account, rpcUrl, false);
      try {
        return await decryptSoon(fhe, handle, contract, 180_000);
      } finally {
        fhe.close();
      }
    },
    async opened(handle) {
      // Any address will do: the value is public, and nothing is signed for it.
      const { sdk } = of('0x000000000000000000000000000000000000dEaD');
      const r = await within(60_000, 'the result of the vote', sdk.decryption.decryptPublicValues([handle]));
      return { value: r.clearValues[handle], cleartexts: r.abiEncodedClearValues, proof: r.decryptionProof };
    },
  };
}
