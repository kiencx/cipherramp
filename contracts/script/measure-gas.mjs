#!/usr/bin/env node
// Measures real gas on a local fork of chain 97: the deployed bytecode of Zama's host contracts and of cUSDCMock, and
// genuine input proofs from Zama's testnet relayer (encrypting is free and sends no transaction). Nothing is decrypted:
// the values exist only on the fork. Uses throwaway accounts and its own desk, never the project's keys.
//
//   anvil --fork-url https://bsc-testnet-rpc.publicnode.com       (other terminal)
//   forge build && node script/measure-gas.mjs [http://127.0.0.1:8545]

import { readFileSync } from "node:fs";
import { MemoryStorage, ZamaSDK } from "@zama-fhe/sdk";
import { bscTestnet as zamaBsc } from "@zama-fhe/sdk/chains";
import { node } from "@zama-fhe/sdk/node";
import { createConfig } from "@zama-fhe/sdk/viem";
import { createPublicClient, createWalletClient, formatEther, http, keccak256, parseAbi, parseEther, toHex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { bscTestnet } from "viem/chains";

const RPC = process.argv[2] ?? "http://127.0.0.1:8545";
const USDC = "0xF468c93b4F9c5Fc72698d0674B7C5c61ceD124DC";
const CUSDC = "0xbD875FBC6048461f703691793049Da082CeF9e78";
const DRIP = 500_000_000_000_000n;
const GAS_PRICE = 100_000_000n; // 0.1 gwei, the price on chain 97

const { abi, bytecode } = JSON.parse(readFileSync(new URL("../out/ConfidentialDesk.sol/ConfidentialDesk.json", import.meta.url)));
const erc20 = parseAbi(["function mint(address,uint256)", "function approve(address,uint256)"]);
const token = parseAbi([
  "function wrap(address,uint256)",
  "function setOperator(address,uint48)",
  "function confidentialTransfer(address,bytes32,bytes) returns (bytes32)",
]);

const transport = http(RPC, { timeout: 120_000 });
const pub = createPublicClient({ chain: bscTestnet, transport });
if (!(await pub.request({ method: "web3_clientVersion" })).startsWith("anvil")) throw new Error(`${RPC} is not an anvil fork`);
if ((await pub.getChainId()) !== 97) throw new Error("not a fork of chain 97");

const account = () => privateKeyToAccount(generatePrivateKey());
const wallet = (a) => createWalletClient({ account: a, chain: bscTestnet, transport });
const [owner, reserver, settler, signer, sink, fresh] = Array.from({ length: 6 }, account);
for (const a of [owner, reserver, settler]) await pub.request({ method: "anvil_setBalance", params: [a.address, toHex(parseEther("1"))] });

async function done(label, hash) {
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw new Error(`${label} reverted`);
  console.log(`${label.padEnd(48)} ${String(r.gasUsed).padStart(9)} gas  ${formatEther(r.gasUsed * GAS_PRICE)} tBNB`);
  return r;
}
const call = async (label, from, address, abi_, functionName, args) =>
  done(label, await wallet(from).writeContract({ address, abi: abi_, functionName, args, gasPrice: GAS_PRICE }));

const sdks = new Map();
async function encrypt(from, contractAddress, value) {
  if (!sdks.has(from))
    sdks.set(from, new ZamaSDK(createConfig({
      chains: [zamaBsc],
      publicClient: createPublicClient({ chain: bscTestnet, transport: http() }),
      walletClient: createWalletClient({ account: from, chain: bscTestnet, transport: http() }),
      storage: new MemoryStorage(),
      relayers: { [zamaBsc.id]: node() },
    })));
  const r = await sdks.get(from).encrypt({ values: [{ value, type: "euint64" }], contractAddress, userAddress: from.address });
  return [r.encryptedValues[0], r.inputProof];
}

const args = [CUSDC, reserver.address, settler.address, signer.address, 50_000_000n, 20, DRIP, 12];
const desk = (await done("deploy", await wallet(owner).deployContract({ abi, bytecode: bytecode.object, args, gasPrice: GAS_PRICE }))).contractAddress;
await call("USDCMock.mint", owner, USDC, erc20, "mint", [owner.address, 500_000_000n]);
await call("USDCMock.approve", owner, USDC, erc20, "approve", [CUSDC, 500_000_000n]);
await call("cUSDCMock.wrap", owner, CUSDC, token, "wrap", [owner.address, 500_000_000n]);
const now = async () => (await pub.getBlock()).timestamp;
await call("cUSDCMock.setOperator", owner, CUSDC, token, "setOperator", [desk, Number(await now()) + 86400]);
await done("gas to the desk", await wallet(owner).sendTransaction({ to: desk, value: parseEther("0.01"), gasPrice: GAS_PRICE }));
await call("deposit (first)", owner, desk, abi, "deposit", await encrypt(owner, desk, 400_000_000n));
await call("deposit (later)", owner, desk, abi, "deposit", await encrypt(owner, desk, 50_000_000n));

const id = (n) => keccak256(toHex(`order ${n}`));
const reserve = async (label, n, to, drip) =>
  call(label, reserver, desk, abi, "reserve", [id(n), to.address, sink.address, Number(await now()) + 1800, drip, id("q"), ...(await encrypt(reserver, desk, 20_000_000n))]);
await reserve("reserve (with drip)", 1, fresh, DRIP);
await reserve("reserve (without drip)", 2, fresh, 0n);
await reserve("reserve (never paid)", 3, fresh, 0n);
const settle = (label, n) => call(label, settler, desk, abi, "settle", [id(n), keccak256(id(n))]);
await settle("settle (new recipient, with drip)", 1);

// What the drip pays for: transfers by an account that holds nothing but the drip.
if ((await pub.getBalance({ address: fresh.address })) !== DRIP) throw new Error("drip not received");
for (const label of ["recipient's transfer 1 (new receiver)", "recipient's transfer 2 (same receiver)"]) {
  const input = await encrypt(fresh, CUSDC, 1n);
  const estimate = await pub.estimateContractGas({ account: fresh, address: CUSDC, abi: token, functionName: "confidentialTransfer", args: [sink.address, ...input], gasPrice: GAS_PRICE });
  await call(label, fresh, CUSDC, token, "confidentialTransfer", [sink.address, ...input]);
  console.log(`${"".padEnd(48)} ${String(estimate).padStart(9)} estimated limit; ${formatEther(await pub.getBalance({ address: fresh.address }))} tBNB left of the drip`);
}
await settle("settle (known recipient, without drip)", 2);
await pub.request({ method: "evm_increaseTime", params: [1900] });
await pub.request({ method: "evm_mine", params: [] });
await call("expire", settler, desk, abi, "expire", [id(3)]);
await call("withdraw", owner, desk, abi, "withdraw", await encrypt(owner, desk, 1_000_000n));
for (const s of sdks.values()) s.terminate?.();
process.exit(0);
