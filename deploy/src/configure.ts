// On the machine, as root: writes the configuration of the services to /etc/cipherramp. No secret is in it.
//   sudo cr-tool configure --free 499379000 [--at 1798000000000]
// --free: what `pnpm desk:owner` on the laptop says is free, in base units; --at: when it said so (default: now).
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { options } from '../../services/src/core/config.ts';
import { toJson, writeFileAtomic } from '../../services/src/core/util.ts';
import { DATABASES, type DeskFacts, ETC, RUN, VAR } from './machine.ts';

const o = options({ free: '', at: String(Date.now()) });
if (!/^\d{1,15}$/.test(o.free) || !/^\d{13}$/.test(o.at)) throw new Error('--free is a whole number of base units, --at a time in milliseconds');
const { ip } = JSON.parse(readFileSync(join(ETC, 'addresses.json'), 'utf8')) as { ip: string };
const facts = JSON.parse(readFileSync(join(import.meta.dirname, '../facts.json'), 'utf8')) as Omit<DeskFacts, 'ip' | 'inventory'>;
const { chain, desk, rpcUrl, lightwalletd, payTo } = facts;
if ((chain !== 'live' && chain !== 'sim') || !payTo.startsWith('utest1')) throw new Error('facts.json is not for a test network');
if (chain === 'live' && existsSync('/opt/cipherramp/current/sim')) throw new Error('this release holds the simulation');

const write = (name: string, value: object) => {
  writeFileAtomic(join(ETC, name), `${toJson(value)}\n`, 0o644);
  console.log(`wrote ${join(ETC, name)}`);
};
const db = DATABASES.desk.path;
const payerSocket = `${RUN}/payer/payer.sock`;
write('watcher.json', { chain, rpcUrl, desk, lightwalletd, watchWallet: `${VAR}/wallets/watch`, keys: `${VAR}/keys/watcher`, db, alive: `${RUN}/watcher/alive` });
write('payer.json', { wallet: `${VAR}/wallets/payer`, db: DATABASES.payer.path, socket: payerSocket, lightwalletd, payTo, alive: `${RUN}/payer/alive` });
write('api.json', {
  chain, rpcUrl, desk, lightwalletd, keys: `${VAR}/keys/api`, db, payerSocket, payTo, inventory: { free: o.free, at: Number(o.at) },
  listen: { host: '0.0.0.0', port: 8443 }, forwarderKey: `${VAR}/keys/api/forwarder.key`, tls: { key: `${VAR}/keys/api/tls.key`, cert: `${ETC}/api-cert.pem` }, alive: `${RUN}/api/alive`,
});
write('desk.json', { ...facts, ip, inventory: { free: o.free, at: Number(o.at) } } satisfies DeskFacts);
