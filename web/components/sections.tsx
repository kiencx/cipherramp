import type { ReactNode } from 'react';
import { trustLines } from '../lib/limits';
import { SightTable } from './sight';

/** A title in the left margin (above, on a phone) and its text in the slip's column. */
export const Section = ({ title, id, wide = false, children }: { title: string; id?: string; wide?: boolean; children?: ReactNode }) => (
  <section className={`sheet${wide ? ' sheet-wide' : ''}`} id={id}>
    <h2>{title}</h2>
    <div>{children}</div>
  </section>
);

export const TrustList = () => (
  <ol className="trust">
    {trustLines().map(([bold, plain]) => (
      <li key={bold}><strong>{bold}</strong> {plain}</li>
    ))}
  </ol>
);

const Claims = () => (
  <ol className="claims">
    <li><strong>Locked before you pay.</strong> The desk sets your dollars aside on BNB Chain first. Your browser decrypts the lock and checks the number before any ZEC moves.</li>
    <li><strong>Paid in shielded ZEC.</strong> The Zcash transaction shows no amount, no sender and no receiver. Your order number travels in its encrypted memo.</li>
    <li>
      <strong>Arrives encrypted, with gas.</strong> The balance is a ciphertext on BNB Chain that only the receiving address can read. A little BNB arrives with it, so a brand-new address
      can spend at once.
    </li>
  </ol>
);

export const FrontMatter = () => (
  <>
    <Section title="Three things this run shows"><Claims /></Section>
    <Section title="Who is it for">
      <p>Someone who holds ZEC and needs to fund or pay an address on BNB Chain without publishing the amount. The routes we know out of the shielded pool end in a public token transfer.</p>
    </Section>
    <Section title="Who can see what" wide>
      <SightTable />
      <p>
        Your IP address is seen by Vercel and by the desk. The desk keeps only a salted hash of it. It deletes the salt soon after midnight UTC, or when a run that is still open then is over,
        and with it the hash. Hourly backups hold both for up to two more days, and the hosting provider’s own backups of the disk possibly longer. Your browser also reads from public servers,
        and each of them sees your address: up to three of BNB Chain (publicnode.com, bnbchain.org, drpc.org), one of Sepolia (publicnode.com), Zama’s relayer when you decrypt or encrypt, and Zama’s
        key store on Amazon S3 when it loads the encryption keys. The public Zcash server sees it only if you broadcast from your own wallet; for what this page asks it, it sees Vercel’s.
      </p>
      <p>If X later unwraps to public USDC, that amount becomes public.</p>
      <p>A leaked desk viewing key would reveal every past payment’s amount and memo.</p>
    </Section>
    <Section title="What you still have to trust" id="trust"><TrustList /></Section>
    <Section title="Not the first of its kind">
      <p>
        <a href="https://github.com/Himess/zec-desk" target="_blank" rel="noreferrer">zec-desk</a> swaps shielded ZEC for confidential USDC on Ethereum Sepolia and replaces the trusted desk
        with a zero-knowledge proof of payment. CipherRamp is narrower: BNB Chain only, one desk at a fixed rate. It is hosted, needs no EVM wallet or gas, and shows the payout before
        payment. A proof like theirs is the next step, not something we have.
      </p>
    </Section>
  </>
);
