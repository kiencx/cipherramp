// Who pays for which step, and whether it is enough. The rule: the new address lives on the gas that came with its order
// and is never given more. At least 5% of that gas must be left at the end; if closing the vote does not fit, the helper closes it.
import { type AppId, type Party, STEPS, type StepId } from './apps.ts';

/** The gas that comes with an order, in wei: `gasDrip` of contracts/deployments/97.json (a test compares them). The order must say the same, or nothing is spent. */
export const GIFT = 200_000_000_000_000n;
export const KEEP = GIFT / 20n;
/** The most the helper pays per gas. The new address has a lower bound of its own: what its gift covers. */
export const MAX_PRICE = 1_000_000_000n;
/** Room above an estimate: what is not used comes back, but the balance must cover it for a moment. */
export const limitFor = (estimate: bigint): bigint => (estimate * 11n) / 10n;
/** An estimate above this is not the call that was read and measured: nothing is signed. */
export const capFor = (app: AppId, id: StepId): bigint => (STEPS[app].find((s) => s.id === id)!.gas * 3n) / 2n;

export interface Line {
  id: StepId;
  by: Party;
  gas: bigint;
  cost: bigint;
}
export interface Plan {
  price: bigint;
  lines: Line[];
  new: { gas: bigint; cost: bigint; left: bigint };
  helper: { gas: bigint; cost: bigint; /** To have before the start: a quarter more than the plan. */ needs: bigint };
  /** Null when the steps fit; else why nothing may start. */
  refused: string | null;
  /** Set when the helper closes the vote, with the reason. */
  moved: string | null;
}
const percent = (part: bigint, of = GIFT) => `${(Number((part * 1000n) / of) / 10).toFixed(1)}%`;

export function makePlan(app: AppId, price: bigint): Plan {
  const cost = (by: Party, lines: Line[]) => {
    const own = lines.filter((l) => l.by === by);
    return { gas: own.reduce((n, l) => n + l.gas, 0n), cost: own.reduce((n, l) => n + l.cost, 0n) };
  };
  const withClose = (by: Party): Line[] => STEPS[app].map((s) => ({ id: s.id, by: s.id === 'close' ? by : s.by, gas: s.gas, cost: s.gas * price }));
  let lines = withClose('new');
  let moved: string | null = null;
  if (app === 'conclave' && GIFT - cost('new', lines).cost < KEEP) {
    moved = `with closing the vote the new address would keep ${percent(GIFT - cost('new', lines).cost)} of its gas, under the 5% it must keep, so the helper closes it`;
    lines = withClose('helper');
  }
  const mine = cost('new', lines);
  const helper = cost('helper', lines);
  const left = GIFT - mine.cost;
  const refused = left < KEEP ? `at ${gwei(price)} gwei the new address cannot make its steps with the gas of its order: ${percent(left)} would be left, 5% is asked for. Wait for a lower price; no gas is added`
    : price > MAX_PRICE ? `the gas price is above ${gwei(MAX_PRICE)} gwei` : null;
  return { price, lines, new: { ...mine, left }, helper: { ...helper, needs: (helper.cost * 5n) / 4n }, refused, moved };
}
export const gwei = (wei: bigint): string => String(Number(wei) / 1e9);

/** Decided when it is the turn: with what the new address has now, and the gas this very call asks for now. */
export function closer(balance: bigint, estimate: bigint, price: bigint): { by: Party; why: string } {
  const left = balance - estimate * price;
  return left >= KEEP && balance >= limitFor(estimate) * price
    ? { by: 'new', why: `after it the new address keeps ${percent(left)} of the gas that came with its order` }
    : { by: 'helper', why: `the new address would keep ${percent(left)} of the gas that came with its order, under the 5% it must keep` };
}

/** May the new address send this now? `rest`: what its later steps still use. Null: yes. */
export function shortOf(balance: bigint, estimate: bigint, rest: bigint, price: bigint): string | null {
  if (balance - (estimate + rest) * price < KEEP) return `at ${gwei(price)} gwei the steps still to come would leave the new address less than 5% of its gas`;
  return balance < limitFor(estimate) * price ? 'the balance does not cover the gas limit of this step' : null;
}
