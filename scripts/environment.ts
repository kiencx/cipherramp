// Prepares a run: either the public chain 97 with the project's desk, or a local fork with everything made fresh.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Address, createWalletClient, type Hex, hexToBytes, http, type LocalAccount, type PublicClient, toHex } from 'viem';
import { generatePrivateKey } from 'viem/accounts';
import { bscTestnet } from 'viem/chains';
import { tokenAbi, underlyingAbi } from '../services/src/bsc/abi.ts';
import { deskChain, type DeskChain, makePublicClient, MIN_GAS_PRICE } from '../services/src/bsc/chain.ts';
import { type Fhe, zamaFhe } from '../services/src/bsc/fhe.ts';
import { type KeyName, LIGHTWALLETD, LIVE_DEPLOYMENT, LIVE_RPC, loadAccount, loadDeployment, loadDeskKey, LOCAL, REPO, type RunConfig, walletDir } from '../services/src/core/config.ts';
import { CHAIN_ID, DEMO_LIMITS, TOKEN, UNDERLYING } from '../services/src/core/constants.ts';
import { toJson, writeFileAtomic } from '../services/src/core/util.ts';
import { deposit, type OwnerContext, sendCall } from '../services/src/desk/owner.ts';
import { type Sim, startSim } from '../sim/anvil.ts';

export interface Env {
  config: RunConfig;
  configPath: string;
  /** Null on the public chain. */
  sim: Sim | null;
  client: PublicClient;
  chain: DeskChain;
  deployTx: string | null;
  accounts: Record<'owner' | 'reserver' | 'settler' | 'quoteSigner', LocalAccount>;
  ownerFhe: Fhe;
  ownerContext: OwnerContext;
  /** Present while inventory is taken out for case e2. */
  restoreNote: string;
  /** Every key this process has read or made; the evidence writer checks files against them. */
  secrets: Uint8Array[];
  close(): void;
}
export const SIMULATED_PARTS = [
  'BNB Chain: a local Anvil fork of chain 97 with the real cUSDCMock bytecode and state',
  'Zama: host contracts replaced by the cleartext variants of @fhevm/forge; no relayer, no key management network',
  'desk, role keys, inventory and tBNB: created for this run on the fork',
];
const KEY_FILES: Record<keyof Env['accounts'], KeyName> = { owner: 'owner', reserver: 'reserver', settler: 'settler', quoteSigner: 'quote-signer' };

/** Refuses to send to the wrong kind of chain: the fork has chain id 97 too. */
export async function assertChain(client: PublicClient, live: boolean): Promise<void> {
  if ((await client.getChainId()) !== CHAIN_ID) throw new Error('this RPC is not chain 97');
  const version = String(await client.request({ method: 'web3_clientVersion' as never }));
  const local = /anvil/i.test(version);
  if (live === local) throw new Error(live ? 'live was asked for, but this RPC is a local fork' : 'a simulation needs a local Anvil fork');
}

async function open(config: RunConfig, configPath: string, sim: Sim | null, deployTx: string | null): Promise<Env> {
  writeFileAtomic(configPath, toJson(config), 0o600);
  const client = makePublicClient(config.rpcUrl);
  const accounts = Object.fromEntries(Object.entries(KEY_FILES).map(([role, file]) => [role, loadAccount(config.keys, file)])) as Env['accounts'];
  const ownerFhe = zamaFhe(accounts.owner, config.rpcUrl, sim !== null);
  const secrets = Object.values(KEY_FILES).map((f) => hexToBytes(readFileSync(join(config.keys, 'bsc', `${f}.key`), 'utf8').trim() as Hex));
  secrets.push(loadDeskKey(config.keys));
  return {
    config, configPath, sim, client, chain: deskChain(client, config.desk), deployTx, accounts, ownerFhe, secrets,
    ownerContext: { client, rpcUrl: config.rpcUrl, desk: config.desk, owner: accounts.owner, fhe: ownerFhe },
    restoreNote: join(configPath, '../inventory-to-restore.json'),
    close() {
      ownerFhe.close();
      sim?.stop();
    },
  };
}

