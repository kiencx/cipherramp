// Evidence files (DESIGN section 12, item 5; test T-W22). Only fields named here are written, each only in its expected
// shape. The writer also gets the run's secrets, and refuses to write a file in which one of them appears.
import { toJson, writeFileAtomic } from './util.ts';

type Rule = (v: unknown) => boolean;
interface Shape {
  [field: string]: Rule | Shape | [Shape];
}
const text = (re: RegExp): Rule => (v) => typeof v === 'string' && re.test(v);
const hash = text(/^0x[0-9a-f]{64}$/i);
const address = text(/^0x[0-9a-f]{40}$/i);
const hex64 = text(/^[0-9a-f]{64}$/);
const count: Rule = (v) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const amount: Rule = (v) => typeof v === 'bigint' || text(/^\d{1,30}$/)(v);
const flag: Rule = (v) => typeof v === 'boolean';
/** Free text, but nothing in it that could be a 32-byte value. */
const label = text(/^(?!.*[0-9a-f]{64})[\w .,:;()'/+=<>&%@-]{1,200}$/i);
const time = text(/^\d{4}-\d\d-\d\dT[\d:.]+Z$/);
const pool = text(/^(sapling|orchard|ironwood)$/);

const bscTx: Shape = { tx: hash, block: amount, gasUsed: amount, hcuInBlock: amount };
const zcashTx: Shape = { txid: hex64, pool, index: count, zat: amount, height: count, blockHash: hex64, confirmations: count };

export const EVIDENCE: Shape = {
  schema: label,
  case: label,
  /** True when chain 97 and Zama's network were a local stand-in. */
  simulated: flag,
  simulatedParts: [{ part: label }],
  startedAt: time,
  finishedAt: time,
  chainId: count,
  desk: address,
  deskDeployTx: hash,
  roles: { owner: address, reserver: address, settler: address, quoteSigner: address },
  quote: {
    orderId: hash, recipient: address, checker: address, token: address, payout: amount, zatoshi: amount,
    payTo: text(/^utest1[0-9a-z]{20,300}$/), memo: text(/^CR1:[0-9a-f]{64}$/), payByHeight: count, minConf: count, expiry: count,
    drip: amount, salt: hash,
  },
  signature: text(/^0x[0-9a-f]{130}$/i),
  quoteDigest: hash,
  reserve: bscTx,
  lock: { handle: hash, value: amount },
  freeBefore: amount,
  freeAfter: amount,
  payment: zcashTx,
  shortPayment: zcashTx,
  paymentAttempts: count,
  /** Opens the nullifier of this one demo payment. */
  opening: { payKey: hash },
  settle: { ...bscTx, nullifier: hash },
  expire: bscTx,
  recipient: { balanceHandle: hash, balance: amount, paidHandle: hash, paid: amount, gasBalance: amount },
  spend: { ...bscTx, sink: address, amount, gasLeft: amount },
  watcher: { starts: count, killedAfter: label, settleTransactions: count, statusAfterRestart: label },
  timings: [{ step: label, ms: count }],
  assertions: [{ id: label, ok: flag, detail: label }],
};

const isShape = (r: Rule | Shape): r is Shape => typeof r === 'object';

function pick(value: unknown, shape: Shape, path: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, rule] of Object.entries(shape)) {
    const v = (value as Record<string, unknown> | null)?.[name];
    const at = path ? `${path}.${name}` : name;
    if (v === undefined || v === null) continue;
    if (Array.isArray(rule)) {
      if (!Array.isArray(v)) throw new Error(`evidence: ${at} is not a list`);
      out[name] = v.map((x, i) => pick(x, rule[0], `${at}[${i}]`));
    } else if (isShape(rule)) out[name] = pick(v, rule, at);
    else if (rule(v)) out[name] = v;
    else throw new Error(`evidence: ${at} does not have the expected form`); // without the value: it may be a secret
  }
  return out;
}

/** The text of an evidence file. `secrets`: every key this run has read, as raw bytes or text. */
export function renderEvidence(input: unknown, secrets: readonly (Uint8Array | string)[]): string {
  const json = `${toJson(pick(input, EVIDENCE, ''))}\n`;
  const low = json.toLowerCase();
  for (const s of secrets) {
    const needle = (typeof s === 'string' ? s : Buffer.from(s).toString('hex')).toLowerCase().replace(/^0x/, '');
    if (needle.length < 16) throw new Error('evidence: a secret to look for is too short to be one');
    if (low.includes(needle)) throw new Error('evidence: refused, a secret of this run would be in the file');
  }
  if (/uview|secret-|zxview|zivk/.test(low)) throw new Error('evidence: refused, it looks like it holds a viewing or spending key');
  return json;
}
export function writeEvidence(path: string, input: unknown, secrets: readonly (Uint8Array | string)[]): void {
  writeFileAtomic(path, renderEvidence(input, secrets));
}
