'use client';
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { PUBLISHED_CHECKERS } from '@cipherramp/protocol/constants';
import { deskReader } from '../lib/chain';
import { bscTx, RATE } from '../lib/config';
import { openReader } from '../lib/fhe';
import { bnb, clock, date, short, usd } from '../lib/format';
import { EXAMPLE, recorded } from '../lib/recorded-run';
import { fromHash, type PublicSide, type Reading, readShared, receiptHash, type Shared } from '../lib/share';
import { Copy, Out } from './bits';
import { useDeps } from './deps';
import { Section } from './sections';
import { Stranger } from './slip';

const Hidden = ({ width }: { width: number }) => (
  <><span className="bar" style={{ width: `${width}ch` }} aria-hidden>{'█'.repeat(width)}</span><span className="sr">(hidden)</span></>
);

/** The same payment twice: without the link and with it. */
function Sides({ seen, amount }: { seen: PublicSide; amount: string | null }) {
  const { release } = seen;
  const both = (what: string, value: ReactNode) => <tr key={what}><th scope="row">{what}</th><td>{value}</td><td>{value}</td></tr>;
  return (
    <figure className="glance">
      <table>
        <thead><tr><td /><th scope="col">Anyone sees</th><th scope="col">This link shows</th></tr></thead>
        <tbody>
          <tr>
            <th scope="row">Test dollars</th>
            <td><Hidden width={8} /></td>
            <td>{amount === null ? '(not read)' : <mark className="lit">{amount}</mark>}</td>
          </tr>
          {both('Received by', short(seen.to))}
          {release?.at ? both('Released', `${date(release.at)}, ${clock(release.at)} UTC`) : null}
          {release ? both('tBNB for gas', bnb(release.gas)) : null}
        </tbody>
      </table>
    </figure>
  );
}

function Receipt({ shared, reading, onRetry, open }: { shared: Shared; reading: Reading; onRetry: () => void; open: typeof openReader }) {
  const { state, seen } = reading;
  const amount = state === 'ok' ? usd(reading.amount) : null;
  const known = seen !== null && PUBLISHED_CHECKERS.includes(seen.checker);
  const failed = state === 'wrong' || state === 'unavailable';
  return (
    <div className="order" data-receipt={state}>
      {known ? (
        <p className="stop"><strong>An example.</strong> This is a recorded run of ours. We published its key, so everybody can open this receipt. It says nothing about who sent it to you.</p>
      ) : null}
      {state === 'ok' ? (
        <>
          <p className="arrived"><mark className="lit">{amount}</mark> cUSDCMock</p>
          <p>The CipherRamp desk paid this to <Copy value={reading.seen.to} what="address" /> on BNB Chain testnet{reading.seen.release?.at ? `, on ${date(reading.seen.release.at)}` : ''}.</p>
        </>
      ) : null}
      <p className="status" role="status">
        {state === 'chain' ? 'Your browser reads the order from BNB Chain…' : null}
        {state === 'zama' ? 'Zama’s network decrypts the amount for this tab. The first time, your browser loads several MB of code for it…' : null}
        {state === 'ok' ? <>Read by your browser just now<span className="sr">: {amount} cUSDCMock, paid to {short(reading.seen.to)}</span>.</> : null}
        {state === 'wrong' ? `This link does not work: ${reading.why}.` : null}
        {state === 'unavailable' ? `The amount could not be read now: ${reading.why}. That does not mean that it is 0, or that the link is wrong.` : null}
      </p>
      {failed ? <button type="button" className="btn-line" onClick={onRetry}>Try again</button> : null}
      {seen ? <Sides seen={seen} amount={amount} /> : null}
      {seen?.release ? <p><Out className="tall" href={bscTx(shared.settleTx)}>The release on BNB Chain ↗</Out></p> : null}
      {state === 'ok' ? <Stranger handle={reading.seen.handle} open={open} label="Try to read the amount without this link" /> : null}
    </div>
  );
}

