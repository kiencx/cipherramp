'use client';
import { type FormEvent, type ReactNode, useEffect, useId, useMemo, useState, useSyncExternalStore } from 'react';
import { getAddress } from 'viem';
import { bscTx, PERMIT_DAYS, TOKEN } from '../lib/config';
import { bnb, clock, short, usd } from '../lib/format';
import { type Holding, HoldingSession, NOTHING, type Note, parseUsd, payeeError, type Read, type Send, usdError } from '../lib/holding';
import { CHAIN, findWallets, type FoundWallet } from '../lib/wallet';
import { Copy, Out } from './bits';
import { type Deps, useDeps } from './deps';

const NOTES: Record<Note, string> = {
  'connect-declined': 'You declined in your wallet. This page knows none of your addresses.',
  'connect-pending': 'Your wallet still shows an earlier question of this site. Open the wallet and answer it, then try again.',
  'connect-failed': 'The wallet did not connect. Open it, unlock it and try again.',
  'no-account': 'The wallet named no account. Unlock it, allow one account for this site and try again.',
  'switch-declined': 'You declined in your wallet. It is still on the other network.',
  'switch-pending': 'Your wallet still shows an earlier question of this site. Open the wallet and answer it.',
  'switch-failed': 'Your wallet is still on the other network. Try again, or choose BNB Smart Chain Testnet in the wallet itself.',
  changed: 'The account or the network of your wallet changed, so what this page had read is gone from it.',
  'changed-stopped': 'The account or the network of your wallet changed. The transfer was stopped before your wallet got it: nothing was sent.',
  gone: 'The wallet is no longer connected, so what this page had read is gone from it.',
  'gone-stopped': 'The wallet is no longer connected. The transfer was stopped before your wallet got it: nothing was sent.',
};
const STOPPED: Record<Extract<Send, { state: 'stopped' }>['why'], string> = {
  declined: 'You declined in your wallet.',
  less: 'The balance has changed since it was read, and it is now smaller than this amount.',
  gas: 'There is too little tBNB for the gas.',
  token: 'The token would refuse this transfer.',
  chain: 'The public servers of BNB Chain did not answer.',
  zama: 'The balance has changed since it was read, and Zama’s network did not answer about the new one.',
  encrypt: 'The amount could not be encrypted. Zama’s testnet or your connection may be slow or down.',
  pending: 'Your wallet still shows an earlier question of this site. Open the wallet and answer it, then try again.',
  wallet: 'Your wallet could not do this.',
  lapsed: 'The balance has changed since it was read, and to read it again Zama’s network wants a new signature. Show your balance again, then send.',
  note: 'This browser does not let the page note down that a transfer is under way, and after a reload you could send it twice.',
};
const sentence = (t: string | undefined) => (t ? ` ${t}.` : '');

function Reading({ read }: { read: Read }) {
  if (read.state === 'busy') {
    return <>{read.step === 'chain' ? 'Reading BNB Chain, and loading Zama’s code: several MB, unless this browser has it already…' : read.step === 'sign' ? 'Look at your wallet: it asks you to sign a message…' : 'Zama’s network decrypts the balance for this tab…'}</>;
  }
  if (read.state !== 'failed') return null;
  const unknown = 'The balance is not known. That does not mean it is 0.';
  if (read.why === 'declined') return <>You declined the signature, so nothing was decrypted. {unknown}</>;
  if (read.why === 'wallet') return <>Your wallet did not sign.{sentence(read.text)} {unknown}</>;
  if (read.why === 'chain') return <>The public servers of BNB Chain did not answer. {unknown}</>;
  if (read.why === 'refused') return <>On BNB Chain this address is not on the access list of its balance value, so it was not decrypted. {unknown}</>;
  return <>Zama’s network or a public server did not answer. {unknown}</>;
}

