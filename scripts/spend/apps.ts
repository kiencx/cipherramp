// The apps of other teams that scripts/spend-elsewhere.ts pays into. Their addresses and interfaces are constants here,
// read from their public source and compared with chain 97 on READ_ON. Nothing of theirs is installed or run, and neither
// team works with CipherRamp.
import { type Address, encodeFunctionData, type Hex, parseAbi } from 'viem';
import { tokenAbi } from '../../protocol/abi.ts';
import { TOKEN } from '../../protocol/constants.ts';

export const READ_ON = '2026-12-28';
export type AppId = 'conclave' | 'veilline';
export interface App {
  id: AppId;
  name: string;
  by: string;
  repo: string;
  /** The files that were read, at the commit that was read. */
  source: string;
  /** What this script talks to first: the factory of Conclave, the pool of veilline. */
  contract: Address;
  /** keccak256 of the runtime code at READ_ON. Neither contract can be upgraded, so another hash means another contract. */
  codeHash: Hex;
  /** What must be in that code. Conclave's factory carries the whole council it deploys. */
  functions: readonly string[];
}

export const APPS: Record<AppId, App> = {
  conclave: {
    id: 'conclave', name: 'Conclave', by: 'SannyDermawan', repo: 'https://github.com/SannyDermawan/Conclave',
    source: 'https://github.com/SannyDermawan/Conclave/blob/24c0dce0bc56ae5c23de2fb41f8b3d738d707d50/contracts/contracts/Conclave.sol',
    contract: '0xc694C672a1d4cFC3EEeaA23979f75B1941a369DF', codeHash: '0x1ae5b1ab68892a71ffd8639a066e57952db095a42cbad9aeff7407438ed54f69',
    functions: [
      'create(address[],uint8,string)', 'token()', 'propose(address,bytes32,bytes,string,uint64)', 'vote(uint256,bytes32,bytes)', 'close(uint256)',
      'finalize(uint256,bytes,bytes)', 'shareBalance()', 'getProposal(uint256)', 'signers()', 'threshold()',
    ],
  },
  veilline: {
    id: 'veilline', name: 'veilline', by: 'PhiBao', repo: 'https://github.com/PhiBao/veilline',
    source: 'https://github.com/PhiBao/veilline/blob/4626ed89d1fb9a18cf30e429014102e699e7f299/packages/contracts/contracts/VeillinePoolV2.sol',
    contract: '0xBa3d68460d1ebBfA7e236Aca1A7Cd0bfE398b436', codeHash: '0x285936669012552a3ca7117281d9f8ca207edfc63f6b1c521f920e98adf20162',
    functions: ['token()', 'openAccount()', 'deposit(bytes32,bytes)', 'getAccount(address)'],
  },
};

export const factoryAbi = parseAbi([
  'function token() view returns (address)',
  'function create(address[] signers, uint8 threshold, string name) returns (address)',
  'event Created(address indexed conclave, address indexed creator, string name, address[] signers, uint8 threshold)',
]);
export const councilAbi = parseAbi([
  'function token() view returns (address)',
  'function threshold() view returns (uint8)',
  'function signers() view returns (address[])',
  'function propose(address to, bytes32 encryptedAmount, bytes inputProof, string memo, uint64 votingPeriod) returns (uint256)',
  'function vote(uint256 id, bytes32 encryptedApprove, bytes inputProof)',
  'function close(uint256 id)',
  'function finalize(uint256 id, bytes cleartexts, bytes decryptionProof)',
  'function shareBalance()',
  'function getProposal(uint256 id) view returns (address proposer, address to, uint64 deadline, uint8 stage, uint8 voters, bytes32 amount, bytes32 passed, bytes32 transferred, string memo)',
  'event Proposed(uint256 indexed id, address indexed proposer, address indexed to, uint64 deadline, string memo)',
  'event Voted(uint256 indexed id, address indexed signer)',
  'event Closed(uint256 indexed id, bytes32 passedHandle)',
  'event Finalized(uint256 indexed id, bool passed)',
  'event BalanceShared(address indexed signer)',
]);
export const poolAbi = parseAbi([
  'function token() view returns (address)',
  'function openAccount()',
  'function deposit(bytes32 encryptedAmount, bytes inputProof)',
  'struct AccountView { bool opened; uint32 repaidCount; uint32 defaultCount; bool loanActive; bool repayPending; bool defaultPending; uint64 dueDate; uint64 drawTime; uint64 repaySubmittedAt; bytes32 score; bytes32 creditLimit; bytes32 deposit; bytes32 debt; bytes32 principal; bytes32 lastWithdrawn; bytes32 pendingClosedBit; bytes32 pendingDefaultBit; bool merchantPending; bool eligibilityPending; uint64 nextDrawAt; uint64 pendingInvoiceId; bool lastEligibilityPassed; uint64 lastEligibilityAt; uint32 eligibilityChecks; bytes32 pendingMerchantBit; bytes32 pendingEligibilityBit; }',
  'function getAccount(address user) view returns (AccountView)',
  'event AccountOpened(address indexed account)',
  'event Deposited(address indexed account)',
]);

