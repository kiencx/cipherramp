// On the laptop: the public facts a release carries, from the files that own them. Prints JSON; push.sh stores it.
// Refuses when the website and the contract part: no release leaves this laptop then.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { LIGHTWALLETD, LIVE_DEPLOYMENT, LIVE_RPC, loadDeployment, REPO } from '../../services/src/core/config.ts';
import type { DeskFacts } from './machine.ts';

export interface Limits { maxOrder: number; gasDrip: string; maxSettlesPerHour: number }
/** `LIMITS` of web/lib/config.ts as text: that file is written for a bundler. */
export function siteLimits(site: string): Limits {
  const m = /export const LIMITS = \{ maxOrder: ([\d_]+)n, maxSettlesPerHour: ([\d_]+), gasDrip: ([\d_]+)n \};/.exec(site);
  if (!m) throw new Error('web/lib/config.ts: LIMITS was not found in the form this script knows');
  const n = m.slice(1).map((x) => x.replaceAll('_', '')) as [string, string, string];
  return { maxOrder: Number(n[0]), maxSettlesPerHour: Number(n[1]), gasDrip: n[2] };
}
/** The limits in which the two differ, in words. */
export function differences(site: Limits, desk: Limits): string[] {
  return (['maxOrder', 'maxSettlesPerHour', 'gasDrip'] as const).filter((k) => String(site[k]) !== String(desk[k])).map((k) => `${k}: the website says ${site[k]}, contracts/deployments/97.json ${desk[k]}`);
}

/** `deployment`: another file in the rehearsal. */
export function liveFacts(siteFile = join(REPO, 'web/lib/config.ts'), deployment = LIVE_DEPLOYMENT): Omit<DeskFacts, 'ip' | 'inventory'> {
  const site = readFileSync(siteFile, 'utf8');
  const { desk } = loadDeployment(deployment);
  const { limits, deployBlock } = JSON.parse(readFileSync(deployment, 'utf8')) as { limits: Limits; deployBlock: number };
  const payTo = /export const PAY_TO = '(utest1[0-9a-z]+)'/.exec(site)?.[1];
  if (!payTo || !site.includes(desk)) throw new Error('web/lib/config.ts names another desk, or no PAY_TO');
  const parted = differences(siteLimits(site), limits);
  if (parted.length) throw new Error(`the website's LIMITS (web/lib/config.ts) are not those of the desk: ${parted.join('; ')}. Change them first`);
  return { chain: 'live', desk, deployBlock, rpcUrl: LIVE_RPC, lightwalletd: LIGHTWALLETD, payTo };
}

if (import.meta.main) {
  try {
    console.log(JSON.stringify(liveFacts(process.env.CR_SITE_CONFIG || undefined, process.env.CR_CHECK_DEPLOYMENT || undefined), null, 2));
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
}
