'use client';
import { createContext, type ReactNode, useContext, useEffect, useState } from 'react';
import { api } from '../lib/api';
import { deskReader, type HolderChain, holderChain } from '../lib/chain';
import { type OpenHolder, openHolder, openReader, openSender } from '../lib/fhe';
import { type Health, realHealth } from '../lib/health';
import type { SessionDeps } from '../lib/run-session';
import { SIM } from '../lib/sim';
import { type FoundWallet, isStandIn } from '../lib/wallet';

export interface Deps extends Pick<SessionDeps, 'api' | 'chain' | 'openReader' | 'openSender' | 'speed' | 'storageKey'> {
  mock: boolean;
  health: Health;
  /** /balance. `usable`: against the mock and on the local simulation, which calls itself chain 97 too, only a stand-in is offered, so that no real wallet signs or sends anything there. */
  holding: { holder: HolderChain; open: OpenHolder; usable: (w: FoundWallet) => boolean };
}
const Mock = createContext<number | null>(null);
/** `speed` is null on the real site; a number only when the server runs the mock. */
export function MockProvider({ speed, children }: { speed: number | null; children?: ReactNode }) {
  return <Mock value={speed}>{children}</Mock>;
}
export const useIsMock = (): boolean => useContext(Mock) !== null;

/** What a run needs from outside. Null for a moment while the mock's half is loaded. */
export function useDeps(): Deps | null {
  const speed = useContext(Mock);
  const [deps, set] = useState<Deps | null>(null);
  useEffect(() => {
    if (process.env.NODE_ENV === 'development' && speed !== null) {
      void import('../mock/client').then(({ mockWorld }) =>
        set({ api, ...mockWorld(), speed, storageKey: 'cipherramp/mock/', mock: true }),
      );
    } else set({ api, chain: deskReader(), openReader, openSender, storageKey: 'cipherramp/', health: realHealth(api), holding: { holder: holderChain(), open: openHolder, usable: (w) => !SIM || isStandIn(w) }, mock: false });
  }, [speed]);
  return deps;
}
