// How long a process that encrypts answers nobody: the longest pause of its event loop while several encryptions run.
//   node --no-warnings scripts/measure-encrypt.ts [--on thread|caller] [--orders 3]
// `caller` is how it was before 26 December 2026. Zama's real library, for the desk on chain 97. It needs no key: only
// public servers are read, and what is encrypted is thrown away.
import { EncryptThread } from '../services/src/bsc/encrypt-thread.ts';
import { zamaEncrypt } from '../services/src/bsc/fhe.ts';
import { LIVE_DEPLOYMENT, LIVE_RPC, loadDeployment, options } from '../services/src/core/config.ts';
import { sleep, toJson } from '../services/src/core/util.ts';

const { on, orders } = options({ on: 'thread', orders: '3' });
if (on !== 'thread' && on !== 'caller') throw new Error('--on is thread or caller');
const { desk, roles } = loadDeployment(LIVE_DEPLOYMENT);
const address = roles.at(0)!.reserver;
const thread = on === 'thread' ? new EncryptThread({ address, rpcUrl: LIVE_RPC, simulated: false }) : null;
const { encrypt } = thread ? { encrypt: thread.encrypt.bind(thread) } : zamaEncrypt(address, LIVE_RPC, false);

let last = performance.now();
let longest = 0;
let peak = 0;
const look = () => {
  const now = performance.now();
  longest = Math.max(longest, now - last);
  last = now;
  peak = Math.max(peak, process.memoryUsage.rss());
};
setInterval(look, 10).unref();
const seconds = (ms: number) => Math.round(ms / 10) / 100;
async function step(n: number) {
  await sleep(50);
  longest = 0;
  const from = performance.now();
  const each = await Promise.all(Array.from({ length: n }, async (_, i) => {
    const { proof } = await encrypt(1_000_000n + BigInt(i), desk);
    if (proof.length < 100) throw new Error('no proof came back');
    return seconds(performance.now() - from);
  }));
  look();
  return { encryptions: n, doneAfterSeconds: each, longestPauseSeconds: seconds(longest) };
}
const before = Math.round(process.memoryUsage.rss() / 1e6);
const first = await step(1); // loads the library and Zama's key
const together = await step(Number(orders));
console.log(toJson({ on, node: process.version, cpus: navigator.hardwareConcurrency, first, together, rssMb: { before, peak: Math.round(peak / 1e6) } }));
thread?.close();
process.exit();
