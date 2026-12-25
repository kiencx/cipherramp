// Step times of a run: DESIGN section 12, item 5. A step that a case must have and does not show fails the run.
export const CASES = ['e1', 'e2', 'e3', 'e4', 'e5'] as const;
export type Case = (typeof CASES)[number];

/** Steps the desk's own processes report, by the event they log. The rest is marked by the script. */
export const STEP_OF_EVENT = {
  'reserve-encrypted': 'payout encrypted',
  'reserve-mined': 'reservation mined',
  'reserve-done': 'reservation final',
  'settle-sent': 'settlement sent',
  'settle-mined': 'settlement mined',
  'settle-done': 'settlement final',
} as const;

const RESERVED = ['quote signed', 'payout encrypted', 'reservation mined', 'reservation final', 'lock decrypted by the taker'] as const;
const PAID = [
  ...RESERVED, 'payment broadcast', 'payment first seen by the desk', 'minConf reached', 'settlement sent', 'settlement mined',
  'settlement final', 'receipt decrypted by the desk', 'balance decrypted by the recipient',
] as const;
const REQUIRED = {
  e1: [...PAID, 'recipient spent from its own balance'],
  e2: RESERVED,
  e3: [...RESERVED, 'expired, final'],
  e4: PAID,
  e5: [...PAID, 'short payment broadcast'],
} as const satisfies Record<Case, readonly string[]>;
export type Step = (typeof REQUIRED)[Case][number];
export const requiredSteps = (name: Case): readonly Step[] => REQUIRED[name];

const PAID_CLAIMS = ['a', 'b', 'c', 'd', 'e', 'f'] as const;
/** What a run of each case must have asserted: DESIGN section 12, item 3, and section 11.3. */
export const ASSERTIONS: Record<Case, readonly string[]> = {
  e1: [...PAID_CLAIMS, 'g', 'i'],
  e2: ['e2-lock-is-zero', 'e2-refused', 'e2-nothing-settled', 'e2-restored'],
  e3: ['e3-locked', 'e3-returned'],
  e4: [...PAID_CLAIMS, 'e4-killed-in-time'],
  e5: [...PAID_CLAIMS, 'e5-short'],
};
/** Files of schema 1 were first written without step times for everything; from schema 2 on, all of them are required. */
export const EVIDENCE_SCHEMAS = ['cipherramp/evidence/1', 'cipherramp/evidence/2'] as const;

export class Timings {
  readonly #started: number;
  readonly #at = new Map<Step, number>();

  constructor(started = Date.now()) {
    this.#started = started;
  }
  /** The first time counts. */
  mark(step: Step, at = Date.now()): void {
    if (!this.#at.has(step)) this.#at.set(step, Math.max(0, at - this.#started));
  }
  markEvent(event: string, at = Date.now()): void {
    if (Object.hasOwn(STEP_OF_EVENT, event)) this.mark(STEP_OF_EVENT[event as keyof typeof STEP_OF_EVENT], at);
  }
  missing(name: Case): Step[] {
    return requiredSteps(name).filter((s) => !this.#at.has(s));
  }
  list(): { step: Step; ms: number }[] {
    return [...this.#at].map(([step, ms]) => ({ step, ms })).sort((a, b) => a.ms - b.ms);
  }
}
