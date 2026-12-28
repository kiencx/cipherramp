// What the order does when a server was slow, without a server: which check it asks for again, and what it tells the operator.
import { describe, expect, it, vi } from 'vitest';
import { advice, askAgain } from '../spend/order.ts';

const session = () => ({ checkLock: vi.fn(), checkLockAfterwards: vi.fn(), checkArrival: vi.fn(), checkProof: vi.fn() });
const at = (pay: string, lock: string, arrival = 'waiting', proof = 'waiting') => ({ pay, lock: { state: lock }, arrival: { state: arrival }, proof: { state: proof } });

describe('asking again', () => {
  it('before the payment, all checks of the lock', () => {
    const x = session();
    askAgain(x, at('no', 'unavailable'));
    expect([x.checkLock, x.checkLockAfterwards].map((f) => f.mock.calls.length)).toEqual([1, 0]);
  });
  it('after it, never the checks that refuse an order which is no longer only reserved', () => {
    const x = session();
    askAgain(x, at('asked', 'unavailable'));
    expect([x.checkLock, x.checkLockAfterwards].map((f) => f.mock.calls.length)).toEqual([0, 1]);
  });
  it('only what had no answer', () => {
    const x = session();
    askAgain(x, at('asked', 'ok', 'unavailable', 'unavailable'));
    expect(Object.values(x).map((f) => f.mock.calls.length)).toEqual([0, 0, 1, 1]);
    askAgain(x, at('asked', 'ok', 'checking', 'ok'));
    expect(Object.values(x).map((f) => f.mock.calls.length)).toEqual([0, 0, 1, 1]);
  });
});
it('does not tell anybody to leave a folder whose address may have been paid', () => {
  expect(advice({ pay: 'no' })).toMatch(/new --state/);
  expect(advice({ pay: 'asked' })).toMatch(/same command with the same --state/);
});