export async function liveEnvironment(): Promise<Env> {
  const { desk, deployTx } = loadDeployment(LIVE_DEPLOYMENT);
  await assertChain(makePublicClient(LIVE_RPC), true);
  const dir = join(LOCAL, 'g1/live');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const config: RunConfig = { chain: 'live', rpcUrl: LIVE_RPC, desk, lightwalletd: LIGHTWALLETD, watchWallet: walletDir('watch'), keys: LOCAL, db: join(dir, 'desk.db') };
  return open(config, join(dir, 'config.json'), null, deployTx);
}

/** A desk with the demo limits, of which `free` base units are inventory. Its files are in `folder`/`name` of LOCAL. */
export async function simulatedEnvironment(name: string, free = 500_000_000n, { folder = 'g1', limits = DEMO_LIMITS } = {}): Promise<Env> {
  // Keys made for this run only. The project's real keys must not sign anything on a fork: chain id and nonces match
  // the public testnet, so such a transaction would be valid there.
  const dir = join(LOCAL, folder, name);
  mkdirSync(join(dir, 'bsc'), { recursive: true, mode: 0o700 });
  for (const f of [...Object.values(KEY_FILES).map((k) => `bsc/${k}.key`), 'kdesk.key']) {
    writeFileSync(join(dir, f), `${generatePrivateKey()}\n`, { mode: 0o600, flag: 'wx' });
  }
  const sim = await startSim();
  try {
    const client = makePublicClient(sim.rpcUrl);
    await assertChain(client, false);
    const [owner, reserver, settler, quoteSigner] = Object.values(KEY_FILES).map((f) => loadAccount(dir, f)) as [LocalAccount, LocalAccount, LocalAccount, LocalAccount];
    for (const a of [owner, reserver, settler]) await sim.setBalance(a.address, 20_000_000_000_000_000n);

    const artifact = JSON.parse(readFileSync(join(REPO, 'contracts/out/ConfidentialDesk.sol/ConfidentialDesk.json'), 'utf8'));
    const wallet = createWalletClient({ account: owner, chain: bscTestnet, transport: http(sim.rpcUrl, { timeout: 60_000 }) });
    const l = limits;
    const deployTx = await wallet.deployContract({
      abi: artifact.abi, bytecode: artifact.bytecode.object,
      args: [TOKEN, reserver.address, settler.address, quoteSigner.address, l.maxOrder, l.maxOpenOrders, l.gasDrip, l.maxSettlesPerHour],
      type: 'legacy', gasPrice: MIN_GAS_PRICE,
    } as never);
    const desk = (await client.waitForTransactionReceipt({ hash: deployTx })).contractAddress as Address;
    // What contracts/script/fund.sh does on the public chain.
    const call = (address: Address, abi: unknown, functionName: string, args: unknown[]) => sendCall(client, sim.rpcUrl, owner, { address, abi, functionName, args });
    await call(UNDERLYING, underlyingAbi, 'mint', [owner.address, 500_000_000n]);
    await call(UNDERLYING, underlyingAbi, 'approve', [TOKEN, 500_000_000n]);
    await call(TOKEN, tokenAbi, 'wrap', [owner.address, 500_000_000n]);
    await call(TOKEN, tokenAbi, 'setOperator', [desk, Math.floor(Date.now() / 1000) + 86_400]);
    await sim.rpc('anvil_setBalance', [desk, toHex(10_000_000_000_000_000n)]);

    const config: RunConfig = { chain: 'sim', rpcUrl: sim.rpcUrl, desk, lightwalletd: LIGHTWALLETD, watchWallet: walletDir('watch'), keys: dir, db: join(dir, 'desk.db') };
    const env = await open(config, join(dir, 'config.json'), sim, deployTx);
    await deposit(env.ownerContext, free);
    return env;
  } catch (e) {
    sim.stop();
    throw e;
  }
}