export function ReceiptPage() {
  const deps = useDeps();
  const [shared, setShared] = useState<Shared | 'none' | 'broken' | null>(null);
  const [reading, setReading] = useState<Reading>({ state: 'chain', seen: null });
  const turn = useRef(0);
  useEffect(() => {
    let have: Shared | null = null;
    const look = () => {
      const { hash } = window.location;
      const next = fromHash(hash);
      if (next === 'none' && hash !== '' && have) {
        // "Skip to content" changes that part too. Put back, so that a reload or a copy of the address still has the receipt.
        window.history.replaceState(window.history.state, '', receiptHash(have));
        return;
      }
      have = typeof next === 'object' ? next : null;
      setReading({ state: 'chain', seen: null }); // in the same step, so that no amount stands beside another order
      setShared(next);
    };
    look();
    window.addEventListener('hashchange', look);
    return () => window.removeEventListener('hashchange', look);
  }, []);
  // The example happened on the real networks, also when the page runs against the mock.
  const example = typeof shared === 'object' && shared?.orderId === recorded.quote.orderId.toLowerCase();
  const open = example || !deps ? openReader : deps.openReader;
  const read = useCallback(() => {
    if (!deps || shared === null || typeof shared !== 'object') return;
    const mine = ++turn.current;
    void readShared(shared, { chain: example ? deskReader() : deps.chain, open }, (r) => mine === turn.current && setReading(r));
  }, [deps, shared, example, open]);
  useEffect(() => {
    read();
    return () => void turn.current++;
  }, [read]);

  return (
    <>
      <div className="column page">
        <h1 className="small-title">Private receipt</h1>
        {shared === null ? <p className="status" role="status">Looking for a receipt in the link…</p> : null}
        {shared === 'broken' ? <p className="status" role="status">This link is not complete. A part of it was lost or changed on the way: ask for it again, and copy the whole of it.</p> : null}
        {shared === 'none' || shared === 'broken' ? (
          <>
            <p>
              On BNB Chain everybody sees that an order paid an address, and nobody outside sees how much. Whoever made the order can show it to one person, a bookkeeper or the person who was paid, with one link. It
              opens that order’s amount and no other.
            </p>
            <p>You make it at the end of an order, on its slip: “Make a private receipt link”.</p>
            <p><a className="btn" href={EXAMPLE}>Open an example</a></p>
            <p className="fine">The example is a recorded run of ours, whose key we published.</p>
          </>
        ) : null}
        {typeof shared === 'object' && shared ? <Receipt shared={shared} reading={reading} onRetry={read} open={open} /> : null}
      </div>
      <Section title="What a receipt shows, and what it does not">
        <ol className="claims">
          <li><strong>The chain’s word, not the sender’s.</strong> Your browser reads the order from BNB Chain and has Zama’s network decrypt the amount. The link holds no amount, so nobody can write a false one into it.</li>
          <li><strong>Not who paid.</strong> Nor who sent you the link: links can be passed on. Compare the address and the day with what you expect.</li>
          <li><strong>Not the Zcash payment.</strong> That shielded ZEC came first is the desk’s word here. The ZEC amount can be worked out from the fixed demo rate, {String(RATE / 1_000_000n)} dollars per ZEC.</li>
          <li><strong>Nothing else of the receiver’s.</strong> It decrypts neither the balance nor another payment. For a new address this amount was the whole balance at that moment.</li>
          <li><strong>It cannot be taken back.</strong> Whoever has the link, or can read the chat it was sent in, can open it for as long as these test networks keep the order.</li>
          <li><strong>No server gets the key.</strong> It stands behind the “#” of the link, which browsers do not send to a website. This page asks public servers of BNB Chain and Zama’s network, not the desk. Your browser keeps the link in its history, and so does the service that syncs it, if you use one.</li>
          <li><strong>Test money.</strong> These dollars have no value.</li>
        </ol>
      </Section>
    </>
  );
}
