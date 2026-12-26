import { Fraunces, IBM_Plex_Mono } from 'next/font/google';
import type { Metadata, Viewport } from 'next';
import { cookies, headers } from 'next/headers';
import type { ReactNode } from 'react';
import { MockProvider } from '../components/deps';
import { Shell } from '../components/shell';
import { COOKIE, mockEnabled, type MockSettings, parseSettings } from '../mock/scenarios';
import './globals.css';

// Downloaded at build time and served by this site; the visitor's browser asks nobody else for them.
const fraunces = Fraunces({ subsets: ['latin'], variable: '--font-fraunces', axes: ['opsz'], display: 'swap' });
const mono = IBM_Plex_Mono({ subsets: ['latin'], weight: ['400', '600'], variable: '--font-mono-plex', display: 'swap' });

export function generateMetadata(): Metadata {
  const mark = process.env.NODE_ENV === 'development' && mockEnabled() ? '[MOCK] ' : process.env.CR_SIM ? '[SIMULATION] ' : '';
  const description = 'Pay shielded ZEC. Receive an encrypted dollar balance on any BNB Chain address. Gas included. Testnet.';
  return {
    metadataBase: new URL('https://cipherramp.vercel.app'),
    openGraph: { type: 'website', siteName: 'CipherRamp', title: 'Pay shielded ZEC, receive an encrypted dollar balance', description, images: [{ url: '/og.png', width: 1200, height: 630, alt: 'CipherRamp: pay shielded ZEC, receive an encrypted dollar balance on BNB Chain. Testnet.' }] },
    twitter: { card: 'summary_large_image' },
    title: { default: `${mark}CipherRamp: pay shielded ZEC, receive an encrypted dollar balance`, template: `${mark}%s · CipherRamp` },
    description,
  };
}
export const viewport: Viewport = { themeColor: '#F3EFE6', width: 'device-width', initialScale: 1 };

export default async function RootLayout({ children }: { children: ReactNode }) {
  await headers(); // renders per request, so that Next.js can put the nonce of proxy.ts on its scripts
  let mock: MockSettings | null = null;
  let ribbon: ReactNode = null;
  // NODE_ENV is a constant in a build: this whole branch, and the ribbon with it, is not in a production build.
  if (process.env.NODE_ENV === 'development' && mockEnabled()) {
    const { MockRibbon } = await import('../components/mock-ribbon');
    mock = parseSettings((await cookies()).get(COOKIE)?.value);
    ribbon = <MockRibbon {...mock} />;
  }
  return (
    <html lang="en" className={`${fraunces.variable} ${mono.variable}`}>
      <body>
        {ribbon}
        {/* The variable itself, not SIM from lib/sim.ts: only then does the site's own build drop these words. */}
        {process.env.CR_SIM ? <aside className="mock-ribbon"><strong>LOCAL SIMULATION: a fork of BNB testnet, a made-up Zcash network, no Zama relayer. Explorer links lead nowhere.</strong></aside> : null}
        <MockProvider speed={mock ? mock.speed : null}>
          <Shell>{children}</Shell>
        </MockProvider>
      </body>
    </html>
  );
}
