// Where a run finds its files. Keys are read from files outside the repo and never printed, logged or passed as arguments.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { type Address, getAddress, type Hex, hexToBytes, type LocalAccount } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { DEFAULT_LIGHTWALLETD, DEFAULT_RPC } from './constants.ts';

export const REPO = resolve(import.meta.dirname, '../../..');
/** Wallets, keys, databases and the built wallet binary. */
export const LOCAL = process.env.CIPHERRAMP_LOCAL ?? resolve(REPO, '../cipherramp-local');
export const ZWALLET_BIN = process.env.ZWALLET_BIN ?? join(LOCAL, 'target/release/zwallet');
export const LIGHTWALLETD = process.env.LIGHTWALLETD ?? DEFAULT_LIGHTWALLETD;
export const LIVE_RPC = process.env.BNB_SMART_CHAIN_TESTNET_RPC_URL ?? DEFAULT_RPC;
export const LIVE_DEPLOYMENT = join(REPO, 'contracts/deployments/97.json');
export const walletDir = (name: string): string => join(LOCAL, 'wallets', name);

export type KeyName = 'owner' | 'reserver' | 'settler' | 'quote-signer';

/** Everything a watcher process needs to know; written to a file by the script that starts it. Holds paths, no keys. */
export interface RunConfig {
  /** `sim`: Anvil fork with a cleartext stand-in for Zama's network. `live`: the public chain 97. */
  chain: 'sim' | 'live';
  rpcUrl: string;
  desk: Address;
  lightwalletd: string;
  watchWallet: string;
  /** Folder with bsc/<role>.key and kdesk.key. */
  keys: string;
  db: string;
  /** The liveness file, on the hosted machine. */
  alive?: string;
}

export function readSecret(path: string): Uint8Array {
  if (!existsSync(path)) throw new Error(`missing key file ${path}`);
  if ((statSync(path).mode & 0o077) !== 0) throw new Error(`${path} is readable by others; chmod 600 it`);
  const hex = readFileSync(path, 'utf8').trim();
  // The message must not contain the text.
  if (!/^0x[0-9a-fA-F]{64}$/.test(hex)) throw new Error(`${path} does not hold a 32-byte hex key`);
  return hexToBytes(hex as Hex);
}
export function loadAccount(keys: string, name: KeyName): LocalAccount {
  return privateKeyToAccount(`0x${Buffer.from(readSecret(join(keys, 'bsc', `${name}.key`))).toString('hex')}`);
}
export const loadDeskKey = (keys: string): Uint8Array => readSecret(join(keys, 'kdesk.key'));

export type Roles = Record<'owner' | 'reserver' | 'settler' | 'quoteSigner', Address>;
export interface Deployment {
  desk: Address;
  deployTx: string | null;
  /** The addresses that hold the roles now, then those of each `history` entry: files made before a change stay valid. */
  roles: Roles[];
}
export function loadDeployment(path: string): Deployment {
  if (!existsSync(path)) throw new Error(`no deployment file ${path}; deploy the desk first`);
  const j = JSON.parse(readFileSync(path, 'utf8')) as { chainId?: number; desk?: string; deployTx?: string; roles?: Roles; history?: { roles?: Roles }[] };
  if (j.chainId !== 97 || !j.desk) throw new Error(`${path} is not a chain 97 deployment`);
  return { desk: getAddress(j.desk), deployTx: j.deployTx ?? null, roles: [j.roles, ...(j.history ?? []).map((h) => h.roles)].filter((r) => r !== undefined) };
}
export const loadRunConfig = (path: string): RunConfig => JSON.parse(readFileSync(path, 'utf8')) as RunConfig;

/** `--name value` options. Unknown names fail. */
export function options<T extends Record<string, string>>(defaults: T, argv = process.argv.slice(2)): T {
  const out: Record<string, string> = { ...defaults };
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i]!.replace(/^--/, '');
    const value = argv[i + 1];
    if (!argv[i]!.startsWith('--') || !(key in defaults) || value === undefined) throw new Error(`unknown or empty option ${argv[i]}`);
    out[key] = value;
  }
  return out as T;
}
