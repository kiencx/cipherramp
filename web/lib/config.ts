// What this site pins. A quote that differs from these is refused, whatever the API says.
import type { Address } from 'viem';
import { TOKEN } from '@cipherramp/protocol/constants';
import { SIM } from './sim';

export const DESK: Address = SIM ? SIM.desk : '0x9e1919198FF3810bf88a8aBaee05C949BBaA8eC3';
export { TOKEN };
/** The desk's Zcash address. Compiled in, never taken from the API (docs/DESIGN-G2.md 6.5). */
export const PAY_TO = 'utest1ma7xnnd0faza8w9y37x8p8z6qayu2ecl7nwjgsrdw3cgjmpnvdlzpjvwsvj3zwx48cthgg9u5j7a3h7j5dhvzud3uy7cumfwdce8082s';
/** The fixed demo rate, in millionths of a dollar per ZEC. Shown on the page before the click. */
export const RATE = 621_000_000n;
export const DEMO_ZAT = { min: 30_000, max: 60_000 };
/** What a visitor may pay from their own wallet (docs/DESIGN-G2.md 4.1). */
export const OWN_ZAT = { min: 20_000, max: 300_000 };
/** "Pay with it", the onward transfer: 0.05 cUSDCMock. Less than the smallest demo payout. */
export const ONWARD = 50_000n;

/** The desk's limits on chain 97. test/config.test.ts compares them with contracts/deployments/97.json, so that the
 *  page's words follow `setLimits`. */
export const LIMITS = { maxOrder: 2_000_000n, maxSettlesPerHour: 20, gasDrip: 200_000_000_000_000n };

/** The public Zcash server the desk, the payer and this site's own reader use. */
export const LIGHTWALLETD = SIM ? SIM.lightwalletd : 'https://testnet.zec.rocks:443';

export const bscTx = (tx: string) => `https://testnet.bscscan.com/tx/${tx}`;
export const bscAddress = (a: string) => `https://testnet.bscscan.com/address/${a}`;
export const zcashTx = (txid: string) => `https://testnet.zecblock.com/tx/${txid}`;
/** Fewer blocks than this are not enough for the wallet's two windows, its proof and a block. */
export const NOIR_BLOCKS = 10;
/** For how long a signature on /balance lets this tab read, in days. The least Zama's permit can name; the SDK's own default is 30. */
export const PERMIT_DAYS = 1;
