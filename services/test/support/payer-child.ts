// One payer process over a wallet and a network served by the test. Kills itself with SIGKILL at the step `killAt`.
//   node payer-child.ts <url> <payer database> <killAt or ''>
import { Payer } from '../../src/zcash/payer.ts';
import type { Scan } from '../../src/zcash/types.ts';
import { txid } from './fakes.ts';
import type { FakePayerWallet, FakeNetwork } from './payer.ts';
import { remote } from './remote.ts';

const [url, path, killAt] = [process.argv[2]!, process.argv[3]!, process.argv[4]];
const far = remote<FakePayerWallet & FakeNetwork & { scanNow(): Promise<Scan> }>(url);
let scan = await far.scanNow();
const wallet = {
  get scan() {
    return scan;
  },
  async list() {
    const list = await far.list();
    scan = await far.scanNow();
    return list;
  },
  build: (to: string, zat: bigint, memo: string) => far.build(to, zat, memo),
  broadcast: (id: string) => far.broadcast(id),
};
const tell = (m: string) => new Promise<void>((r) => process.send!(m, () => r()));
const payer = new Payer(path, wallet, far, {
  pollMs: 5,
  onStep: (label) => {
    if (label === killAt) process.kill(process.pid, 'SIGKILL');
    void tell(label);
  },
});
const r = await payer.pay({ orderId: `0x${txid(1)}`, to: 'utest1desk', zat: 20_000n, memo: `CR1:${txid(1)}`, payByHeight: 1_000_000 });
await tell(`${r.kind} ${r.attempts}`);
process.exit();