function Outcome({ send }: { send: Send }) {
  if (send.state === 'no') return null;
  const tx = 'tx' in send ? <Out className="tx" href={bscTx(send.tx)}>{short(send.tx)} ↗</Out> : null;
  const to = 'to' in send ? <Copy value={send.to} what="address" /> : null;
  if (send.state === 'busy') {
    return <p>{{
      check: 'Looking whether the balance is still the same…', encrypt: 'Your browser encrypts the amount. This can take half a minute…', cost: 'Asking BNB Chain what the transfer costs…',
      wallet: 'Look at your wallet: it asks you to confirm the transfer…',
    }[send.step]}</p>;
  }
  if (send.state === 'stopped') return <p>{STOPPED[send.why]}{sentence(send.text)} <strong>Nothing was sent.</strong></p>;
  if (send.state === 'unknown' && send.text === null) return <p><strong>This page lost track of the transfer.</strong> It may have been sent.</p>;
  if (send.state === 'unknown') return <p><strong>Your wallet gave no clear answer.</strong> It said: {send.text}. The transfer may have been sent.</p>;
  if (send.state === 'mining') {
    return send.slow
      ? <p><strong>Not final after three minutes.</strong> It may still go through, or you may have replaced it in the wallet. {tx}</p>
      : <p>Your wallet sent it. Waiting until BNB Chain has made it final… {tx}</p>;
  }
  if (send.state === 'reading' && send.sign) return <p>Look at your wallet: your right to read has ended, and it asks you to sign that message again. {tx}</p>;
  if (send.state === 'reading') return <p>Final. That does not say yet how much moved: your browser reads the balance again… {tx}</p>;
  if (send.state === 'reverted') return <p><strong>The transaction failed on BNB Chain.</strong> No dollars moved; the gas was used. {tx}</p>;
  if (send.state === 'unread') return <p><strong>The transaction is final, but how much it moved is not confirmed.</strong> The token does not fail when a balance is too small: it moves an encrypted 0. Your browser could not read the new balance. To read it again, your wallet may have to sign once more. {tx}</p>;
  if (send.moved === 0n) return <p><strong>No dollars were sent.</strong> The transaction went through, but the token moved an encrypted 0 instead of {usd(send.amount)}. That is what it does when the balance is too small. {tx}</p>;
  if (send.moved !== send.amount) return <p><strong>The token moved {usd(send.moved)} cUSDCMock, not {usd(send.amount)}.</strong> To {to}. {tx}</p>;
  return (
    <>
      <p><strong>Sent {usd(send.moved)} cUSDCMock</strong> to {to}. Your browser read this after the transaction was final, and the balance above with it. Gas: {bnb(send.cost)} tBNB. {tx}</p>
      {send.also ? <p>Another transfer changed the balance at about the same time.</p> : null}
    </>
  );
}

/** While a transfer that this tab handed over is not settled: no form, and the way back to it. */
function Handed({ holding: h, session }: { holding: Holding; session: HoldingSession }) {
  if (!h.handed) return null;
  const { tx, open } = h.handed;
  const { send } = h;
  if (open) {
    return <p className="fine">The transfer is in your wallet. If it still shows the request, confirm or decline it there. If it shows nothing, look under Activity in the wallet, then reload this page. This page does not send it a second time.</p>;
  }
  if (send.state === 'reading' || (send.state === 'mining' && !send.slow)) return null;
  const mine = send.state === 'mining' || send.state === 'unread';
  return (
    <div className="stop">
      {send.state === 'no' ? (
        <p><strong>This tab has handed a transfer to your wallet before.</strong> The page does not know what became of it. {tx ? <Out className="tx" href={bscTx(tx)}>{short(tx)} ↗</Out> : null}</p>
      ) : null}
      <p>{tx
        ? 'Look at this transaction before you send anything again, here or under Activity in your wallet.'
        : 'Look under Activity in your wallet before you send anything again. If the wallet still shows the request and you do not want it any more, decline it.'}</p>
      <p className="pair">
        {mine ? <button type="button" className="btn-line" onClick={() => void session.look()}>{send.state === 'unread' ? 'Read it again' : 'Look for it again'}</button> : null}
        <button type="button" className="btn-line" disabled={h.read.state === 'busy'} onClick={session.looked}>I have looked in my wallet</button>
      </p>
    </div>
  );
}

/** For a visitor without a wallet: what the page did in our own try with one. Numbers and transactions of order E in the README. */
const Example = () => (
  <section className="stop" data-example>
    <h2>Example, not your balance</h2>
    <p>On 28 December 2026 we used this page with a real browser wallet, on an address that one order had paid.</p>
    <dl className="rows">
      <div><dt>Received</dt><dd><b className="num">0.1242</b> cUSDCMock</dd></div>
      <div><dt>Sent on</dt><dd><b className="num">0.05</b></dd></div>
      <div><dt>Left</dt><dd><b className="num">0.0742</b></dd></div>
    </dl>
    <p className="pair">
      <Out className="tall" href={bscTx('0xfc4f0b5064a3a0df4edc4713e8b5f415801419fb793d07f989ca7dcd60dbcba1')}>The release</Out>
      <Out className="tall" href={bscTx('0x29ce01755829b31b9c3c2e0f6e7098a3ac8cc449ed6561ddc2e67c08f794c532')}>The transfer</Out>
    </p>
    <p className="fine">Open the two transactions: they show who, when and to whom, but no amount. The amounts here are our word.</p>
  </section>
);

