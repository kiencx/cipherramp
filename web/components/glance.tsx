import { bscTx, zcashTx } from '../lib/config';
import { bnb, date, short, usd, zec } from '../lib/format';
import { startOf } from '../lib/recorded';
import { recorded } from '../lib/recorded-run';
import { Out, Secret } from './bits';

const q = recorded.quote;
/** `funded` and `gas` are public, so they are written out in both columns. */
const LINES = [
  { what: 'ZEC paid', fact: 'zec', value: zec(BigInt(q.zatoshi)) },
  { what: 'Test dollars', fact: 'dollars', value: usd(BigInt(q.payout)) },
  { what: 'Received by', fact: 'funded', value: short(q.recipient) },
  { what: 'tBNB for gas', fact: 'gas', value: bnb(BigInt(q.drip)) },
] as const;

/** Beside the first button: one real order, as the two chains show it and as its payer sees it. The numbers are those of the recorded run. */
export const Glance = () => (
  <figure className="glance">
    <table>
      <thead>
        <tr><td /><th scope="col">The chains show</th><th scope="col">The payer sees</th></tr>
      </thead>
      <tbody>
        {LINES.map((l) => (
          <tr key={l.fact}>
            <th scope="row">{l.what}</th>
            <td><Secret fact={l.fact} viewer="public" value={l.value} /></td>
            <td><Secret fact={l.fact} viewer="you" value={l.value} mark={l.fact === 'zec' || l.fact === 'dollars'} /></td>
          </tr>
        ))}
      </tbody>
    </table>
    <figcaption>
      A recorded real run on two testnets, {date(startOf(recorded))}. The desk that sells the dollars
      reads the amounts too. For this order we published them, with its key, so that you can check them.
      <span className="pair">
        <Out className="tall" href={zcashTx(recorded.payment.txid)}>Payment on Zcash</Out>
        <Out className="tall" href={bscTx(recorded.settle.tx)}>Release on BNB Chain</Out>
      </span>
    </figcaption>
  </figure>
);
