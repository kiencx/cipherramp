#!/usr/local/bin/node
// `zwallet` for the container test: `run` is sim/zwallet.ts; `create` and `import-ufvk` make its wallet.json.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const [cmd, ...rest] = process.argv.slice(2);
const opt = (n) => rest[rest.indexOf(`--${n}`) + 1];
const here = '/opt/cipherramp-test';
if (cmd === 'run') {
  // As the real one: what was mined before the wallet's birthday is never seen.
  const { birthday = 1 } = JSON.parse(readFileSync(`${opt('dir')}/wallet.json`, 'utf8'));
  const ask = globalThis.fetch;
  globalThis.fetch = async (url, o) => {
    const r = await ask(url, o);
    if (!r.ok || !String(url).includes('/wallet?')) return r;
    const w = await r.json();
    return Response.json({ ...w, transactions: w.transactions.filter((t) => t.status !== 'confirmed' || t.height >= birthday) });
  };
  await import(`${here}/zwallet.ts`);
}
else {
  const say = (v) => console.log(JSON.stringify({ t: Date.now(), ...v }));
  const network = readFileSync(`${here}/control`, 'utf8').trim();
  const desk = readFileSync(`${here}/payTo`, 'utf8').trim();
  const make = (address, has_spend_key, birthday) => {
    const f = `${opt('dir')}/wallet.json`;
    if (existsSync(f)) return say({ ev: 'fatal', error: 'exists' });
    writeFileSync(f, JSON.stringify({ address, has_spend_key, network, birthday }), { mode: 0o600 });
    say({ ev: 'created', wallet: { address, birthday, has_spend_key } });
  };
  if (cmd === 'create') make('utest1simulatedpayer', true, 1);
  else if (cmd === 'import-ufvk') {
    const file = readFileSync(opt('ufvk-file'), 'utf8');
    writeFileSync(`${opt('dir')}/ufvk.json`, file, { mode: 0o600 });
    make(desk, false, JSON.parse(file).birthday);
  } else if (cmd === 'export-ufvk') {
    writeFileSync(opt('out'), readFileSync(`${opt('dir')}/ufvk.json`), { mode: 0o600 });
    say({ ev: 'exported' });
  } else { say({ ev: 'fatal', error: 'missing command' }); process.exitCode = 1; }
}
