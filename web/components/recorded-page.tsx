import { recorded } from '../lib/recorded-run';
import { RecordedPanel } from './recorded';
import { Section, TrustList } from './sections';

export const RecordedPage = () => (
  <>
  <RecordedPanel
    lead={
      <>
        <h1 className="small-title">A recorded real run</h1>
        <p>
          A real payment on Zcash testnet and a real release on BNB Chain testnet, made through this site, with the times written down then. The visitor was a program of ours that runs this
          site’s own code. The links are real. Source: <code>{recorded.source}</code>
        </p>
      </>
    }
  />
  <Section title="What you still have to trust" id="trust"><TrustList /></Section>
  </>
);