function SendForm({ holding: h, session }: { holding: Holding; session: HoldingSession }) {
  const [to, setTo] = useState('');
  const [amount, setAmount] = useState('');
  const [tried, setTried] = useState(false);
  const id = useId();
  const { read, send, account } = h;
  const given = h.handed !== null && !h.handed.open;
  useEffect(() => {
    if (!given) return; // the wallet has it: another transfer is typed anew, so that one more click does not repeat this one
    setTo('');
    setAmount('');
    setTried(false);
  }, [given]);
  if (read.state !== 'ok' || !account || h.handed) return null;
  if (read.value === 0n) return <p>There is nothing to send.</p>;
  const busy = send.state === 'busy';
  const [badTo, badAmount] = [payeeError(to, account), usdError(amount, read.value)];
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setTried(true);
    const value = parseUsd(amount);
    if (badTo || badAmount || value === null) {
      document.getElementById(badTo ? `${id}-to` : `${id}-usd`)?.focus();
      return;
    }
    void session.send(getAddress(to.trim()), value);
  };
  return (
    <form className="order-form" onSubmit={submit} noValidate>
      <h2>Send some of it</h2>
      <label htmlFor={`${id}-to`}>BNB Chain address that receives it</label>
      <input
        id={`${id}-to`} value={to} onChange={(e) => setTo(e.currentTarget.value)} placeholder="0x…" autoComplete="off" autoCapitalize="none" spellCheck={false} readOnly={busy}
        aria-invalid={tried && badTo !== null} aria-describedby={`${id}-to-note`}
      />
      <p className="fine" id={`${id}-to-note`}>{tried && badTo ? <strong role="alert">{badTo}</strong> : 'What is sent cannot be called back.'}</p>
      <label htmlFor={`${id}-usd`}>Amount in cUSDCMock</label>
      <input
        id={`${id}-usd`} value={amount} onChange={(e) => setAmount(e.currentTarget.value)} placeholder="0.05" inputMode="decimal" autoComplete="off" readOnly={busy}
        aria-invalid={(tried || amount !== '') && badAmount !== null} aria-describedby={`${id}-usd-note`}
      />
      <p className="fine" id={`${id}-usd-note`}>{(tried || amount !== '') && badAmount ? <strong role="alert">{badAmount}</strong> : `At most ${usd(read.value)}.`}</p>
      <button type="submit" className="btn" disabled={busy}>Encrypt and send</button>
      <p className="fine">
        Your wallet then shows one call of the token <code>{short(TOKEN)}</code> with 0 tBNB on chain {CHAIN}. It does not show the amount in plain numbers, because your browser has encrypted it.
      </p>
    </form>
  );
}

function Connected({ holding: h, session }: { holding: Holding; session: HoldingSession }) {
  const { read, send } = h;
  const wrong = h.chainId !== CHAIN;
  const [reading, following] = [read.state === 'busy', send.state === 'mining' || send.state === 'reading' || send.state === 'unread'];
  return (
    <>
      <dl className="rows">
        <div><dt>Wallet</dt><dd>{h.wallet}</dd></div>
        <div><dt>Address</dt><dd><Copy value={h.account!} what="address" /></dd></div>
        <div><dt>Network</dt><dd>{wrong ? `another one${h.chainId === null ? '' : `, chain ${h.chainId}`}` : `BNB Smart Chain testnet, chain ${CHAIN}`}</dd></div>
      </dl>
      {wrong ? (
        <>
          <p>This page signs and sends only on BNB Smart Chain testnet, chain {CHAIN}. If your wallet does not know that network yet, it asks whether to add it.</p>
          <button type="button" className="btn" disabled={h.switching} onClick={() => void session.switch()}>{h.switching ? 'Look at your wallet…' : 'Switch to BNB Smart Chain testnet'}</button>
        </>
      ) : (
        <>
          {read.state === 'ok' ? (
            <div data-balance>
              <p className="arrived"><mark className="lit">{usd(read.value)}</mark> <span>cUSDCMock</span></p>
              <p>and <b className="num">{bnb(read.wei)}</b> tBNB for gas. Decrypted for this tab at {clock(read.at)} UTC. On BNB Chain the balance is a ciphertext.</p>
            </div>
          ) : null}
          {read.state === 'never' ? (
            <div data-balance>
              <p><strong>This address has never held this token.</strong> There is nothing to decrypt. If you paid for an order, connect the address that you entered for it.</p>
              <p>It has <b className="num">{bnb(read.wei)}</b> tBNB. If dollars arrive here later and you read it again, your wallet will ask you to sign a message, which costs no gas and moves nothing.</p>
            </div>
          ) : null}
          {(read.state === 'no' || read.state === 'failed') && !h.mayRead && !following ? (
            <p>
              Your wallet will ask you to <strong>sign a message</strong>. That costs no gas and moves nothing. It lets this tab read what this address may read in this one token, for {PERMIT_DAYS === 1 ? 'one day' : `${PERMIT_DAYS} days`}: the balance and the
              amounts of its transfers. The right is kept in the memory of this tab, and is gone from it with a reload or another account.
            </p>
          ) : null}
          {following ? null : (
            <button type="button" className={read.state === 'ok' || read.state === 'never' ? 'btn-line' : 'btn'} disabled={reading || send.state === 'busy'} onClick={() => void session.read()}>
              {reading ? 'Reading…' : read.state === 'ok' || read.state === 'never' ? 'Read it again' : read.state === 'failed' ? 'Try again' : 'Show my balance'}
            </button>
          )}
          <p className="status" role="status"><Reading read={read} /></p>
          <SendForm holding={h} session={session} />
          <div role="status" data-send={send.state}><Outcome send={send} /></div>
        </>
      )}
      <Handed holding={h} session={session} />
      <p><button type="button" className="btn-line" onClick={session.forget}>Disconnect here</button></p>
    </>
  );
}

