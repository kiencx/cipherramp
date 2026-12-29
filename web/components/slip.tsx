'use client';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import type { Address, Hex } from 'viem';
import { bscAddress, bscTx, DESK, ONWARD, TOKEN, zcashTx } from '../lib/config';
import { askAsStranger, type OpenReader, type StrangerResult } from '../lib/fhe';
import { about, bnb, clock, date, group, short, usd, zec } from '../lib/format';
import { ZERO_HANDLE } from '@cipherramp/protocol/constants';
import { type Notice, onwardWords, type SlipModel } from '../lib/slip';
import type { Viewer } from '../lib/visibility';
import { Copy, Out, Secret, Stamp, useNow } from './bits';
import { PaymentRequest } from './request';
import { ShareReceipt } from './share';
import { ViewAs } from './view-as';

const SLOW_MS = 150_000;

function Block({ title, at, start, absolute, children }: { title: string; at?: number | null; start?: number | null; absolute?: boolean; children?: ReactNode }) {
  const since = at != null && start != null ? `+${Math.round((at - start) / 1000)} s` : null;
  return (
    <li className="block" data-block={title} id={`slip-${title.toLowerCase().replaceAll(' ', '-')}`}>
      <div className="block-head">
        <h3>{title}</h3>
        {at != null && since ? (
          <time dateTime={new Date(at).toISOString()}>
            {absolute ? <span>{clock(at, true)} UTC </span> : null}
            {since}
          </time>
        ) : null}
      </div>
      {children}
    </li>
  );
}

export function Stranger({ handle, open, contract = DESK, label = 'Try to read it as a stranger' }: { handle: Hex | null; open: OpenReader; contract?: Address; label?: string }) {
  const [r, set] = useState<StrangerResult | 'asking' | null>(null);
  if (!handle || handle === ZERO_HANDLE) return null;
  const ask = async () => {
    set('asking');
    set(await askAsStranger(open, handle, contract));
  };
  return (
    <div className="stranger">
      <button type="button" className="btn-line" disabled={r === 'asking'} onClick={() => void ask()}>
        {label}
      </button>
      <p role="status">
        {r === 'asking' ? 'A key made just now asks for the value…' : null}
        {r && r !== 'asking' && r.kind === 'refused' ? <><b>Refused</b> after {(r.ms / 1000).toFixed(1)} s. The key made just now is not on the access list of this value on BNB Chain, so the request ended before Zama’s network was asked.</> : null}
        {r && r !== 'asking' && r.kind === 'read' ? 'The value was readable. It should not have been.' : null}
        {r && r !== 'asking' && r.kind === 'unavailable' ? 'No answer from a public server. That is not a refusal; try again.' : null}
      </p>
    </div>
  );
}

const Bars = ({ label, width }: { label: string; width: number }) => (
  <div>
    <dt>{label}</dt>
    <dd>
      <span className="bar" style={{ width: `${width}ch` }} aria-hidden>{'█'.repeat(width)}</span>
      <span className="sr">not visible</span>
    </dd>
  </div>
);

const STEPS = ['Quote', 'Lock', 'Payment', 'Confirmations', 'Release', 'Arrival'] as const;
/** On a phone the slip is several screens long: where the run is, and the way to its result and to the limits. */
function StepLine({ model: m, notice }: { model: SlipModel; notice?: Notice | null }) {
  const n = m.arrival ? 6 : m.release ? 5 : m.tape ? 4 : m.pay || m.request ? 3 : m.lock ? 2 : 1;
  const count = n === 4 && m.tape ? ` ${m.tape.confirmations} of ${m.tape.need}` : '';
  const done = m.over && !notice?.end;
  return (
    <nav className="step-line" aria-label="This run">
      <span>{m.queue ? 'In the queue' : done ? `Done${m.seconds !== null ? ` in ${m.seconds} s` : ''}` : `${notice?.end ? 'Stopped, step' : 'Step'} ${n} of 6`}{done || m.queue ? '' : <b> {STEPS[n - 1]}{count}</b>}</span>
      {notice ? <a href="#slip-notice">What now</a> : m.arrival ? <a href="#slip-arrival">Result</a> : null}
      <a href="#trust">Limits</a>
    </nav>
  );
}

