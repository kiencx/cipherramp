// The states of docs/DESIGN-G2.md sections 2 and 8 the mock can play.
export const SCENARIOS = {
  happy: 'Everything works',
  'slow-blocks': 'Slow Zcash blocks (over 150 s)',
  reorg: 'A Zcash block is replaced',
  queue: 'Waiting for a place, then a run',
  full: 'Full, no place in the queue',
  'full-queue': 'Full, a place in the queue is free',
  paused: 'Paused: Zcash server down',
  'payer-empty': 'Paused: payer wallet empty',
  unreachable: 'Back end unreachable',
  starting: 'Back end just started, chain not read yet',
  'visitor-limit': 'Visitor’s own limit reached',
  'visitor-open': 'Visitor has another run open',
  'zero-lock': 'The lock is 0',
  'reserve-hangs': 'Reservation takes over two minutes',
  'reserve-failed': 'Reservation failed',
  'relayer-down-lock': 'Relayer down before the lock check',
  'relayer-down-balance': 'Relayer down after the release',
  'not-paid': 'The payment could not be sent',
  'zcash-down': 'Zcash server down after the payment',
  'rate-limited': 'Release limit of the hour reached',
  'settler-no-gas': 'Settler without gas',
  'drip-failed': 'No gas left to give',
  blocked: 'Recipient blocked by the token',
  'onward-fails': 'Pay with it: too little gas',
  'onward-stuck': 'Pay with it: not confirmed for a while',
  'onward-unread': 'Pay with it: the amounts cannot be read yet',
  'onward-reverts': 'Pay with it: the token refuses',
  'onward-elsewhere': 'Pay with it: another tab was faster',
  'onward-zero': 'Pay with it: an encrypted zero moves',
  'false-block': 'Lying desk: another Zcash block',
  'false-txid': 'Lying desk: another Zcash transaction',
  'no-payment': 'Lying desk: Zcash has no such payment',
  'other-payment': 'Lying desk: released for another payment',
  'other-order': 'Lying desk: released another order',
  'other-token': 'Another token, in quote and contract',
  'short-release': 'Less arrives than the quote says',
  underpaid: 'Less arrives, and the desk sees it',
  'zcash-silent': 'Zcash server silent for the browser',
  'order-gone': '/pay: the lock is gone, the desk says nothing',
  'own-unpaid': '/pay: nobody pays',
  'own-stranger': '/pay: a payment is seen and never mined',
  'own-short': '/pay: too little was paid',
  'own-short-exact': '/pay: too little, then the full amount',
  'own-late': '/pay: paid too late',
  'own-relayer-down': '/pay: receipt cannot be read',
  'hold-never': '/balance: the address never held the token',
  'hold-zama-down': '/balance: Zama does not answer',
  'hold-no-right': '/balance: not on the access list',
  'hold-no-gas': '/balance: too little gas',
  'hold-refused': '/balance: the token would refuse',
  'hold-zero': '/balance: an encrypted zero moves',
  'hold-reverts': '/balance: the transfer fails',
  'hold-unread': '/balance: unreadable after sending',
  'hold-lost': '/balance: never final',
  'lie-recipient': 'Lying quote: recipient',
  'lie-checker': 'Lying quote: checker',
  'lie-zatoshi': 'Lying quote: amount of ZEC',
  'lie-payout': 'Lying quote: payout',
  'lie-payTo': 'Lying quote: Zcash address',
  'lie-memo': 'Lying quote: memo',
  'lie-minConf': 'Lying quote: confirmations',
  'lie-payByHeight': 'Lying quote: last height',
  'lie-expiry': 'Lying quote: end of the lock',
  'lie-drip': 'Lying quote: gas',
  'lie-token': 'Lying quote: token',
  'lie-signature': 'Lying quote: signature',
} as const;
export type Scenario = keyof typeof SCENARIOS;
export const COOKIE = 'cr_mock';
export interface MockSettings {
  scenario: Scenario;
  /** How much faster than life the mock's clock runs. */
  speed: number;
}
export function parseSettings(cookie: string | undefined): MockSettings {
  const [name = '', speed = ''] = decodeURIComponent(cookie ?? '').split('|');
  const n = Number(speed);
  return { scenario: Object.hasOwn(SCENARIOS, name) ? (name as Scenario) : 'happy', speed: Number.isFinite(n) && n >= 1 && n <= 60 ? n : 1 };
}
/** The one switch. `next build` replaces NODE_ENV, so in a production build this is `false` and the mock is left out. */
export const mockEnabled = (): boolean => process.env.NODE_ENV === 'development' && process.env.CIPHERRAMP_MOCK === '1';
