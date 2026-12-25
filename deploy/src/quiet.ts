// Ends as soon as no run is under way, or after the given seconds with code 1. For cr-release.
import { askStatus } from './machine.ts';
import { sleep } from '../../services/src/core/util.ts';

const until = Date.now() + Number(process.argv[2] ?? 240) * 1000;
for (;;) {
  const running = await askStatus().then((s) => s.queue.running, () => 0); // a desk that does not answer runs nothing
  if (running === 0) break;
  if (Date.now() > until) {
    console.log(`${running} run(s) still under way; they go on after the restart`);
    process.exitCode = 1;
    break;
  }
  await sleep(3000);
}
process.exit();