/** Who sends a step: the new address that an order funded, or the helper wallet of the owner. */
export type Party = 'new' | 'helper';
export type StepId = 'create' | 'fund' | 'propose' | 'vote' | 'helper-vote' | 'close' | 'finalize' | 'share' | 'open' | 'operator' | 'deposit';
export interface Step {
  id: StepId;
  /** Who sends it. The new address closes the vote only when its gas is enough: plan.ts. */
  by: Party;
  what: string;
  /** Gas the call uses, for the plan. What is signed follows from an estimate at the time. */
  gas: bigint;
  /** Where that number is from: a transaction of the app's own team, or `--rehearse` on READ_ON where they have none that fits. */
  measured: Hex | 'rehearsal';
}
const s = (id: StepId, by: Party, what: string, gas: bigint, measured: Step['measured']): Step => ({ id, by, what, gas, measured });
/** Their own council had three signers (create 2,031,784 gas, propose 544,473), and the one deposit in the pool also opened the
 *  account (1,207,653). Ours differ, so those numbers are from the rehearsal. */
export const STEPS: Record<AppId, readonly Step[]> = {
  conclave: [
    s('create', 'helper', 'creates a council of two signers, the new address and the helper, where both must approve', 1_992_388n, 'rehearsal'),
    s('fund', 'new', 'pays part of its dollars into the treasury of the council', 581_914n, '0xc8f66f9cd2620d23ff35946f7f8c4eac3c604516eced8f4018caa1e29e71b658'),
    s('propose', 'new', 'proposes to pay part of the treasury to a third address', 514_145n, 'rehearsal'),
    s('vote', 'new', 'votes yes, encrypted', 446_491n, '0x8dc8a5e335a961d057bc83fbe50a18085eafd6dd94e263b2a1d402209b1f98aa'),
    s('helper-vote', 'helper', 'votes yes, encrypted', 446_479n, '0x91950d8e9c81190189ed238624d06e296d135e31ec775ece21008393406b9fe6'),
    s('close', 'new', 'closes the vote', 167_633n, '0x06063640b5f3ece0ba8276f064d8a0a0d3797fcfa68ddad8078ddf8f54e68a8d'),
    s('finalize', 'helper', 'hands in the result that Zama signed, and the treasury pays', 861_593n, '0xaf0dceb24decce6637ec75fe9fbce24661f5705624da236e69774a6d63bcac48'),
    s('share', 'helper', 'asks for the right to read what is left in the treasury', 87_412n, 'rehearsal'),
  ],
  veilline: [
    s('open', 'new', 'opens an account in the pool', 485_336n, '0xa3c8a14adb3a48b6171d57e42c430edd1103596f132d2affd8cf4d634e904fe0'),
    s('operator', 'new', 'allows the pool to take dollars, for a limited time', 51_210n, '0x82ef3d4958d8bd1e77e87269b3946fc9cc69067b17d3a2e50ca1097cc4716bc0'),
    s('deposit', 'new', 'deposits part of its dollars in the pool', 738_335n, 'rehearsal'),
  ],
};

/** In millionths of a test dollar. Every one-button run pays at least 186,300. */
export const AMOUNTS = { conclave: { fund: 150_000n, pay: 50_000n }, veilline: { deposit: 150_000n } } as const;
/** Long enough to go on after a break of days. Two votes of two close the vote at once, so nobody waits for it. */
export const VOTING_SECONDS = 7n * 86_400n;
/** The pool can take dollars only in a `deposit` that the owner of the dollars sends. */
export const OPERATOR_SECONDS = 7 * 86_400;
export const COUNCIL = { name: 'CipherRamp test council', memo: 'CipherRamp test payment', threshold: 2 } as const;

export interface Call {
  to: Address;
  data: Hex;
}
export interface Input {
  handle: Hex;
  proof: Hex;
}
/** Every call the script can make. The rehearsal, the run and the tests use these and no others. */
export const calls = {
  create: (signers: readonly Address[]): Call => ({ to: APPS.conclave.contract, data: encodeFunctionData({ abi: factoryAbi, functionName: 'create', args: [[...signers], COUNCIL.threshold, COUNCIL.name] }) }),
  transfer: (to: Address, e: Input): Call => ({ to: TOKEN, data: encodeFunctionData({ abi: tokenAbi, functionName: 'confidentialTransfer', args: [to, e.handle, e.proof] }) }),
  propose: (council: Address, payee: Address, e: Input): Call => ({ to: council, data: encodeFunctionData({ abi: councilAbi, functionName: 'propose', args: [payee, e.handle, e.proof, COUNCIL.memo, VOTING_SECONDS] }) }),
  vote: (council: Address, id: bigint, e: Input): Call => ({ to: council, data: encodeFunctionData({ abi: councilAbi, functionName: 'vote', args: [id, e.handle, e.proof] }) }),
  close: (council: Address, id: bigint): Call => ({ to: council, data: encodeFunctionData({ abi: councilAbi, functionName: 'close', args: [id] }) }),
  finalize: (council: Address, id: bigint, cleartexts: Hex, proof: Hex): Call => ({ to: council, data: encodeFunctionData({ abi: councilAbi, functionName: 'finalize', args: [id, cleartexts, proof] }) }),
  share: (council: Address): Call => ({ to: council, data: encodeFunctionData({ abi: councilAbi, functionName: 'shareBalance' }) }),
  open: (): Call => ({ to: APPS.veilline.contract, data: encodeFunctionData({ abi: poolAbi, functionName: 'openAccount' }) }),
  operator: (until: number): Call => ({ to: TOKEN, data: encodeFunctionData({ abi: tokenAbi, functionName: 'setOperator', args: [APPS.veilline.contract, until] }) }),
  deposit: (e: Input): Call => ({ to: APPS.veilline.contract, data: encodeFunctionData({ abi: poolAbi, functionName: 'deposit', args: [e.handle, e.proof] }) }),
};
