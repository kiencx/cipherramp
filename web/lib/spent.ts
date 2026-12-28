// Runs in which the address of an order used an app of another team. An entry is added only after such a run, from its file
// in evidence/ (test/spent.test.ts compares the two). While the list is empty the front page says nothing about it.
export type SpentApp = 'conclave' | 'veilline';
export interface Spent {
  app: SpentApp;
  /** Day of the last step, UTC: 2026-12-31. */
  date: string;
  /** The transaction in which the desk released the dollars and the gas. */
  release: `0x${string}`;
  /** Some of the steps, by the names the evidence file gives them, in their order. */
  steps: readonly { id: string; tx: `0x${string}` }[];
  /** The file in evidence/. */
  evidence: string;
}
export const SPENT: readonly Spent[] = [
  {
    app: 'conclave', date: '2026-12-28', release: '0xb52dba1b0b04e6fdfe0ebca2e67c500317efabd3cba0e77994d5d105a5d26048', evidence: 'g4-2026-12-28T07-09-26Z-spend-conclave.json',
    steps: [{ id: 'fund', tx: '0x6c2c0fd72f59435c0bfb25402bcaed7d016f37022a8950060f483b83275086f3' }, { id: 'propose', tx: '0x14d1601e194116c36dcb7ef4edab399529fdd2f7385f86782546de39be63d5c9' }, { id: 'vote', tx: '0x4c4e8c3644c9ae76aab4525c46e9794edcee779d195591b23d7dd1cda242ea37' }, { id: 'close', tx: '0x4518ff69b6fb961d9bf47bc62acd3599637b544cc1363a1a3dc278a7893fb99c' }, { id: 'finalize', tx: '0xb9159106f8fe70b96a16c332570857ca325bd63b155e4f3efc1f23f0618533d0' }],
  },
  {
    app: 'veilline', date: '2026-12-28', release: '0x555d66a696de03addbcabcafcede24f1b9c81308cd9bffb134a9f5693b4794c4', evidence: 'g4-2026-12-28T07-05-16Z-spend-veilline.json',
    steps: [{ id: 'open', tx: '0x4e5fd47b6c68343f47818badf2f87cb9b7570d0402298a424f98a5af0632958b' }, { id: 'operator', tx: '0x623c166af9f0d72f9f69e3b6b7a9124f09ca5acb0b81cc56157e665881a28014' }, { id: 'deposit', tx: '0xd2eac18bd6efcd99c0db90161d3ee2692ec1ed561b889240dcf5e7f89c477173' }],
  },
];

export const SPENT_APPS: Record<SpentApp, { name: string; by: string; repo: string; did: string; words: Record<string, string> }> = {
  conclave: {
    name: 'Conclave', by: 'SannyDermawan', repo: 'https://github.com/SannyDermawan/Conclave',
    did: 'paid part of its dollars into the treasury of a council of two signers, proposed a payment from it and voted for it, encrypted. The other signer and the address that was paid are ours.',
    words: { create: 'council made', fund: 'paid in', propose: 'proposed', vote: 'voted', 'helper-vote': 'second vote', close: 'vote closed', finalize: 'treasury paid', share: 'right to read' },
  },
  veilline: {
    name: 'veilline', by: 'PhiBao', repo: 'https://github.com/PhiBao/veilline',
    did: 'opened an account in its pool and deposited part of its dollars there.',
    words: { open: 'account opened', operator: 'pool allowed', deposit: 'deposited' },
  },
};
