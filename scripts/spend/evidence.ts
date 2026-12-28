// evidence/g4-<UTC time>-spend-<app>.json. Its outer part is the website's receipt of the order in the form it always had,
// so `pnpm verify` reads it as such; `elsewhere` beside it says what the new address did in the other team's app, and
// `node scripts/verify-spend.ts` checks both. Only what is named here is written, and nothing if a key would be in it.
import { formatEther } from 'viem';
import { toJson } from '../../services/src/core/util.ts';
import { AMOUNTS, APPS, READ_ON, STEPS } from './apps.ts';
import { GIFT } from './plan.ts';
import type { Check } from './scenarios.ts';
import type { Secrets } from './secrets.ts';
import type { Data } from './state.ts';

export const SPEND_SCHEMA = 'cipherramp/spend/1';
export const PAID_BY = { new: 'the gas that came with the order', helper: 'the helper wallet, which is ours' } as const;
export const NOTE =
  'Testnet only. Anyone can make these test dollars, so this shows a way and not a value. The team of the other app does not work with CipherRamp. The helper wallet and the third address are ours.';

export const gasWords = (used: bigint) => `the new address used ${formatEther(used)} of ${formatEther(GIFT)} tBNB`;

export function evidenceOf(data: Data, payee: string | null, checks: readonly Check[], finishedAt: string, simulated: boolean): Record<string, unknown> {
  const app = APPS[data.app];
  const receipt = data.receipt as { quote: { recipient: string; orderId: string }; settle: { tx: string } };
  const steps = STEPS[data.app].map(({ id, what }) => {
    const s = data.steps[id]!;
    return {
      id, what, by: s.by, tx: s.tx, from: s.from, to: s.to, nonce: s.nonce, block: s.result!.block, gasUsed: s.result!.gasUsed, gasPrice: s.gasPrice, fee: s.result!.fee, gasPaidFrom: PAID_BY[s.by],
    };
  });
  const spent = (by: 'new' | 'helper') => steps.filter((s) => s.by === by).reduce((n, s) => n + BigInt(s.fee), 0n);
  const left = GIFT - spent('new');
  const { council, proposal, moved, paid } = data.facts;
  return {
    ...data.receipt,
    elsewhere: {
      schema: SPEND_SCHEMA, simulated, note: NOTE,
      app: { id: app.id, name: app.name, by: app.by, repo: app.repo, source: app.source, readOn: READ_ON, contract: app.contract },
      startedAt: data.startedAt, finishedAt,
      order: { orderId: receipt.quote.orderId, release: receipt.settle.tx },
      parties: { new: receipt.quote.recipient, ...(data.helper && { helper: data.helper }), ...(payee && { payee }) },
      fresh: data.fresh,
      ...(council && { council, proposal }),
      amounts: Object.fromEntries(Object.entries(AMOUNTS[data.app]).map(([k, v]) => [k, String(v)])),
      ciphertexts: { ...(moved && { moved }), ...(paid && { paid }) },
      steps,
      ...(data.closedBy && { closedBy: data.closedBy }),
      gas: { withTheOrder: String(GIFT), usedByNew: String(spent('new')), leftOfNew: String(left), usedByHelper: String(spent('helper')), words: gasWords(spent('new')) },
      checks,
    },
  };
}

export function render(evidence: unknown, secrets: Secrets): string {
  if (secrets.size < 3) throw new Error('the search for keys has nothing to look for; nothing was written');
  const text = `${toJson(evidence)}\n`;
  if (secrets.isIn(text)) throw new Error('a key would have been written; nothing was');
  if (/"(raw|session|payeeKey|runSecret|\w*Key)"/.test(text.replaceAll('"payKey"', ''))) throw new Error('a field that may hold a key would have been written; nothing was');
  return text;
}
