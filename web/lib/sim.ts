// Set only in the build that `pnpm local --chain sim` makes (next.config.ts, CIPHERRAMP_SIM). In the site's own build
// CR_SIM is the empty text, so SIM is null and everything that depends on it is left out. No imports: proxy.ts uses it.
export interface Sim {
  /** The local fork of chain 97. */
  rpcUrl: string;
  desk: `0x${string}`;
  /** The made-up Zcash network. */
  lightwalletd: string;
}
export const SIM: Sim | null = process.env.CR_SIM ? (JSON.parse(process.env.CR_SIM) as Sim) : null;
