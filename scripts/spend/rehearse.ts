// The calls of a scenario on the real state of chain 97, in one simulation (`eth_simulateV1`): the other team's real
// contracts, inputs that Zama really encrypted and signed, addresses made up for the moment. Nothing is sent and nothing
// is kept, so no amount can be decrypted, and the last steps of Conclave, which need Zama's signature under the result of
// a real vote, are not in it. What it gives: that a stranger's address can make the calls, and what gas they use.
import { type Address, getContractAddress, type Hex, numberToHex, type PublicClient } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { AMOUNTS, type AppId, APPS, type Call, calls, type StepId } from './apps.ts';
import type { Zama } from './zama.ts';
import { TOKEN } from '../../protocol/constants.ts';

/** An address of ours that got dollars from a recorded order and still has some (web/public/recorded/run.json). In the
 *  simulation the dollars of the made-up address come from there: an order itself cannot be simulated. */
export interface Rehearsed {
  step: StepId | 'arrival';
  ok: boolean;
  gas: bigint;
  error?: string;
}
const nobody = (): Address => privateKeyToAccount(generatePrivateKey()).address;

export async function rehearse(app: AppId, holder: Address, { client, zama, say }: { client: PublicClient; zama: Zama; say: (text: string) => void }): Promise<Rehearsed[]> {
  const [a, b, c] = [nobody(), nobody(), nobody()];
  const list: { step: Rehearsed['step']; from: Address; call: Call }[] = [];
  say('Zama encrypts the inputs; no transaction is made');
  const input = (from: Address, contract: Address, v: bigint | boolean) => zama.encrypt(from, contract, v);
  list.push({ step: 'arrival', from: holder, call: calls.transfer(a, await input(holder, TOKEN, 186_300n)) });
  if (app === 'conclave') {
    const factory = APPS.conclave.contract;
    // The factory's own count of contracts says where the next council will be.
    const council = getContractAddress({ from: factory, nonce: BigInt(await client.getTransactionCount({ address: factory })) });
    const { fund, pay } = AMOUNTS.conclave;
    list.push(
      { step: 'create', from: b, call: calls.create([a, b]) },
      { step: 'fund', from: a, call: calls.transfer(council, await input(a, TOKEN, fund)) },
      { step: 'propose', from: a, call: calls.propose(council, c, await input(a, council, pay)) },
      { step: 'vote', from: a, call: calls.vote(council, 1n, await input(a, council, true)) },
      { step: 'helper-vote', from: b, call: calls.vote(council, 1n, await input(b, council, true)) },
      { step: 'close', from: a, call: calls.close(council, 1n) },
      { step: 'share', from: b, call: calls.share(council) },
    );
  } else {
    const until = Number((await client.getBlock()).timestamp) + 3_600;
    list.push(
      { step: 'open', from: a, call: calls.open() },
      { step: 'operator', from: a, call: calls.operator(until) },
      { step: 'deposit', from: a, call: calls.deposit(await input(a, APPS.veilline.contract, AMOUNTS.veilline.deposit)) },
    );
  }
  // One block for each call, as in a real run: Zama's contracts limit the work of one block.
  const answer = (await client.request({
    method: 'eth_simulateV1',
    params: [{ blockStateCalls: list.map(({ from, call }) => ({ calls: [{ from, to: call.to, data: call.data, gas: numberToHex(5_000_000) }] })) }, 'latest'],
  } as never)) as { calls: { status: Hex; gasUsed: Hex; returnData: Hex; error?: { message?: string } }[] }[];
  return list.map(({ step }, i) => {
    const r = answer[i]!.calls[0]!;
    return { step, ok: r.status === '0x1', gas: BigInt(r.gasUsed), ...(r.status === '0x1' ? {} : { error: `${r.error?.message ?? 'reverted'} ${r.returnData.slice(0, 74)}` }) };
  });
}
