// After `next build`: no trace of the mock in the output, no key but the one published on purpose (keys.mjs), and the first
// load of the front page contains none of Zama's code. Run: node scripts/check-build.mjs
import { readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { findKeys } from './keys.mjs';

const root = join(import.meta.dirname, '..');
const all = (d) => readdirSync(join(root, d), { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => join(f.parentPath, f.name));
// Whatever lies in public/ is served, so all of it is read, whatever its ending.
const files = [...['.next/static', '.next/server'].flatMap(all).filter((f) => /\.(js|html|rsc|json|css|map|body|meta|txt)$/.test(f)), ...all('public')];
if (files.length < 10) throw new Error('no build found; run pnpm build first');
const problems = [];
const inMock = ['MOCK API', 'mockWorld', 'x-cipherramp-mock', 'mock did not answer', 'Lying quote', 'cipherramp/mock-run', 'fhe-check', 'LOCAL SIMULATION'];
const texts = files.map((name) => ({ name, text: readFileSync(name, 'utf8') }));
for (const { name: f, text } of texts) {
  if (/\.next\/server\/.*\.map$/.test(f)) continue; // stays on the server, and holds the sources as they were before the build left the mock out
  for (const m of inMock) if (text.includes(m)) problems.push(`${f}: contains the mock ("${m}")`);
}
// preview-props.json: random values Next makes for each build; it stays on the server and nothing here uses it.
problems.push(...findKeys(texts.filter((t) => !t.name.endsWith('.next/server/preview-props.json'))));
// The scripts the front page asks for at once. The manifest is a script that puts their paths together from pieces, so only the file names are taken from it.
const manifest = readFileSync(join(root, '.next/server/app/page_client-reference-manifest.js'), 'utf8');
// Where they are depends on who builds: static/chunks here, static/immutable/chunks on Vercel.
const scripts = new Map(files.filter((f) => f.startsWith(join(root, '.next/static')) && f.endsWith('.js')).map((f) => [basename(f), f]));
const own = [...new Set(manifest.match(/[\w.~-]+\.js/g))].filter((n) => scripts.has(n));
if (!own.length) throw new Error('no script of the front page was found in its manifest; this check has to learn the new form');
const roots = JSON.parse(readFileSync(join(root, '.next/build-manifest.json'), 'utf8')).rootMainFiles.map((f) => basename(f));
const lost = roots.filter((n) => !scripts.has(n));
if (!roots.length || lost.length) throw new Error(`scripts that every page loads were not found: ${lost.join(', ') || 'none is named'}`);
const first = new Set([...own, ...roots]);
let bytes = 0;
for (const c of first) {
  const text = readFileSync(scripts.get(c));
  bytes += gzipSync(text).length;
  if (/user-decrypt|input-proof|tfhe/i.test(text.toString())) problems.push(`${c}: Zama's code in the first load`);
}
console.log(`${files.length} files read; first load of the front page: ${first.size} scripts, ${Math.round(bytes / 1024)} kB gzipped`);
for (const p of problems) console.error(p);
process.exit(problems.length ? 1 : 0);
