// The thread of encrypt-thread.ts. It is told an address, an RPC server and what to encrypt, and never a key.
import { parentPort, workerData } from 'node:worker_threads';
import { errorText } from '../core/util.ts';
import type { Answered, Asked, ThreadData } from './encrypt-thread.ts';
import { zamaEncrypt } from './fhe.ts';

const { address, rpcUrl, simulated } = workerData as ThreadData;
const { encrypt } = zamaEncrypt(address, rpcUrl, simulated);
parentPort!.on('message', ({ id, value, contract }: Asked) => {
  encrypt(value, contract).then(
    (done) => parentPort!.postMessage({ id, done } satisfies Answered),
    (e) => parentPort!.postMessage({ id, error: errorText(e) } satisfies Answered),
  );
});
