// Records what both chains answer while the live evidence files are verified, for the offline test of verify.ts.
// Reads public data only; needs no key and sends nothing.
//   node scripts/record-verify.ts evidence/<file>.json ...      writes services/test/fixtures/verify-live.json
// The fixture holds the first file of each case; the answers cover all files named.
import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { PublicClient } from 'viem';
import { makePublicClient } from '../services/src/bsc/chain.ts';
import { LIGHTWALLETD, LIVE_DEPLOYMENT, LIVE_RPC, loadDeployment, REPO } from '../services/src/core/config.ts';
import { writeFileAtomic } from '../services/src/core/util.ts';
import { verifyEvidence } from '../services/src/desk/verify.ts';
import { Lightwalletd } from '../services/src/zcash/lightwalletd.ts';
import type { ZcashServer } from '../services/src/zcash/types.ts';
import { pack } from '../services/test/support/remote.ts';
import { recording } from '../services/test/support/replay.ts';

const answers: Record<string, unknown> = {};
const server = new Lightwalletd(LIGHTWALLETD);
const files = process.argv.slice(2);
if (!files.length) throw new Error('name the evidence files');
const evidence = files.map((f) => JSON.parse(readFileSync(f, 'utf8')) as Record<string, unknown>);
for (const e of evidence) {
  const { checks } = await verifyEvidence(e, {
    client: recording(makePublicClient(LIVE_RPC), answers) as PublicClient, server: recording<ZcashServer>(server, answers), deployment: loadDeployment(LIVE_DEPLOYMENT),
  });
  if (!checks.every((c) => c.ok)) throw new Error(`does not verify: ${JSON.stringify(checks)}`);
}
server.close();
writeFileAtomic(join(REPO, 'services/test/fixtures/verify-live.json'), `${pack({ recordedAt: new Date().toISOString(), files: files.map((f) => basename(f)), evidence: Object.fromEntries([...evidence].reverse().map((e) => [e.case, e])), answers }, 1)}\n`);
console.log(`${files.length} files, ${Object.keys(answers).length} answers`);
process.exit();