function Choose({ wallets, busy, onConnect }: { wallets: readonly FoundWallet[] | null; busy: boolean; onConnect: (w: FoundWallet) => void }) {
  if (!wallets) return <p role="status">Looking for a wallet in this browser…</p>;
  if (!wallets.length) {
    return (
      <>
      <div className="stop" data-no-wallet>
        <p><strong>No wallet was found in this browser.</strong></p>
        <p>This page needs a wallet extension for BNB Chain that holds the address your dollars were released to. Install it or turn it on in this browser, then reload the page.</p>
      </div>
      <Example />
      </>
    );
  }
  return (
    <>
      <p><strong>Connect the very address that received the dollars.</strong> Any other address has a balance of its own.{wallets.length > 1 ? ' There is more than one wallet here: choose the one that holds it.' : ''}</p>
      {wallets.map((w) => <p key={w.id}><button type="button" className={wallets.length > 1 ? 'btn-line' : 'btn'} disabled={busy} onClick={() => onConnect(w)}>Connect {w.name}</button></p>)}
      <p className="status" role="status">{busy ? 'Look at your wallet: it may ask which account this page may see…' : 'This page learns your address only after you click. It then sends it to public servers of BNB Chain and to Zama, not to the desk.'}</p>
    </>
  );
}

const none = () => () => {};
const nothing = () => NOTHING;
function useHolding(deps: Deps | null) {
  const [wallets, setWallets] = useState<readonly FoundWallet[] | null>(null);
  const session = useMemo(() => {
    if (!deps) return null;
    let storage: Storage | null = null;
    try {
      storage = window.sessionStorage;
    } catch {
      // blocked by the browser: then nothing is sent
    }
    return new HoldingSession({ chain: deps.chain, ...deps.holding, storage, storageKey: `${deps.storageKey}handed/1`, speed: deps.speed });
  }, [deps]);
  useEffect(() => () => session?.close(), [session]);
  useEffect(() => (deps ? findWallets((found) => setWallets(found.filter((w) => deps.holding.usable(w)))) : undefined), [deps]);
  const holding = useSyncExternalStore(session?.subscribe ?? none, session?.snapshot ?? nothing, nothing);
  return { session, holding, wallets };
}

export function BalancePage() {
  const deps = useDeps();
  const { session, holding: h, wallets } = useHolding(deps);
  let body: ReactNode = <Choose wallets={session && wallets} busy={h.stage === 'connecting'} onConnect={(w) => void session?.connect(w)} />;
  if (session && h.stage === 'connected') body = <Connected key={`${h.account}/${h.chainId}`} holding={h} session={session} />;
  return (
    <div className="column page balance-page">
      <h1 className="small-title">Your encrypted balance</h1>
      <p>See the dollars that an order released to your address, and send them on, with your own wallet.</p>
      <p className="fine">
        This is a testnet. Anyone can make these test dollars, and they have no value. That a transfer was made, when, who sent it and who received it is public on BNB Chain. Only the amounts of these dollars are encrypted.
      </p>
      <div className="order">
        {h.note ? <p className="stop" role="alert">{NOTES[h.note]}</p> : null}
        {body}
        {session && h.stage !== 'connected' ? <Handed holding={h} session={session} /> : null}
      </div>
    </div>
  );
}
