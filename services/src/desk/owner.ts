// Owner actions that need encryption, which Foundry scripts cannot do.
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { type Address, createWalletClient, type Hex, http, isAddressEqual, type LocalAccount, type PublicClient } from 'viem';
import { bscTestnet } from 'viem/chains';
import { deskAbi, tokenAbi } from '../bsc/abi.ts';
import { deskChain, gasPrice } from '../bsc/chain.ts';
import { decryptSoon, type Fhe } from '../bsc/fhe.ts';
import { TOKEN, ZERO_HANDLE } from '../core/constants.ts';
import { toJson, writeFileAtomic } from '../core/util.ts';

/** Sends one contract call and waits for it. Throws if it reverts. */
export async function sendCall(client: PublicClient, rpcUrl: string, account: LocalAccount, call: { address: Address; abi: unknown; functionName: string; args: readonly unknown[] }) {
  const wallet = createWalletClient({ account, chain: bscTestnet, transport: http(rpcUrl, { timeout: 60_000 }) });
  const { request } = await client.simulateContract({ ...call, account } as never);
  const hash = (await wallet.writeContract({ ...(request as object), type: 'legacy', gasPrice: await gasPrice(client) } as never)) as Hex;
  const receipt = await client.waitForTransactionReceipt({ hash, timeout: 120_000 });
  if (receipt.status !== 'success') throw new Error(`${call.functionName} reverted: ${hash}`);
  return receipt;
}

export async function decryptFree(client: PublicClient, desk: Address, fhe: Fhe): Promise<bigint> {
  return decryptSoon(fhe, await client.readContract({ address: desk, abi: deskAbi, functionName: 'free' }), desk);
}

export async function ownerBalance(client: PublicClient, owner: Address, fhe: Fhe): Promise<bigint> {
  const handle = await client.readContract({ address: TOKEN, abi: tokenAbi, functionName: 'confidentialBalanceOf', args: [owner] });
  return handle === ZERO_HANDLE ? 0n : decryptSoon(fhe, handle, TOKEN);
}

export interface OwnerContext {
  client: PublicClient;
  rpcUrl: string;
  desk: Address;
  owner: LocalAccount;
  fhe: Fhe;
}

/** Sends an encrypted `deposit` or `withdraw` and checks by decryption that exactly `amount` moved. */
async function move(c: OwnerContext, functionName: 'deposit' | 'withdraw', amount: bigint) {
  const { client, desk, owner, fhe } = c;
  if (!isAddressEqual((await deskChain(client, desk).info()).owner, owner.address)) throw new Error('this key does not own the desk');
  const before = await decryptFree(client, desk, fhe);
  // The token moves nothing, silently, when the source holds too little.
  const available = functionName === 'deposit' ? await ownerBalance(client, owner.address, fhe) : before;
  if (available < amount) throw new Error(`cannot ${functionName} ${amount}: only ${available} base units are there`);
  const { handle, proof } = await fhe.encrypt(amount, desk);
  const receipt = await sendCall(client, c.rpcUrl, owner, { address: desk, abi: deskAbi, functionName, args: [handle, proof] });
  const after = await decryptFree(client, desk, fhe);
  if (after - before !== (functionName === 'deposit' ? amount : -amount)) throw new Error(`the free inventory went from ${before} to ${after} after a ${functionName} of ${amount}`);
  return { tx: receipt.transactionHash, gasUsed: receipt.gasUsed, before, after };
}

/** Moves `amount` from the owner's confidential balance into the desk. */
export async function deposit(c: OwnerContext, amount: bigint) {
  if (!(await c.client.readContract({ address: TOKEN, abi: tokenAbi, functionName: 'isOperator', args: [c.owner.address, c.desk] }))) {
    throw new Error('the desk is not an operator of the owner; run contracts/script/fund.sh first');
  }
  return move(c, 'deposit', amount);
}
/** Moves free inventory back to the owner. */
export const withdraw = (c: OwnerContext, amount: bigint) => move(c, 'withdraw', amount);

/**
 * Lowers the free inventory to `target` for a while. `notePath` remembers what the owner held before, so that
 * `restoreInventory` can undo it later, even after a crash at any point.
 */
export async function lowerInventory(c: OwnerContext, target: bigint, notePath: string): Promise<void> {
  if (existsSync(notePath)) throw new Error(`an earlier withdrawal was not undone yet: ${notePath}`);
  const free = await decryptFree(c.client, c.desk, c.fhe);
  if (free <= target) return;
  const heldBefore = await ownerBalance(c.client, c.owner.address, c.fhe);
  writeFileAtomic(notePath, toJson({ desk: c.desk, heldBefore }), 0o600);
  await withdraw(c, free - target);
}

/** Puts back what `lowerInventory` took out: whatever the owner holds more than before. Null when nothing is to do. */
export async function restoreInventory(c: OwnerContext, notePath: string): Promise<bigint | null> {
  if (!existsSync(notePath)) return null;
  const note = JSON.parse(readFileSync(notePath, 'utf8')) as { desk: Address; heldBefore: string };
  if (!isAddressEqual(note.desk, c.desk)) throw new Error(`${notePath} belongs to desk ${note.desk}`);
  const extra = (await ownerBalance(c.client, c.owner.address, c.fhe)) - BigInt(note.heldBefore);
  if (extra > 0n) await deposit(c, extra);
  rmSync(notePath);
  return extra > 0n ? extra : 0n;
}
