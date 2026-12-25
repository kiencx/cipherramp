// NEEDS THE OWNER'S YES: it spends test ZEC. On the laptop: one shielded transaction from the laptop's payer wallet to the
// machine's, as eight equal notes, so that no second transaction is needed to split them (DESIGN-G2 5.6 step 5, 7.5).
//   node deploy/cutover/fund-payer.ts --to utest1… [--zat 10000000] [--owner-said-yes 1] [--again 1]
// The other way round, on the machine, the same call empties its wallet back to the laptop (--zat all --parts 1):
// docs/DEPLOY.md, "The way back".
import { LIGHTWALLETD, options, walletDir, ZWALLET_BIN } from '../../services/src/core/config.ts';
import { SPLIT_INTO, USABLE_NOTE } from '../../services/src/payer/service.ts';
import { isAddress, moveZec, plainErrors } from './send-zec.ts';

plainErrors();
const o = options({ to: '', zat: '10000000', 'owner-said-yes': '', again: '', wallet: walletDir('payer'), server: LIGHTWALLETD, parts: String(SPLIT_INTO) });
const parts = Number(o.parts);
if (!isAddress(o.to)) throw new Error('--to is the address that `cr-tool keys new-payer` printed on the machine');
if (o.zat !== 'all' && !/^[1-9]\d{0,11}$/.test(o.zat)) throw new Error('--zat is a whole number, or all');
if (!Number.isInteger(parts) || parts < 1 || parts > SPLIT_INTO) throw new Error(`--parts is 1 to ${SPLIT_INTO}`);
await moveZec({ bin: ZWALLET_BIN, dir: o.wallet, server: o.server, to: o.to, zat: o.zat === 'all' ? 'all' : Number(o.zat), parts, least: USABLE_NOTE, yes: o['owner-said-yes'] === '1', yesOption: '--owner-said-yes 1', again: o.again === '1' });
process.exit();
