import type { ReactNode } from 'react';
import { bscTx } from '../lib/config';
import { trustLines } from '../lib/limits';
import { SPENT, SPENT_APPS, type Spent } from '../lib/spent';
import { type Fact, ROWS } from '../lib/visibility';
import { More } from './more';
import { SightTable } from './sight';

/** The rows of the table that are open on the front page; the others are one click away. */
const MAIN: readonly Fact[] = ['zec', 'dollars', 'funded', 'pairing', 'demoPairing'];
const REST = ROWS.map((r) => r.fact).filter((f) => !MAIN.includes(f));

/** A title in the left margin (above, on a phone) and its text in the slip's column. */
export const Section = ({ title, id, wide = false, children }: { title: string; id?: string; wide?: boolean; children?: ReactNode }) => (
  <section className={`sheet${wide ? ' sheet-wide' : ''}`} id={id}>
    <h2>{title}</h2>
    <div>{children}</div>
  </section>
);

const Lines = ({ from = 0, to }: { from?: number; to?: number }) => (
  <ol className="trust" start={from + 1}>
    {trustLines().slice(from, to).map(([bold, plain]) => (
      <li key={bold}><strong>{bold}</strong> {plain}</li>
    ))}
  </ol>
);
/** `folded`: the last seven behind one click. Only on the front page, and open there as well once a run has begun; never on /pay. */
export const TrustList = ({ folded = false }: { folded?: boolean }) =>
  folded ? (
    <>
      <Lines to={4} />
      <More label="Seven more limits: test money at a demo rate, Zama’s network, a stolen key, payments that are not refunded, and others"><Lines from={4} /></More>
    </>
  ) : <Lines />;

const Claims = () => (
  <ol className="claims">
    <li><strong>Locked before you pay.</strong> The desk sets your dollars aside on BNB Chain first. Your browser decrypts the lock and checks the number before any ZEC moves.</li>
    <li><strong>Paid in shielded ZEC.</strong> The Zcash transaction shows no amount, no sender and no receiver. Your order number travels in its encrypted memo.</li>
    <li>
      <strong>Arrives encrypted, with gas.</strong> The balance is a ciphertext on BNB Chain that the public cannot read. A little BNB arrives with it, so a brand-new address
      can spend at once.
    </li>
  </ol>
);

/** Nothing at all while no such run was made. `runs` is for the tests. */
export const SpentElsewhere = ({ runs = SPENT }: { runs?: readonly Spent[] }) =>
  runs.length === 0 ? null : (
    <Section title="Where the dollars can be spent">
      <p>In apps of other teams that take the same test token. We made these runs ourselves; those teams do not work with CipherRamp.</p>
      <ol className="claims">
        {runs.map((r) => {
          const app = SPENT_APPS[r.app];
          return (
            <li key={r.evidence}>
              <strong>{app.name}</strong>, <a href={app.repo} target="_blank" rel="noreferrer">by {app.by}</a>. On {r.date} a brand-new address, with only the{' '}
              <a href={bscTx(r.release)} target="_blank" rel="noreferrer">dollars and gas of one order</a>, {app.did}
              <div className="flex flex-wrap items-center gap-x-4">
                <span>Transactions: </span>
                {r.steps.map((s) => <a key={s.tx} className="tall" href={bscTx(s.tx)} target="_blank" rel="noreferrer">{app.words[s.id]}</a>)}
                <a className="tall" href={`https://github.com/kiencx/cipherramp/blob/main/evidence/${r.evidence}`} target="_blank" rel="noreferrer">Record of the run</a>
              </div>
            </li>
          );
        })}
      </ol>
      <p>This is a testnet, and anyone can make these test dollars. The runs show that the way works, not that the dollars have a value.</p>
    </Section>
  );

export const FrontMatter = () => (
  <>
    <Section title="An example">
      <p>
        You hold ZEC. A designer asks to be paid in dollars on BNB Chain. The routes we know that do this with real money end in a public token transfer: whoever looks up the
        designer’s address sees how much you paid.
      </p>
      <p>
        Here you pay from Noir Wallet. The designer’s address gets an encrypted balance, and enough BNB to move it. You, the designer and our desk can read the amount. Everyone else sees
        that the address was paid, and when. If somebody has to see the amount, a bookkeeper for example, you send a <a href="/receipt">private receipt</a>, one link that opens this payment and no
        other. Zama’s key holders could decrypt the amount too, but only by acting together.
      </p>
      <p className="fine">Made up to show the use: no customer has paid a designer this way, and today it works with test money only.</p>
    </Section>
    <Section title="Three things a run shows"><Claims /></Section>
    <SpentElsewhere />
    <Section title="Who can see what" wide>
      <SightTable facts={MAIN} open />
      <p>If X later unwraps to public USDC, that amount becomes public.</p>
      <p>A leaked desk viewing key would reveal every past payment’s amount and memo.</p>
      <details className="more">
        <summary>Eight more facts, and who sees your IP address</summary>
        <SightTable facts={REST} />
        <p>
          Your IP address is seen by Vercel and by the desk. The desk keeps only a salted hash of it. It deletes the salt soon after midnight UTC, or when a run that is still open then is over,
          and with it the hash. Hourly backups hold both for up to two more days, and the hosting provider’s own backups of the disk possibly longer. Your browser also reads from public servers,
          and each of them sees your address: up to three of BNB Chain (publicnode.com, bnbchain.org, drpc.org), one of Sepolia (publicnode.com), Zama’s relayer when you decrypt or encrypt, and Zama’s
          key store on Amazon S3 when it loads the encryption keys. The public Zcash server sees it only if you broadcast from your own wallet; for what this page asks it, it sees Vercel’s.
        </p>
      </details>
    </Section>
    <Section title="What you still have to trust" id="trust"><TrustList folded /></Section>
    <Section title="Not the first of its kind">
      <p>
        <a href="https://github.com/Himess/zec-desk" target="_blank" rel="noreferrer">zec-desk</a> swaps shielded ZEC for confidential USDC on Ethereum Sepolia and replaces the trusted desk
        with a zero-knowledge proof of payment. CipherRamp is narrower: BNB Chain only, one desk at a fixed rate. It is hosted, needs no EVM wallet or gas, and shows the payout before
        payment. A proof like theirs is the next step, not something we have.
        On BNB Chain <a href="https://github.com/sidecoo/zeckout" target="_blank" rel="noreferrer">Zeckout</a> has one, and has released real USDT with it; there the amount in dollars is public.
      </p>
    </Section>
  </>
);
