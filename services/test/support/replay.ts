// Records the answers of a chain client, and gives them again without a network.
import { pack, unpack } from './remote.ts';

const keyOf = (method: string, args: unknown[]) => {
  const [a] = args as [Record<string, unknown> | undefined];
  // The ABI is not part of the question.
  return pack([method, ...(method === 'readContract' ? [{ address: a!.address, functionName: a!.functionName, args: a!.args ?? [] }] : args)]);
};
/** Only what the checks look at; a receipt has much more. */
const slim = (method: string, r: unknown) => {
  if (method === 'getTransactionReceipt') {
    const { status, blockNumber, gasUsed, from, to, logs } = r as {
      status: string; blockNumber: bigint; gasUsed: bigint; from: string; to: string | null; logs: { address: string; data: string; topics: string[] }[];
    };
    return { status, blockNumber, gasUsed, from, to, logs: logs.map(({ address, data, topics }) => ({ address, data, topics })) };
  }
  if (method === 'getBlock') return { timestamp: (r as { timestamp: bigint }).timestamp };
  return r;
};
export function recording<T extends object>(target: T, answers: Record<string, unknown>): T {
  return new Proxy(target, {
    get: (t, method: string) => async (...args: unknown[]) => (answers[keyOf(method, args)] = slim(method, await (t as Record<string, (...a: unknown[]) => unknown>)[method]!(...args))),
  });
}
/** Answers from the recording; a question that was not asked then fails, as a node does that does not know the thing. */
export function replaying<T extends object>(answers: Record<string, unknown>): T {
  return new Proxy({} as T, {
    get: (_, method: string) => async (...args: unknown[]) => {
      const key = keyOf(method, args);
      if (!(key in answers)) throw new Error(`not found: ${method}`);
      return unpack(pack(answers[key]));
    },
  });
}
