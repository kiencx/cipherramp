// Every origin the browser talks to besides this site. Almost no imports: proxy.ts (CSP) uses it too.
import { SIM } from './sim';

export const RPC_URLS: readonly [string, ...string[]] = SIM ? [SIM.rpcUrl] : [
  'https://bsc-testnet-rpc.publicnode.com',
  'https://data-seed-prebsc-1-s1.bnbchain.org:8545',
  'https://bsc-testnet.drpc.org',
];
export const RELAYER_URL = 'https://relayer.testnet.zama.org';
/** Zama's FHE public key and reference string. */
export const KEY_BUCKET_URL = 'https://zama-mpc-testnet-public-efd88e2b.s3.eu-west-1.amazonaws.com';
/** The SDK checks the FHE key against Zama's contract on Sepolia. */
export const SEPOLIA_RPC_URL = 'https://ethereum-sepolia-rpc.publicnode.com';
