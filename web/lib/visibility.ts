// "Who can see what": docs/DESIGN-G2.md 3.4. The table on the page and the "View as" control both read this file.
import { LIMITS } from './config';
import { bnb, usd } from './format';

export type Viewer = 'public' | 'desk' | 'you';
export const VIEWERS: { id: Viewer; label: string }[] = [
  { id: 'public', label: 'Public' },
  { id: 'desk', label: 'The desk' },
  { id: 'you', label: 'You' },
];
export type Fact = 'shielded' | 'zec' | 'sender' | 'receiver' | 'memo' | 'funded' | 'dollars' | 'balance' | 'spent' | 'gas' | 'cap' | 'pairing' | 'demoPairing';

export const COLUMNS = ['Anyone, on Zcash', 'Anyone, on BNB Chain', 'The desk', 'You', 'Zama, and the token’s administrator'] as const;
interface Row {
  fact: Fact;
  what: string;
  cells: readonly [string, string, string, string, string];
  /** May this viewer read the value itself? */
  sees: Record<Viewer, boolean>;
}
const all = { public: true, desk: true, you: true };
const parties = { public: false, desk: true, you: true };

export const ROWS: readonly Row[] = [
  { fact: 'shielded', what: 'A shielded Zcash transaction happened, when, and its fee', cells: ['yes', '–', 'yes', 'yes', '–'], sees: all },
  { fact: 'zec', what: 'ZEC amount', cells: ['no', '–', 'yes', 'yes', '–'], sees: parties },
  {
    fact: 'sender', what: 'Who paid (Zcash sender)', sees: parties,
    cells: ['no', '–', 'no for your own wallet; yes in the one-button run, where the desk’s operator also runs the payer', 'yes', '–'],
  },
  {
    fact: 'receiver', what: 'The desk’s Zcash address as receiver of this transaction', sees: parties,
    cells: ['no (the address itself is published on this site)', '–', 'yes', 'yes', '–'],
  },
  { fact: 'memo', what: 'The memo, which names the BNB Chain order', cells: ['no', '–', 'yes', 'yes', '–'], sees: parties },
  { fact: 'funded', what: 'That address X is being funded by this desk, and when', cells: ['–', 'yes', 'yes', 'yes', 'yes'], sees: all },
  {
    fact: 'dollars', what: 'Dollar amount locked and paid', sees: parties,
    cells: [
      '–', 'no: a ciphertext handle', 'yes', 'yes: checker and recipient keys, and whoever you send a private receipt',
      'Zama’s key holders could, acting together. The administrator could add an observer for the payment receipt and balances, not for the lock',
    ],
  },
  {
    fact: 'balance', what: 'X’s balance afterwards', sees: { public: false, desk: false, you: true },
    cells: ['–', 'no', 'not from the chain; it knows what it paid in', 'yes: recipient key only', 'as above'],
  },
  {
    fact: 'spent', what: 'A payment X makes later', sees: { public: false, desk: false, you: true },
    cells: ['–', 'payer, payee, time and gas; the amount is a ciphertext', 'the same as anyone', 'yes, and so can the payee read what it received', 'as above'],
  },
  { fact: 'gas', what: `The gas amount, ${bnb(LIMITS.gasDrip)} tBNB`, cells: ['–', 'yes, the same for every order', 'yes', 'yes', 'yes'], sees: all },
  { fact: 'cap', what: `Upper limit of any payout (${usd(LIMITS.maxOrder)} cUSDCMock)`, cells: ['–', 'yes', 'yes', 'yes', 'yes'], sees: all },
  {
    fact: 'pairing', what: 'Which Zcash transaction paid which order', sees: parties,
    cells: ['no identifier in common; timing can suggest it', 'no identifier in common; timing can suggest it', 'yes', 'yes', '–'],
  },
  {
    fact: 'demoPairing', what: 'The same, for one-button runs', sees: all,
    cells: [
      'yes: the desk publishes the link for demo orders so that anyone can check them', 'yes: the desk publishes the link for demo orders so that anyone can check them',
      'yes', 'yes', '–',
    ],
  },
];
const bySight = new Map(ROWS.map((r) => [r.fact, r.sees]));
export const maySee = (viewer: Viewer, fact: Fact): boolean => bySight.get(fact)![viewer];
