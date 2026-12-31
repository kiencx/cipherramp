// Pinned addresses and versions: docs/DESIGN.md section 13. Shared by the services and the browser.
import type { Address, Hex } from 'viem';

export const CHAIN_ID = 97;
export const TOKEN: Address = '0xbD875FBC6048461f703691793049Da082CeF9e78'; // cUSDCMock, 6 decimals
export const UNDERLYING: Address = '0xF468c93b4F9c5Fc72698d0674B7C5c61ceD124DC'; // USDCMock, open mint
export const TOKEN_DECIMALS = 6;

export const HOST = {
  acl: { address: '0x9Adac873Ae2f737AF011f0778305Cff0B220ac36', version: 'ACL v0.5.0' },
  executor: { address: '0x24f6bBCd97E2FE90E43cb9C32B89A9828d8Ece08', version: 'FHEVMExecutor v0.6.0' },
  kmsVerifier: { address: '0x1F7CAD0c05fDED5F988683AdfDB4F242b310cdcB', version: 'KMSVerifier v0.4.0' },
  inputVerifier: { address: '0xDd378841F0125656b97818d9d371e1027Df4c424', version: 'InputVerifier v0.2.0' },
  hcuLimit: { address: '0x7bDfa66E82659de3e47C6bc69E97B82f7142441E', version: 'HCULimit v0.5.0' },
} as const satisfies Record<string, { address: Address; version: string }>;

export const RELAYER_KEY_URL = 'https://relayer.testnet.zama.org/v2/keyurl';
export const DEFAULT_RPC = 'https://bsc-testnet-rpc.publicnode.com';
export const DEFAULT_LIGHTWALLETD = 'https://testnet.zec.rocks:443';

/**
 * The checker of the website's recorded run. Its key is public on purpose (web/public/recorded/run.json), so an order that
 * named it would have amounts that everybody can read. With a new recording this changes: scripts/record-run.ts says so.
 */
export const PUBLISHED_CHECKER: Address = '0x97dB7A2139Be421e328bC1Ce859C782E11D5B413';
/** That one, those of earlier recordings, and that of the order that is open at both ends (scripts/open-order.ts): what was public once stays public. No order may name them. */
export const PUBLISHED_CHECKERS: readonly Address[] = [PUBLISHED_CHECKER, '0x3b482d3E72F9b94Da553ca96a85Da6e552Cf8423', '0x56f23ADdb1185D0668Ef5cE2E53D2FA6cBA1e33E'];

export const ZERO_HANDLE: Hex = `0x${'0'.repeat(64)}`;

/** DESIGN section 6, "G1 defaults". */
export const QUOTE_DEFAULTS = {
  payWindowBlocks: 36,
  minConf: 3,
  lockSeconds: 30 * 60,
  usdMicrosPerZec: 621_000_000n,
};
/** Limits the demo desk is deployed with; the live desk's own values are always read from the chain. */
export const DEMO_LIMITS = { maxOrder: 10_000_000n, maxOpenOrders: 20, gasDrip: 500_000_000_000_000n, maxSettlesPerHour: 12 };
/** `MIN_LOCK` of the contract: a reservation whose lock would end sooner than this after its block reverts. */
export const MIN_LOCK_SECONDS = 600;
/**
 * DESIGN section 5, conditions 1, 4 and 6, and DESIGN-G2 section 6.5. `serverLag`: blocks the taker's Zcash server may
 * be behind the desk's.
 */
export const TAKER_LIMITS = {
  blocksOnTop: 20n, minConf: 3, minPayWindow: 12, maxPayWindow: 60, minLockSeconds: 20 * 60, maxLockSeconds: 2 * 60 * 60, serverLag: 2,
};
