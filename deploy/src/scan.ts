// On the laptop: looks for the operator's own keys, and for anybody's seed phrase, in a folder that is about to leave it.
// Prints numbers and file names, never what it found.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { LOCAL } from '../../services/src/core/config.ts';
import { hasPhrase } from './phrase.ts';

const files = (dir: string, skip: RegExp): string[] =>
  existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).flatMap((e) => (skip.test(e.name) ? [] : e.isDirectory() ? files(join(dir, e.name), skip) : e.isFile() ? [join(dir, e.name)] : [])) : [];
const secrets = new Set<string>();
for (const f of files(LOCAL, /^(src|target)$/)) {
  if (!/\.key$|ufvk\.json$/.test(f)) continue;
  const text = readFileSync(f, 'utf8');
  for (const m of text.matchAll(/[0-9a-fA-F]{64}|uview[0-9a-z]{80,}/g)) secrets.add(m[0].toLowerCase());
}
const looked = files(process.argv[2]!, /^node_modules$/).filter((f) => statSync(f).size < 20_000_000);
const hits = looked.filter((f) => {
  const text = readFileSync(f, 'latin1').toLowerCase();
  for (const s of secrets) if (text.includes(s)) return true;
  return hasPhrase(text);
});
console.log(`key search: ${looked.length} files, ${secrets.size} keys and any seed phrase, ${hits.length} hits`);
for (const h of hits) console.log(`  ${h}`);
process.exit(hits.length ? 1 : 0);
