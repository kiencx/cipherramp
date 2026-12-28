// SIMULATED chain and Zama. The process ends at every single operation in turn; the next start must end the run and send no step twice.
import { afterEach, beforeEach, it, vi } from 'vitest';
import { killAtEach, status } from './support/drive.ts';

// The kill is of the process, not of the disk: waiting for the disk thousands of times would show nothing more.
vi.mock('node:fs', async (real) => ({ ...(await real<typeof import('node:fs')>()), fsyncSync: () => {} }));
beforeEach(() => void vi.stubGlobal('fetch', status()));
afterEach(() => void vi.unstubAllGlobals());

it('conclave, killed at every operation, part 1 of 3', () => killAtEach('conclave', 0, 3, 150), 300_000);
