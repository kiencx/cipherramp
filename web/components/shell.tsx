import type { ReactNode } from 'react';

export const Shell = ({ children }: { children?: ReactNode }) => (
  <>
    <a className="skip" href="#main">Skip to content</a>
    <header className="top">
      <a href="/" className="brand">CipherRamp</a>
      <span>testnet · test ZEC, test dollars</span>
    </header>
    <main id="main">{children}</main>
    <footer className="foot">
      <p>
        Credit: <a href="https://github.com/Himess/zec-desk" target="_blank" rel="noreferrer">Himess/zec-desk</a> did shielded ZEC for confidential dollars before, on Ethereum Sepolia.
      </p>
      <nav aria-label="More of this site"><a href="/balance">Your balance</a> <a href="/status">Status</a> <a href="/recorded">Recorded run</a> <a href="/receipt">Private receipt</a> <a href="https://github.com/kiencx/cipherramp" target="_blank" rel="noreferrer">Source code</a></nav>
    </footer>
    {/* The uneven ink of the stamps. */}
    <svg className="sr" width={0} height={0} aria-hidden>
      <filter id="ink">
        <feTurbulence type="fractalNoise" baseFrequency="0.9" numOctaves="2" seed="7" result="n" />
        <feDisplacementMap in="SourceGraphic" in2="n" scale="1.6" xChannelSelector="R" yChannelSelector="G" />
      </filter>
    </svg>
  </>
);
