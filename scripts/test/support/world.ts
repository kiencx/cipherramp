// SIMULATED: a chain 97 in memory that answers JSON-RPC, with Conclave, veilline's pool, the token and a desk rewritten in
// a few lines from their source, and a Zama that keeps plaintexts. It decodes the bytes the script signs, so a wrong call,
// nonce, chain or sender fails here as it would there. It says nothing about the real contracts, their gas or real encryption:
// for those there is `--rehearse`.
import {
  type Abi, type Address, createPublicClient, custom, decodeFunctionData, encodeAbiParameters, encodeEventTopics, encodeFunctionResult, getAddress, getContractAddress, type Hex, keccak256, type LocalAccount,
  numberToHex, parseTransaction, type PublicClient, recoverTransactionAddress, toFunctionSelector, toHex,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { bscTestnet } from 'viem/chains';
import { deskAbi, tokenAbi } from '../../../protocol/abi.ts';
import { TOKEN, ZERO_HANDLE } from '../../../protocol/constants.ts';
import { nullifierOf } from '../../../protocol/nullifier.ts';
import { memoFor, type Quote, quoteDigest, quoteToJson, signQuote } from '../../../protocol/quote.ts';
import type { ZcashServer } from '../../../services/src/zcash/types.ts';
import { APPS, councilAbi, factoryAbi, poolAbi } from '../../spend/apps.ts';
import type { Order } from '../../spend/order.ts';
import type { Zama } from '../../spend/zama.ts';

const low = (a: string) => a.toLowerCase();
const FACTORY = APPS.conclave.contract;
const POOL = APPS.veilline.contract;
/** Stand-ins for the code of the two contracts: the selectors only. Their hashes take the place of the pinned ones in these tests; `--check` compares the real ones. */
const CODE = Object.fromEntries(Object.values(APPS).map((x) => [low(x.contract), `0x${x.functions.map((f) => toFunctionSelector(f).slice(2)).join('')}` as Hex]));
for (const x of Object.values(APPS)) (x as { codeHash: Hex }).codeHash = keccak256(CODE[low(x.contract)]!);
export const DESK: Address = getAddress('0x00000000000000000000000000000000000d35c0');
export const GIFT = 200_000_000_000_000n;
export const PAYOUT = 248_400n;

interface Log { address: Address; topics: Hex[]; data: Hex }
interface Mined { hash: Hex; from: Address; to: Address; nonce: number; input: Hex; block: bigint; ok: boolean; gasUsed: bigint; price: bigint; logs: Log[] }
interface Council { signers: Address[]; threshold: number; proposals: { to: Address; amount: Hex; stage: number; voted: Set<string>; yes: number; passed: Hex; transferred: Hex }[] }
class Revert extends Error {}
class RpcError extends Error {
  code = -32000;
}
/** What a killed process does: nothing any more. */
export class Killed extends Error {}

function log(address: Address, abi: Abi, eventName: string, args: Record<string, unknown>): Log {
  const item = abi.find((x) => x.type === 'event' && x.name === eventName) as unknown as { inputs: { name: string; type: string; indexed?: boolean }[] };
  const rest = item.inputs.filter((i) => !i.indexed);
  return { address, topics: encodeEventTopics({ abi, eventName, args } as never) as Hex[], data: encodeAbiParameters(rest as never, rest.map((i) => args[i.name]) as never) };
}

export class World {
  chainId = 97;
  price = 100_000_000n;
  /** 20 blocks more are on top of the newest transaction, so whatever is mined is final. */
  head = 151_100_000n;
  time = 1_798_500_000;
  /** Public nodes forget old state. */
  forgetful = false;
  noLogs = false;
  codes = new Map<string, Hex>(Object.entries(CODE));
  tokenOf = new Map<string, Address>([[low(FACTORY), TOKEN], [low(POOL), TOKEN]]);
  txs: Mined[] = [];
  /** Every transaction that anybody handed to the node, by hash. */
  sentRaw: Hex[] = [];
  #bnb: { who: string; block: bigint; delta: bigint }[] = [];
  #balances: { who: string; block: bigint; handle: Hex }[] = [];
  #plain = new Map<string, { value: bigint | boolean; readers: Set<string>; open: boolean; bound?: string }>();
  #operators = new Map<string, number>();
  councils = new Map<string, Council>();
  #accounts = new Map<string, { deposit: Hex }>();
  readonly signer = privateKeyToAccount(generatePrivateKey());
  orders = new Map<string, Record<string, unknown>>();
  zcash: { txid: string; height: number; hash: string } | null = null;
  made = 0;
  /** Gas of a call by the name of its function. */
  gas: Record<string, bigint> = {
    create: 1_992_388n, confidentialTransfer: 581_914n, propose: 514_145n, vote: 446_491n, close: 167_633n, finalize: 861_593n, shareBalance: 87_412n, openAccount: 485_336n, setOperator: 51_210n, deposit: 738_335n,
  };
  /** Called with every operation, before and after it. A test can end the process there. */
  watch: (what: string, when: 'before' | 'after') => void = () => {};
  /** Changes what `eth_sendRawTransaction` does. `lost`: it arrives and the node answers with an error. `dropped`: it never arrives. */
  sending: (n: number) => 'ok' | 'lost' | 'dropped' = () => 'ok';

  // -- state ------------------------------------------------------------------------------------------------------
  give(who: Address, delta: bigint, block = this.head): void {
    this.#bnb.push({ who: low(who), block, delta });
  }
  bnb = (who: string, at = this.head + 100n) => this.#bnb.filter((x) => x.who === low(who) && x.block <= at).reduce((n, x) => n + x.delta, 0n);
  count = (who: string, at = this.head + 100n) => this.txs.filter((t) => low(t.from) === low(who) && t.block <= at).length;
  handleOf = (who: string, at = this.head + 100n) => this.#balances.findLast((x) => x.who === low(who) && x.block <= at)?.handle ?? ZERO_HANDLE;
  #cipher(value: bigint | boolean, readers: string[], open = false): Hex {
    const h = keccak256(toHex(`cipher ${++this.made}`));
    this.#plain.set(h, { value, readers: new Set(readers.map(low)), open });
    return h;
  }
  value = (h: Hex): bigint => (h === ZERO_HANDLE ? 0n : BigInt(this.#plain.get(h)!.value));
  holds = (who: string) => this.value(this.handleOf(who));
  /** Dollars out of nowhere, as an order or a stranger gives them. */
  mint(to: Address, amount: bigint, from: Address, block: bigint): Log {
    this.#balances.push({ who: low(to), block, handle: this.#cipher(this.holds(to) + amount, [to]) });
    return log(TOKEN, tokenAbi as Abi, 'ConfidentialTransfer', { from, to, amount: this.#cipher(amount, [from, to]) });
  }
  record(from: Address, to: Address, logs: Log[], block = ++this.head, input: Hex = '0x'): Mined {
    const m: Mined = { hash: keccak256(toHex(`tx ${++this.made}`)), from, to, nonce: this.count(from), input, block, ok: true, gasUsed: 21_000n, price: this.price, logs };
    this.txs.push(m);
    return m;
  }

  // -- contracts ----------------------------------------------------------------------------------------------------
  /** What a call does: its events, and the changes, made only when it is mined. */
  #run(from: Address, to: Address, data: Hex, block: bigint): { fn: string; logs: Log[]; commit: () => void } {
    const undo: (() => void)[] = [];
    const logs: Log[] = [];
    const council = this.councils.get(low(to));
    const abi = (low(to) === low(TOKEN) ? tokenAbi : low(to) === low(FACTORY) ? factoryAbi : low(to) === low(POOL) ? poolAbi : council ? councilAbi : null) as Abi | null;
    if (!abi) throw new Revert('no contract');
    const { functionName: fn, args = [] } = decodeFunctionData({ abi, data }) as { functionName: string; args?: readonly unknown[] };
    const taken = (h: unknown, proof: unknown): bigint | boolean => {
      const p = this.#plain.get(h as Hex);
      if (!p || proof !== '0x50' || p.bound !== `${low(from)}>${low(to)}`) throw new Revert('InvalidInputProof');
      return p.value;
    };
    const move = (a: Address, b: Address, wanted: bigint): Hex => {
      if (this.handleOf(a) === ZERO_HANDLE) throw new Revert('ERC7984ZeroBalance');
      const [x, y] = [this.holds(a), this.holds(b)];
      const moved = wanted <= x ? wanted : 0n; // like the token: silently nothing
      const h = this.#cipher(moved, [a, b]);
      logs.push(log(TOKEN, tokenAbi as Abi, 'ConfidentialTransfer', { from: a, to: b, amount: h }));
      undo.push(() => {
        this.#balances.push({ who: low(a), block, handle: this.#cipher(x - moved, [a]) }, { who: low(b), block, handle: this.#cipher(y + moved, [b]) });
      });
      return h;
    };
    const p = council?.proposals[Number(args[0]) - 1];
    const signer = () => {
      if (!council!.signers.some((s) => low(s) === low(from))) throw new Revert('NotSigner');
    };
    const staged = (n: number) => {
      if (!p || p.stage !== n) throw new Revert('WrongStage');
      return p;
    };
    const emit = (name: string, a: Record<string, unknown>) => logs.push(log(to, abi, name, a));
    switch (fn) {
      case 'confidentialTransfer':
        move(from, args[0] as Address, taken(args[1], args[2]) as bigint);
        break;
      case 'setOperator':
        undo.push(() => this.#operators.set(`${low(from)}>${low(args[0] as string)}`, Number(args[1])));
        break;
      case 'create': {
        const at = getContractAddress({ from: FACTORY, nonce: BigInt(this.councils.size + 1) });
        const [signers, threshold, name] = args as [Address[], number, string];
        emit('Created', { conclave: at, creator: from, name, signers, threshold });
        undo.push(() => (this.councils.set(low(at), { signers, threshold, proposals: [] }), this.tokenOf.set(low(at), TOKEN)));
        break;
      }
      case 'propose': {
        signer();
        const amount = this.#cipher(taken(args[1], args[2]), council!.signers);
        emit('Proposed', { id: BigInt(council!.proposals.length + 1), proposer: from, to: args[0], deadline: BigInt(this.time) + (args[4] as bigint), memo: args[3] });
        undo.push(() => council!.proposals.push({ to: args[0] as Address, amount, stage: 1, voted: new Set(), yes: 0, passed: ZERO_HANDLE, transferred: ZERO_HANDLE }));
        break;
      }
      case 'vote': {
        signer();
        staged(1);
        if (p!.voted.has(low(from))) throw new Revert('AlreadyVoted');
        const yes = taken(args[1], args[2]) as boolean;
        emit('Voted', { id: args[0], signer: from });
        undo.push(() => (p!.voted.add(low(from)), (p!.yes += yes ? 1 : 0)));
        break;
      }
      case 'close': {
        staged(1);
        if (p!.voted.size < council!.signers.length) throw new Revert('VotingStillOpen');
        const passed = this.#cipher(p!.yes >= council!.threshold, [], true);
        emit('Closed', { id: args[0], passedHandle: passed });
        undo.push(() => ((p!.stage = 2), (p!.passed = passed)));
        break;
      }
      case 'finalize': {
        staged(2);
        if (args[2] !== '0x5160' || BigInt(args[1] as Hex) !== BigInt(this.#plain.get(p!.passed)!.value)) throw new Revert('InvalidKMSSignature');
        const h = move(to, p!.to, this.value(p!.amount));
        emit('Finalized', { id: args[0], passed: true });
        undo.push(() => ((p!.stage = 3), (p!.transferred = h)));
        break;
      }
      case 'shareBalance':
        signer();
        undo.push(() => this.#plain.get(this.handleOf(to))!.readers.add(low(from)));
        break;
      case 'openAccount':
        if (!this.#accounts.has(low(from))) {
          emit('AccountOpened', { account: from });
          undo.push(() => this.#accounts.set(low(from), { deposit: this.#cipher(0n, [from]) }));
        }
        break;
      case 'deposit': {
        if ((this.#operators.get(`${low(from)}>${low(to)}`) ?? 0) < this.time) throw new Revert('ERC7984UnauthorizedSpender');
        const moved = move(from, to, taken(args[0], args[1]) as bigint);
        emit('Deposited', { account: from });
        const had = this.#accounts.get(low(from));
        undo.push(() => this.#accounts.set(low(from), { deposit: this.#cipher((had ? this.value(had.deposit) : 0n) + this.value(moved), [from]) }));
        break;
      }
      default:
        throw new Revert(`not a transaction: ${fn}`);
    }
    return { fn, logs, commit: () => undo.forEach((f) => f()) };
  }

  #read(to: Address, data: Hex, at: bigint): Hex {
    if (low(to) === low(DESK)) {
      const { functionName, args } = decodeFunctionData({ abi: deskAbi, data });
      const values: Record<string, unknown> = {
        token: TOKEN, owner: DESK, reserver: DESK, settler: DESK, quoteSigner: this.signer.address, maxOrder: 2_000_000n, maxOpenOrders: 20, openOrders: 0, gasDrip: GIFT, maxSettlesPerHour: 20, paused: false,
        getOrder: this.orders.get(String(args?.[0])),
      };
      return encodeFunctionResult({ abi: deskAbi, functionName, result: values[functionName] } as never);
    }
    const council = this.councils.get(low(to));
    const abi = (low(to) === low(TOKEN) ? tokenAbi : low(to) === low(FACTORY) ? factoryAbi : low(to) === low(POOL) ? poolAbi : councilAbi) as Abi;
    const { functionName: fn, args = [] } = decodeFunctionData({ abi, data }) as { functionName: string; args?: readonly unknown[] };
    const zero = Object.fromEntries((poolAbi.find((x) => x.type === 'function' && x.name === 'getAccount') as unknown as { outputs: { components: { name: string; type: string }[] }[] }).outputs[0]!.components
      .map(({ name, type }) => [name, type === 'bool' ? false : type === 'bytes32' ? ZERO_HANDLE : type === 'uint32' ? 0 : 0n]));
    const mine = this.#accounts.get(low(String(args[0])));
    const result = {
      token: this.tokenOf.get(low(to)), threshold: council?.threshold, signers: council?.signers,
      confidentialBalanceOf: this.handleOf(String(args[0]), at), isOperator: (this.#operators.get(`${low(String(args[0]))}>${low(String(args[1]))}`) ?? 0) >= this.time,
      getAccount: { ...zero, opened: Boolean(mine), deposit: mine?.deposit ?? ZERO_HANDLE },
    }[fn as string];
    if (result === undefined) throw new RpcError(`execution reverted: ${fn}`);
    return encodeFunctionResult({ abi, functionName: fn, result } as never);
  }

  // -- the node -----------------------------------------------------------------------------------------------------
  async #answer(method: string, params: any[]): Promise<unknown> { // eslint-disable-line -- JSON-RPC as it comes
    const newest = this.head + 20n;
    const at = (tag: unknown): bigint => {
      if (typeof tag !== 'string' || !tag.startsWith('0x')) return newest;
      if (this.forgetful) throw new RpcError('missing trie node');
      return BigInt(tag);
    };
    switch (method) {
      case 'eth_chainId': return numberToHex(this.chainId);
      case 'eth_gasPrice': return numberToHex(this.price);
      case 'eth_blockNumber': return numberToHex(newest);
      case 'eth_getBlockByNumber': return { number: numberToHex(newest), hash: keccak256('0x01'), timestamp: numberToHex(this.time), transactions: [], logsBloom: null };
      case 'eth_getBalance': return numberToHex(this.bnb(params[0], at(params[1])));
      case 'eth_getTransactionCount': return numberToHex(this.count(params[0], at(params[1])));
      case 'eth_getCode': return this.codes.get(low(params[0])) ?? '0x';
      case 'eth_call': return this.#read(params[0].to, params[0].data, at(params[1]));
      case 'eth_estimateGas': {
        const { from, to, data } = params[0];
        try {
          return numberToHex(this.gas[this.#run(from, to, data, newest).fn]!);
        } catch (e) {
          throw e instanceof Revert ? new RpcError(`execution reverted: ${e.message}`) : e;
        }
      }
      case 'eth_sendRawTransaction': return this.#take(params[0]);
      case 'eth_getTransactionReceipt': {
        const t = this.txs.find((x) => x.hash === low(params[0]));
        return t ? {
          transactionHash: t.hash, from: t.from, to: t.to, blockNumber: numberToHex(t.block), blockHash: keccak256('0x01'), status: t.ok ? '0x1' : '0x0', gasUsed: numberToHex(t.gasUsed), cumulativeGasUsed: numberToHex(t.gasUsed),
          effectiveGasPrice: numberToHex(t.price), contractAddress: null, type: '0x0', transactionIndex: '0x0', logsBloom: '0x', logs: t.logs.map((l, i) => this.#log(l, t, i)),
        } : null;
      }
      case 'eth_getTransactionByHash': {
        const t = this.txs.find((x) => x.hash === low(params[0]));
        return t ? { hash: t.hash, from: t.from, to: t.to, nonce: numberToHex(t.nonce), input: t.input, value: '0x0', gas: '0x0', gasPrice: numberToHex(t.price), type: '0x0', blockNumber: numberToHex(t.block), blockHash: keccak256('0x01'), transactionIndex: '0x0', v: '0x1b', r: '0x1', s: '0x1' } : null;
      }
      case 'eth_getLogs': {
        if (this.noLogs) throw new RpcError('limit exceeded');
        const [{ address, topics, fromBlock, toBlock }] = params;
        return this.txs.filter((t) => t.ok && t.block >= BigInt(fromBlock) && t.block <= BigInt(toBlock)).flatMap((t) => t.logs.map((l, i) => ({ l, t, i })))
          .filter(({ l }) => low(l.address) === low(address) && (topics as (string | null)[]).every((x, i) => x === null || low(l.topics[i] ?? '') === low(x))).map(({ l, t, i }) => this.#log(l, t, i));
      }
      default: throw new RpcError(`the simulated node does not know ${method}`);
    }
  }
  #log = (l: Log, t: Mined, i: number) => ({ ...l, blockNumber: numberToHex(t.block), blockHash: keccak256('0x01'), transactionHash: t.hash, transactionIndex: '0x0', logIndex: numberToHex(i), removed: false });
  async #take(raw: Hex): Promise<Hex> {
    const how = this.sending(this.sentRaw.length);
    const hash = keccak256(raw);
    this.sentRaw.push(hash);
    if (how === 'dropped') throw new RpcError('connection reset');
    if (this.txs.some((t) => t.hash === hash)) throw new RpcError('already known');
    const t = parseTransaction(raw);
    const from = await recoverTransactionAddress({ serializedTransaction: raw as never });
    if (t.chainId !== this.chainId) throw new RpcError('invalid chain id');
    if (t.nonce !== this.count(from) && !(t.nonce === undefined && this.count(from) === 0)) throw new RpcError('nonce too low');
    if (t.gas! * t.gasPrice! > this.bnb(from)) throw new RpcError('insufficient funds for gas * price + value');
    const block = ++this.head;
    let ok = true;
    let logs: Log[] = [];
    let gasUsed = t.gas!;
    try {
      const r = this.#run(from, t.to!, t.data!, block);
      gasUsed = this.gas[r.fn]!;
      if (gasUsed > t.gas!) throw new Revert('out of gas');
      r.commit();
      logs = r.logs;
    } catch (e) {
      if (!(e instanceof Revert)) throw e;
      ok = false;
    }
    this.give(from, -gasUsed * t.gasPrice!, block);
    this.txs.push({ hash, from, to: t.to!, nonce: t.nonce ?? 0, input: t.data!, block, ok, gasUsed, price: t.gasPrice!, logs });
    if (how === 'lost') throw new RpcError('gateway timeout');
    return hash;
  }

  // -- what the script gets -----------------------------------------------------------------------------------------
  async #op<T>(what: string, go: () => Promise<T>): Promise<T> {
    this.watch(what, 'before');
    try {
      return await go();
    } finally {
      this.watch(what, 'after');
    }
  }
  client = (): PublicClient =>
    createPublicClient({ chain: bscTestnet, cacheTime: 0, transport: custom({ request: ({ method, params }: { method: string; params?: unknown[] }) => this.#op(method, () => this.#answer(method, params ?? [])) }, { retryCount: 0 }) }) as PublicClient;
  zama = (): Zama => ({
    encrypt: (sender, contract, value) => this.#op('encrypt', async () => {
      const handle = this.#cipher(value, []);
      this.#plain.get(handle)!.bound = `${low(sender)}>${low(contract)}`;
      return { handle, proof: '0x50' };
    }),
    decrypt: (account, handle) => this.#op('decrypt', async () => {
      const p = this.#plain.get(handle);
      if (!p?.readers.has(low(account.address))) throw new Error('NotEntitled');
      return BigInt(p.value);
    }),
    opened: (handle) => this.#op('opened', async () => {
      const p = this.#plain.get(handle);
      if (!p?.open) throw new Error('not public');
      return { value: p.value, cleartexts: numberToHex(p.value ? 1 : 0, { size: 32 }), proof: '0x5160' };
    }),
  });
  readonly server: ZcashServer = {
    txHeight: async (txid: string) => (this.zcash?.txid === txid ? this.zcash.height : null), blockHash: async () => this.zcash!.hash, latest: async () => ({ height: this.zcash!.height + 10, hash: '' }),
  } as unknown as ZcashServer;
  readonly deployment = { desk: DESK, deployTx: null, roles: [] };

  /** An order: the keys are stored first, then the desk locks and releases, once for each stored session. */
  order = (change: { drip?: bigint; short?: bigint } = {}): Order => async ({ state, secrets }) => {
    if (!state.data.session) {
      const keys = { recipientKey: generatePrivateKey(), checkerKey: generatePrivateKey(), runSecret: generatePrivateKey() };
      state.storage.setItem('', JSON.stringify(keys));
    }
    const k = JSON.parse(state.data.session!) as { recipientKey: Hex; checkerKey: Hex; runSecret: Hex };
    secrets.add(k.recipientKey, k.checkerKey, k.runSecret);
    const recipient = privateKeyToAccount(k.recipientKey).address;
    return this.#op('order', async () => (this.#receipt ??= await this.#deliver(recipient, privateKeyToAccount(k.checkerKey).address, change)));
  };
  #receipt: Record<string, unknown> | null = null;
  async #deliver(recipient: Address, checker: Address, { drip = GIFT, short = 0n }: { drip?: bigint; short?: bigint }): Promise<Record<string, unknown>> {
    const orderId = keccak256(recipient);
    const quote: Quote = {
      orderId, recipient, checker, token: TOKEN, payout: PAYOUT, zatoshi: 40_000n, payTo: 'utest1desk', memo: memoFor(orderId), payByHeight: 4_793_200, minConf: 3, expiry: this.time + 1_800, drip, salt: keccak256('0x02'),
    };
    const hash = quoteDigest(DESK, quote);
    const lock = this.#cipher(PAYOUT, [checker]);
    const reserved = this.record(this.signer.address, DESK, [log(DESK, deskAbi as Abi, 'Reserved', { orderId, recipient, checker, expiry: quote.expiry, drip, quoteHash: hash })]);
    const payment = { txid: 'ab'.repeat(32), pool: 'ironwood', index: 1, height: 4_793_180, blockHash: 'cd'.repeat(32) };
    this.zcash = { txid: payment.txid, height: payment.height, hash: payment.blockHash };
    const opening = { payKey: keccak256('0x03') };
    const nullifier = nullifierOf(DESK, { txid: payment.txid, pool: 'ironwood', index: payment.index, ...opening });
    const block = this.head + 50n;
    this.head = block;
    const settle = this.record(this.signer.address, DESK, [this.mint(recipient, PAYOUT - short, DESK, block), log(DESK, deskAbi as Abi, 'Settled', { orderId, nullifier })], block);
    this.give(recipient, drip, block);
    this.orders.set(orderId, { status: 2, recipient, checker, expiry: quote.expiry, drip, quoteHash: hash, locked: lock, paid: this.#cipher(PAYOUT, [checker]) });
    return {
      schema: 'cipherramp/receipt/1', chainId: 97, desk: DESK, quote: quoteToJson(quote), signature: (await signQuote(this.signer, DESK, quote)).signature, reserve: { tx: reserved.hash, block: String(reserved.block) },
      lock: { handle: lock, value: String(PAYOUT) }, payment, opening, settle: { tx: settle.hash, block: String(settle.block), nullifier }, recipient: { balanceHandle: this.handleOf(recipient), balance: String(PAYOUT), gasBalance: String(drip) },
    };
  }
}
export const helperOf = (world: World, bnb = 1_000_000_000_000_000n): { account: LocalAccount; key: Hex } => {
  const key = generatePrivateKey();
  const account = privateKeyToAccount(key);
  world.give(account.address, bnb);
  return { account, key };
};
