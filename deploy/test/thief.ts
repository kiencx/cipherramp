// In the rehearsal: somebody who has the reserver key makes a reservation that no database of ours knows. Local fork only.
//   node deploy/test/thief.ts --rpc … --desk 0x… --key <file with a throwaway key> [--seconds 660] [--amount 1000000]
import { randomBytes } from 'node:crypto';
import type { Address, Hex } from 'viem';
import { bytesToHex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { assertChain } from '../../scripts/environment.ts';
import { deskAbi } from '../../services/src/bsc/abi.ts';
import { makePublicClient } from '../../services/src/bsc/chain.ts';
import { zamaFhe } from '../../services/src/bsc/fhe.ts';
import { options, readSecret } from '../../services/src/core/config.ts';
import { sendCall } from '../../services/src/desk/owner.ts';

const o = options({ rpc: '', desk: '', key: '', seconds: '660', amount: '1000000' });
const client = makePublicClient(o.rpc);
await assertChain(client, false);
const account = privateKeyToAccount(bytesToHex(readSecret(o.key)));
const desk = o.desk as Address;
const { handle, proof } = await zamaFhe(account, o.rpc, true).encrypt(BigInt(o.amount), desk);
const now = Number((await client.getBlock({ blockTag: 'latest' })).timestamp);
const id = () => `0x${randomBytes(32).toString('hex')}` as Hex;
const orderId = id();
await sendCall(client, o.rpc, account, { address: desk, abi: deskAbi, functionName: 'reserve', args: [orderId, account.address, account.address, now + Number(o.seconds), 0n, id(), handle, proof] });
console.log(orderId);
process.exit();
