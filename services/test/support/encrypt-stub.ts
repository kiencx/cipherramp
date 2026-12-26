// In the place of encrypt-worker.ts: computes without a break, as Zama's library does, or fails in the way it is told to.
import { parentPort, threadId, workerData } from 'node:worker_threads';
import type { Answered, Asked } from '../../src/bsc/encrypt-thread.ts';

export const [DIES, THROWS, HANGS, REFUSES, SHOWS] = [1_000_001n, 1_000_002n, 1_000_003n, 1_000_004n, 1_000_005n];
parentPort?.on('message', ({ id, value }: Asked) => {
  if (value === DIES) process.exit(3);
  if (value === THROWS) throw new Error('out of memory');
  if (value === REFUSES) return parentPort!.postMessage({ id, error: 'the relayer is not answering' } satisfies Answered);
  const until = performance.now() + (value === HANGS ? Infinity : value === SHOWS ? 0 : Number(value));
  while (performance.now() < until);
  parentPort!.postMessage({ id, done: { handle: `0x${threadId}`, proof: value === SHOWS ? (JSON.stringify(workerData) as '0x') : '0x' } } satisfies Answered);
});
