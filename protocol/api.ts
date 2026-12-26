// The API between the website and cr-api: docs/DESIGN-G2.md section 6.1. JSON; amounts are decimal text, times are
// milliseconds, except the quote's own `expiry`, which is in unix seconds.
import type { Address, Hex } from 'viem';
import type { SignedQuoteJson } from './quote.ts';

/** `live`: a run started now begins at once. `full`: it waits for a slot. `paused`: none can be started. */
export type Mode = 'live' | 'full' | 'paused';

export interface Status {
  backend: 'up';
  /** For demo runs. */
  mode: Mode;
  /** Plain words, for `paused`. */
  reason: string | null;
  nextSlotAt: number | null;
  queue: { running: number; waiting: number; cap: number };
  /** Demo runs that can still be admitted in the next hour and the next 24 hours. */
  budget: { hourLeft: number; dayLeft: number };
  /** For orders paid from the visitor's own wallet. These go on when only our payer wallet is empty. */
  own: { mode: Mode; reason: string | null; nextSlotAt: number | null };
  limits: {
    minZat: number; maxZat: number; demoMinZat: number; demoMaxZat: number;
    maxOrder: string; drip: string; usdMicrosPerZec: number; minConf: number;
  };
  desk: Address;
  token: Address;
  payTo: string;
  zcashTip: number;
  lastRun: { finishedAt: number; seconds: number } | null;
  /** Finished one-button runs, the newest first; the median is of those listed. */
  recent: { finished: number; medianSeconds: number | null; runs: RecentRun[] };
  serverTime: number;
}

export interface RecentRun {
  runId: string;
  finishedAt: number;
  seconds: number;
  reserveTx: Hex;
  settleTx: Hex;
  txid: string;
}

export interface CreateRun {
  /** 32 lower case hex characters, chosen by the browser and sent again with every retry. */
  clientRunId: string;
  /** SHA-256 of the 32 bytes of the run secret, 0x hex. */
  runSecretHash: Hex;
  mode: 'demo' | 'own';
  recipient: Address;
  checker: Address;
  zatoshi: string;
  wantsGas: boolean;
}
/** `POST /runs`: 201, or 200 when this `clientRunId` was sent before. */
export interface Created {
  runId: string;
  view: RunView;
}
/** Bodies of the refusals of `POST /runs`: 429, 409 and 400. With 503 the body is `Rejected` too. */
export interface Limited {
  scope: 'visitor' | 'global';
  /** With `visitor`: one of its runs is not over, or those of the day are used up. Missing: too many requests. */
  why?: 'open' | 'day';
  retryAt: number;
}
export interface QueueFull {
  queueFull: true;
  retryAt: number | null;
}
export interface Rejected {
  error: string;
}

export const RUN_STATES = [
  'QUEUED', 'RESERVING', 'RESERVED', 'PAYING', 'PAID', 'CONFIRMING', 'RELEASE_QUEUED', 'SETTLING', 'SETTLED',
  'NO_INVENTORY', 'NOT_PAID', 'ABANDONED', 'EXPIRED', 'FAILED',
] as const;
export type RunState = (typeof RUN_STATES)[number];
const OVER: readonly RunState[] = ['SETTLED', 'NO_INVENTORY', 'NOT_PAID', 'ABANDONED', 'EXPIRED', 'FAILED'];
export const isOver = (s: RunState): boolean => OVER.includes(s);

/** The rows of section 8 a run can meet, with the words for a page that has none of its own. */
export const PROBLEMS = {
  reserve_failed: 'The reservation did not complete. Nothing was paid.',
  no_inventory: 'The desk cannot fill this order right now. Nothing was paid.',
  not_paid: 'This run was not paid: the payment could not be sent in time.',
  abandoned: 'The browser did not ask for the payment in time. Nothing was paid.',
  left: 'This run was given up before it began.',
  expired: 'This order expired without a release.',
  /** Own-wallet orders: something arrived for this order that cannot release it. */
  payment_short: 'A payment arrived that is smaller than the quoted amount. It cannot release this order.',
  payment_late: 'The payment was mined after the last allowed block. It cannot release this order.',
  zcash_unreachable: 'New Zcash blocks cannot be seen right now. The dollars stay locked for the recipient.',
  release_delayed: 'Paid and confirmed. The release is delayed by a problem on the side of the desk. The dollars stay locked for the recipient.',
  recipient_blocked: 'The administrator of the token has blocked this address; the release cannot go through.',
  drip_failed: 'The dollars arrived. The desk had no gas left to add.',
  underpaid: 'The release went through, but it moved less than the quoted amount. This run failed.',
} as const;
export type ProblemCode = keyof typeof PROBLEMS;

/**
 * Progress of 6.2, in the order of a good run, and then what can go wrong. Data: `mined` and `orphaned` {height},
 * `confirmation` {height, n}, `release_queued` {releaseAt}.
 */
export const EVENT_CODES = [
  'queued', 'admitted', 'quoted', 'reserve_sent', 'reserve_final', 'pay_accepted', 'pay_broadcast', 'seen_mempool', 'mined', 'confirmation',
  'release_queued', 'settle_sent', 'settle_final', 'done',
  'orphaned', 'zcash_back', 'reserve_failed', 'no_inventory', 'not_paid', 'abandoned', 'left', 'expired', 'payment_short', 'payment_late',
  'zcash_unreachable', 'release_delayed', 'recipient_blocked', 'drip_failed', 'underpaid',
] as const;
export type EventCode = (typeof EVENT_CODES)[number];
export interface RunEvent {
  /** 1, 2, 3 … within one run. */
  seq: number;
  at: number;
  code: EventCode;
  data?: Record<string, string | number>;
}

export interface RunView {
  runId: string;
  mode: 'demo' | 'own';
  /** Of the newest event that the caller may see. Without the run secret an own-wallet order says nothing about its payment. */
  seq: number;
  serverTime: number;
  zcashTip: number;
  state: RunState;
  queue?: { position: number; etaSeconds: number };
  orderId?: Hex;
  recipient?: Address;
  checker?: Address;
  /** `block` is "0" until the transaction is mined. */
  reserve?: { tx: Hex; block: string; final: boolean };
  /** Public for demo runs; with the run secret only for own-wallet orders. */
  payment?: { txid: string; pool: string; index: number; height: number | null; blockHash: string | null; confirmations: number };
  /** With the run secret only, for own-wallet orders: what arrived for the order and cannot release it. Left out when empty. */
  received?: { zat: string; txid: string; code: 'payment_short' | 'payment_late' }[];
  settle?: { tx: Hex; block: string; final: boolean; nullifier: Hex; dripFailed: boolean };
  /** With `RELEASE_QUEUED`: the start of the next clock hour. */
  releaseAt?: number;
  /** Once settled. Public for demo runs; with the run secret only for own-wallet orders. */
  opening?: { payKey: Hex };
  /** With the run secret only: it holds the amounts. */
  signedQuote?: SignedQuoteJson;
  problem?: { code: ProblemCode; text: string };
  /** Only those after `?after=`. */
  events: RunEvent[];
}

export const RUN_ID = /^[0-9a-f]{32}$/;