export interface SlipProps {
  model: SlipModel;
  notice?: Notice | null;
  /** The desk's clock, in milliseconds. */
  now: () => number;
  openReader: OpenReader;
  mock?: boolean;
  head?: ReactNode;
  /** `link`: makes the private receipt link of this order. */
  receipt?: { onDownload: (() => void) | null; verify: string; link?: (() => string | null) | null };
  onAction?: (a: NonNullable<Notice['action']>) => void;
  onLeaveQueue?: () => void;
  onSendOnward?: () => void;
  /** Keep the newest block in sight while the slip grows. */
  follow?: boolean;
}

export function Slip({ model: m, notice, now, openReader, mock = false, head, receipt, onAction, onLeaveQueue, onSendOnward, follow = false }: SlipProps) {
  const [chosen, setViewer] = useState<Viewer>('you');
  const viewer: Viewer = m.kind === 'watched' ? 'public' : chosen;
  const rec = m.kind === 'recorded';
  const own = m.kind === 'own';
  const self = m.visitorPays;
  const t = useNow(now, !m.over && !rec && !notice?.end);
  const end = useRef<HTMLElement | null>(null);

  const t0 = m.startedAt;
  const waited = (from: number | null | undefined) => (from != null && !rec && !notice?.end ? <span className="secs" aria-hidden>{Math.max(0, Math.round((t - from) / 1000))} s</span> : null);
  const b = (title: string, at: number | null | undefined, body: ReactNode) => (
    <Block key={title} title={title} at={at} start={t0} absolute={rec}>{body}</Block>
  );

  const { quote: q, lock, pay, tape, release, arrival } = m;
  const blocks: ReactNode[] = [];
  const addr = m.recipient ? <Copy value={m.recipient} what="address" /> : null;

  if (addr) {
    blocks.push(b('Address', rec ? null : t0, (
      <p>
        {self ? <>This order pays {addr}{own ? ', the address you entered. Its key is never asked for' : ''}.</> : own ? <>Made in this tab: address {addr}. Its key never leaves your browser.</> : rec ? <>A new wallet, {addr}, made for this run.</> : <>This run pays address {addr}.</>}
      </p>
    )));
  }
  if (m.queue) {
    blocks.push(b('Queue', null, (
      <>
        <p>Your place in the queue: <b className="num">{m.queue.position}</b>. Your run starts in about <b className="num">{about(m.queue.etaSeconds)}</b>.</p>
        <p>Keep this page open: a place is given up after 30 seconds without a sign of life.</p>
        {onLeaveQueue ? <button type="button" className="btn-line" onClick={onLeaveQueue}>Leave the queue</button> : null}
      </>
    )));
  }
  if (m.waitingForQuote && !q && !notice?.end && m.kind !== 'watched') blocks.push(b('Quote', null, <p>Waiting for the desk’s signed price… {waited(t0)}</p>));
  if (q) {
    blocks.push(b('Quote', q.at, (
      <>
        <p className="deal">
          <Secret fact="zec" viewer={viewer} value={zec(q.zatoshi)} unit="test ZEC" /> <span aria-label="becomes">→</span>{' '}
          <Secret fact="dollars" viewer={viewer} value={usd(q.payout)} unit="cUSDCMock" />
        </p>
        <p>to {addr}{q.drip > 0n ? ', plus gas' : ''}. Signed by the desk.</p>
      </>
    )));
  }
  if (lock) {
    const h = lock.handle;
    blocks.push(b('Lock', lock.at, (
      <>
        {lock.finalAt === null ? (
          <p>
            Locking {own ? 'your' : 'the'} dollars <strong>before</strong> anyone pays… {waited(lock.at)}{' '}
            {lock.tx ? <Out className="tx" href={bscTx(lock.tx)}>{short(lock.tx)} ↗</Out> : null}
          </p>
        ) : (
          <>
            <Stamp text="LOCKED" href={lock.tx ? bscTx(lock.tx) : undefined} where="BscScan" tilt={-4} said={!lock.checked} />
            {lock.read === 'ok' && lock.value !== null && h ? (
              <>
                <p>
                  {rec ? 'The checker key' : 'Your browser'} asked Zama’s network to decrypt the lock: <Secret fact="dollars" viewer={viewer} value={usd(lock.value)} mark={viewer === 'you'} />.
                  {' '}{rec ? 'On BNB Chain it is' : 'Everyone but you and the desk sees'} <Copy value={h} what="ciphertext handle" />.
                </p>
                {rec ? <p className="fine">Decrypted when recorded. Your browser can do it again below: this order’s checker key is public on purpose.</p> : null}
              </>
            ) : lock.read === 'checking' && m.kind !== 'watched' && !notice?.end ? (
              <p>{rec ? 'The checker key' : 'Your browser'} asks Zama’s network to decrypt the lock… {waited(lock.finalAt)}</p>
            ) : m.kind === 'watched' ? (
              <p>The amount is locked for this address as a ciphertext: <Secret fact="dollars" viewer="public" value={null} />.</p>
            ) : h ? (
              <p>The lock on BNB Chain is <Copy value={h} what="ciphertext handle" />.</p>
            ) : null}
            {lock.expiry ? <p className="fine">Cannot be taken back before {clock(lock.expiry * 1000)} UTC.</p> : null}
            {lock.read === 'ok' ? <Stranger handle={h} open={openReader} /> : null}
          </>
        )}
      </>
    )));
  }
  if (m.request) {
    blocks.push(b('Your payment', null, viewer === 'public'
      ? <p>The payment request holds the amount and the memo. Only you and the desk have it.</p>
      : <PaymentRequest request={m.request} until={lock?.expiry ?? null} />));
  }
  if (m.received) {
    blocks.push(b('What the desk received', null, viewer === 'public'
      ? <p>Only you and the desk know what arrived.</p>
      : (
        <>
          <dl className="rows">
            {m.received.map((r) => (
              <div key={r.txid}>
                <dt>{r.code === 'payment_short' ? 'Too little' : 'Too late'}</dt>
                <dd><b className="num">{zec(r.zatoshi)}</b> test ZEC, <Out className="tx" href={zcashTx(r.txid)}>{short(r.txid)} ↗</Out></dd>
              </div>
            ))}
          </dl>
          <p>{m.received.length === 1 ? 'This payment' : 'None of these payments'} {m.received.length === 1 ? 'cannot' : 'can'} release the order, and nothing is refunded automatically.</p>
        </>
      )));
  }
  if (pay) {
    blocks.push(b('Payment', pay.at, (
      <>
        {pay.mined && pay.txid ? <Stamp text="PAID" href={zcashTx(pay.txid)} where="Zcash explorer" tilt={3} said={!pay.checked} /> : null}
        {self ? (
          // The desk does not say how much came, and it may have been more or less than asked.
          <p>
            The desk saw a shielded payment with {own ? 'your' : 'the'} order number in its encrypted memo. The quote asks for{' '}
            <Secret fact="zec" viewer={viewer} value={pay.zatoshi === null ? null : zec(pay.zatoshi)} unit="test ZEC" />.
          </p>
        ) : (
          <p>
            Paying <Secret fact="zec" viewer={viewer} value={pay.zatoshi === null ? null : zec(pay.zatoshi)} unit="test ZEC" /> from our test wallet, shielded, with {own ? 'your' : 'the'} order
            number in the encrypted memo. {pay.txid ? null : waited(pay.at)}
          </p>
        )}
        <dl className="rows">
          <div><dt>To</dt><dd><Secret fact="receiver" viewer={viewer} value={pay.payTo && short(pay.payTo, 10, 6)} /></dd></div>
          <div><dt>Memo</dt><dd><Secret fact="memo" viewer={viewer} value={pay.memo && short(pay.memo, 10, 6)} /></dd></div>
          {pay.txid ? <div><dt>Transaction</dt><dd><Out className="tx" href={zcashTx(pay.txid)}>{short(pay.txid)} ↗</Out></dd></div> : null}
        </dl>
      </>
    )));
  }
  if (tape) {
    const slow = !rec && !tape.doneAt && tape.broadcastAt !== null && t - tape.broadcastAt > SLOW_MS;
    const next = Math.max(0, ...tape.lines.map((l) => l.height)) + 1;
    blocks.push(b('Three confirmations', tape.doneAt, (
      <>
        {tape.doneAt && pay?.txid ? <Stamp text={`${tape.need} OF ${tape.need}`} href={zcashTx(pay.txid)} where="Zcash explorer" tilt={-3} said={!tape.checked} /> : null}
        <p>Zcash testnet aims at a block every 25 seconds; in our measured runs three confirmations took 90 to 182 seconds. The desk waits for {tape.need} because a fresh block can still be replaced.</p>
        {tape.lines.length || !notice?.end ? (
        <ol className="tape" aria-label="Zcash blocks">
          {tape.lines.map((l) => (
            <li key={`${l.height}/${l.at}`} className={l.n !== null && l.n > 1 ? 'plain' : undefined}>
              <span className="num">{group(l.height)}</span>
              <span>{l.n === null ? <s>{own ? 'your' : 'the'} payment was in this block</s> : l.n === 1 ? `${own ? 'your' : 'the'} payment is in this block` : '·'}</span>
              <span className="num">{l.n === null ? 'replaced' : `${l.n} of ${tape.need}${l.n >= tape.need ? ' → releasing' : ''}`}</span>
            </li>
          ))}
          {!tape.doneAt && !notice?.end ? (
            <li className="next"><span className="num">{tape.lines.length ? 'next' : 'waiting'}</span><span>for a Zcash block</span>{waited(tape.lines.at(-1)?.at ?? tape.broadcastAt)}</li>
          ) : null}
        </ol>
        ) : null}
        {tape.lines.some((l) => l.n === null) ? <p>That block was replaced. Counting again from the new one.</p> : null}
        {slow ? (
          <p>
            Still waiting for block {tape.lines.length ? group(next) : 'after block'}. Slow blocks are normal on this testnet.
            {lock?.expiry && own ? <> Your dollars stay locked for you until {clock(lock.expiry * 1000)} UTC and the desk will release after that time too.</> : null}
          </p>
        ) : null}
      </>
    )));
    if (pay?.seenAt != null && pay.txid) {
      blocks.push(b('What Zcash shows the world', null, (
        <>
          <dl className="rows">
            <div><dt>Transaction</dt><dd><Out className="tx" href={zcashTx(pay.txid)}>{short(pay.txid)} ↗</Out></dd></div>
            <div><dt>Kind</dt><dd>shielded</dd></div>
            <Bars label="Amount" width={8} />
            <Bars label="Sender" width={14} />
            <Bars label="Receiver" width={14} />
            <Bars label="Memo" width={18} />
          </dl>
          {rec ? null : pay.block !== null
            ? <p>Your browser found this transaction in block <span className="num">{group(pay.block)}</span>, through a public Zcash server.{pay.checked ? '' : ' Which order it pays for is the desk’s word, until this browser has checked the release.'}</p>
            : <p>So says the desk. {pay.refused ? 'Your browser does not confirm it.' : pay.mined ? 'Your browser has not found the transaction itself yet.' : 'Once it is in a block, your browser looks it up itself.'}</p>}
        </>
      )));
    }
    const conf = tape.confirmations;
    if (conf >= 1 && lock?.tx) {
      blocks.push(b('What BNB Chain shows the world', null, (
        <>
          <dl className="rows">
            <div><dt>Transaction</dt><dd><Out className="tx" href={bscTx(lock.tx)}>{short(lock.tx)} ↗</Out></dd></div>
            <div><dt>Address</dt><dd>{addr}</dd></div>
            {lock.finalAt ? <div><dt>Time</dt><dd>{clock(lock.finalAt)} UTC</dd></div> : null}
            <div>
              <dt>Amount</dt>
              <dd>
                <span className="bar" style={{ width: '8ch' }} aria-hidden>████████</span><span className="sr">not visible</span>
                {lock.handle ? <span className="under">{short(lock.handle)}</span> : null}
              </dd>
            </div>
          </dl>
          <p>The public knows that this address is being funded by the desk. Not with how much.</p>
        </>
      )));
    }
    if (conf >= 2) {
      blocks.push(b('What you are trusting right now', null, (
        <p>
          Nothing on BNB Chain can see a shielded Zcash payment. The desk watches with a viewing key and releases by hand of its own software. If it did not, this one payment would be
          lost. The lock rules out the other two ways to be cheated: an empty desk and a smaller payout.
        </p>
      )));
    }
  }
  if (release) {
    blocks.push(b('Release', release.at, (
      <>
        {release.finalAt && release.tx ? <Stamp text="RELEASED" href={bscTx(release.tx)} where="BscScan" tilt={-5} said={!release.checked} /> : null}
        <p>The desk saw 3 confirmations and {release.finalAt || arrival ? 'released' : 'is releasing'} {own ? 'your' : 'the'} order. {release.finalAt || arrival ? null : waited(release.at)}</p>
        {release.named && !rec ? <p>The release names exactly the Zcash payment above: your browser computed its number from the payment and found it in the receipt on BNB Chain.</p> : null}
        {release.tx && !release.finalAt ? <p><Out className="tx" href={bscTx(release.tx)}>{short(release.tx)} ↗</Out></p> : null}
      </>
    )));
  }
  if (arrival) {
    const got = arrival.read === 'ok' && arrival.value !== null;
    blocks.push(b('Arrival', rec ? arrival.at : null, got ? (
      <>
        <p className="arrived"><Secret fact={arrival.what === 'receipt' ? 'dollars' : 'balance'} viewer={viewer} value={usd(arrival.value!)} mark={viewer === 'you'} /> <span>cUSDCMock</span></p>
        <p>
          {arrival.what === 'receipt' ? 'released to' : 'arrived at'} {own ? 'your' : 'the'} address{arrival.gas ? <>, with <b className="num">{bnb(arrival.gas)}</b> tBNB for gas</> : null}.{' '}
          {arrival.what === 'receipt' ? 'Your browser read this in the receipt on BNB Chain, with the checker key made here.' + (self ? ' The balance itself can only be read by the wallet of that address.' : '') : viewer === 'you' ? (rec ? 'Decrypted when recorded, by its key, which was thrown away. What was released to it your browser can decrypt again below.' : 'Decrypted here, by your key.') : viewer === 'desk' ? 'The desk knows what it paid in. It cannot read the balance.' : 'On BNB Chain it is a ciphertext.'}
        </p>
        {arrival.handle ? <p className="fine">{arrival.what === 'receipt' || rec ? 'Receipt' : 'Balance'} on BNB Chain: <Copy value={arrival.handle} what="ciphertext handle" /></p> : null}
      </>
    ) : arrival.read === 'checking' ? (
      <p>{own ? 'Your browser' : 'The recipient'} reads the {arrival.what} with {arrival.what === 'receipt' ? 'the checker' : own ? 'your' : 'its'} key… {waited(release?.finalAt)}</p>
    ) : (
      <p>{arrival.handle ? <>The {arrival.what} on BNB Chain is <Copy value={arrival.handle} what="ciphertext handle" />.</> : `The ${arrival.what} is not read yet.`}</p>
    )));
  }
  // Released is enough: the receipt may not be readable yet, and the dollars are there.
  if (m.visitorPays && own && arrival && (arrival.read === 'ok' || (arrival.read === 'no' && release?.checked))) {
    const link = <p><a className="tall" href="/balance">See and use this balance with your wallet</a></p>;
    blocks.push(b('Using this balance', null, arrival.read === 'ok' ? (
      <>
        <p>The dollars are at your address now{arrival.gas ? <>, with {bnb(arrival.gas)} tBNB for gas</> : null}. This page has no key for that address, so it cannot show or move them.</p>
        <p>Your wallet may not show them: an ERC-7984 balance is a ciphertext. To read or send them, an app asks your wallet to sign.</p>
        {link}
        <p>There you connect the wallet that holds the address above. To see such a payment without a wallet, use the <a href="/">one-button run</a>: its last step pays someone.</p>
      </>
    ) : (
      <>
        {link}
        <p>There you connect the wallet that holds the address above.</p>
      </>
    )));
  }
  if (m.onward && arrival?.read === 'ok') {
    const o = m.onward;
    const { text, button } = onwardWords(o);
    const link = o.tx ? <Out className="tx" href={bscTx(o.tx)}>{short(o.tx)} ↗</Out> : null;
    const by = (whose: string) => (viewer !== 'you' ? null : rec ? `Decrypted when recorded, by ${whose} key, which was thrown away.` : `Decrypted here, by ${whose} key.`);
    blocks.push(b('Pay with it', rec ? m.onwardAt : null, (
      <>
        {o.state === 'ok' ? null : (
          <p>
            {rec ? 'The new address pays' : 'Optional. Pay'} {usd(ONWARD)} cUSDCMock from {rec ? 'its balance' : 'your new address'} to a payee. One transaction, paid with the gas that just arrived.
            {rec ? null : ' The payee is a second address made in this tab, so that you can read its side too.'}
          </p>
        )}
        {button && onSendOnward ? <button type="button" className="btn-line" onClick={onSendOnward}>{button}</button> : null}
        <p role="status">{rec && o.state !== 'ok' ? null : text} {link}</p>
        {o.state === 'ok' ? (
          <>
            <h4>Who sees this payment</h4>
            <dl className="rows">
              <div>
                <dt>{rec ? 'The payer' : 'You, the payer'}</dt>
                <dd><Secret fact="spent" viewer={viewer} value={usd(ONWARD)} /> paid, <Secret fact="balance" viewer={viewer} value={usd(o.left!)} /> left. {by(rec ? 'its' : 'your')}</dd>
              </div>
              <div>
                <dt>The payee</dt>
                <dd><Secret fact="spent" viewer={viewer} value={usd(o.received!)} /> received. {by('its')} That key cannot read the payer’s balance.</dd>
              </div>
              <div><dt>The desk</dt><dd>That {rec ? 'the' : 'your'} address paid someone. The amount and the new balance are ciphertexts to it.</dd></div>
              <div><dt>Anyone</dt><dd>Payer, payee, time and gas.{o.handle ? <> On the chain the amount is <Copy value={o.handle} what="ciphertext handle" />.</> : null}</dd></div>
            </dl>
            <Stranger handle={o.handle} contract={TOKEN} label="Try to read the amount as a stranger" open={openReader} />
            <p className="fine">
              This demo always pays {usd(ONWARD)}, so here you could guess it; the chain does not show it. The payee, <Copy value={o.to!} what="address" />, is a second address made {rec ? 'for this run' : 'in this tab'}.
              {' '}<Out href="https://github.com/kiencx/stipend">Stipend</Out>, our other testnet project, takes the same token.
            </p>
          </>
        ) : null}
      </>
    )));
  }
  if (m.over) {
    const links = [
      ['Lock', lock?.tx && bscTx(lock.tx), lock?.tx], ['Payment', pay?.txid && zcashTx(pay.txid), pay?.txid], ['Release', release?.tx && bscTx(release.tx), release?.tx],
      ['Spent', m.onward?.state === 'ok' && bscTx(m.onward.tx!), m.onward?.tx], ['Address', m.recipient && bscAddress(m.recipient), m.recipient],
    ] as const;
    blocks.push(b('Receipt', null, (
      <>
        <dl className="rows">
          {m.seconds !== null ? <div><dt>Run time</dt><dd className="num">{m.seconds} s</dd></div> : null}
          {links.map(([name, href, id]) => (href && id ? <div key={name}><dt>{name}</dt><dd><Out className="tx" href={href}>{short(id)} ↗</Out></dd></div> : null))}
        </dl>
        {receipt?.onDownload ? <button type="button" className="btn-line" onClick={receipt.onDownload}>Download receipt (JSON)</button> : null}
        {receipt?.link ? <ShareReceipt link={receipt.link} /> : null}
        {receipt ? <p>Verify without us: <code>{receipt.verify}</code></p> : null}
        <p><a className="tall" href="#trust">What you still have to trust</a></p>
      </>
    )));
  }
  if (notice) {
    blocks.push(
      <li className="block notice" key="notice" data-block="Notice" id="slip-notice">
        <p>{notice.text}</p>
        {release?.tx && notice.action === 'retry-arrival' ? <p><Out className="tx" href={bscTx(release.tx)}>{short(release.tx)} ↗</Out></p> : null}
        {notice.action && onAction ? (
          <button type="button" className="btn-line" onClick={() => onAction(notice.action!)}>{notice.action === 'again' ? 'Start again' : 'Try again'}</button>
        ) : null}
      </li>,
    );
  }

  // One short sentence per step for screen readers; the seconds are never announced.
  const said = useMemo(() => {
    if (notice) return notice.text.replace(/, in \d\d:\d\d/, '');
    if (rec) return '';
    if (m.request?.state === 'height-asked') return 'Locked and checked. Looking up how much time is left to pay.';
    if (m.request?.seen) return 'A payment for this order was seen. It is in no block yet. If you have paid, do not pay again.';
    if (m.request) return m.request.state === 'open' ? 'Locked and checked. Your payment request is ready.' : 'Do not pay now.';
    if (m.over && self) return 'Done. The order was released.';
    if (m.over) return own ? `Done. The dollars arrived at your address and your browser ${m.arrival?.what === 'receipt' ? 'read the receipt' : 'decrypted the balance'}.` : 'Done. The order was released.';
    if (release) return release.finalAt ? 'Released.' : 'Three confirmations. The desk is releasing the order.';
    if (tape?.confirmations) return `The desk counts ${tape.confirmations} of ${tape.need} Zcash confirmations.`;
    if (pay) return pay.txid ? 'The payment is sent. Waiting for Zcash blocks.' : 'Paying in shielded test ZEC.';
    if (lock) return lock.finalAt ? 'Locked. Checking the lock.' : 'Locking the dollars.';
    if (q) return 'The desk signed a quote.';
    return m.queue ? 'Waiting in the queue.' : 'Started.';
  }, [notice?.text, rec, m.over, m.arrival?.what, own, m.request?.state, m.request?.seen, release?.finalAt, Boolean(release), tape?.confirmations, pay?.txid, Boolean(pay), lock?.finalAt, Boolean(lock), Boolean(q), Boolean(m.queue)]);

  const count = blocks.length;
  const before = useRef(count);
  useEffect(() => {
    if (follow && count > before.current && end.current) {
      const top = end.current.getBoundingClientRect().top;
      // Only when the reader was at the end of the slip; somebody who scrolled up is reading.
      if (top > 0 && top < window.innerHeight * 1.9) {
        const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        end.current.scrollIntoView({ block: 'end', behavior: calm ? 'auto' : 'smooth' });
      }
    }
    before.current = count;
  }, [count, follow]);

  return (
    <section className={`slip${mock ? ' slip-mock' : ''}`} aria-label={rec ? 'Recorded transfer slip' : 'Transfer slip'}>
      <div className="slip-head">
        <span>Transfer slip</span>
        <span>{t0 ? `${date(t0)} ${clock(t0)} UTC` : ''}</span>
      </div>
      {mock ? <p className="mock-mark">MOCK · invented data · not a testnet run</p> : null}
      {head}
      <StepLine model={m} notice={notice} />
      <ol className="blocks">{blocks}</ol>
      <p className="sr" aria-live="polite" role="status">{said}</p>
      {m.kind === 'watched' ? <p className="fine watched">You see the public view of this run. The amounts are only shown in the tab that made it.</p> : null}
      <span ref={end} className="slip-end" />
      {m.kind !== 'watched' && q ? <ViewAs value={chosen} onChange={setViewer} /> : null}
    </section>
  );
}
