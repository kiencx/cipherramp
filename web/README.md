# CipherRamp web

The site: one button for a live testnet run, a recorded real run, and what each side can see. Design: `../docs/DESIGN-G2.md`.

```
pnpm install --ignore-workspace   # in this folder, until web/ joins the root workspace
pnpm dev:mock                     # http://127.0.0.1:3200 with the mock API
pnpm typecheck && pnpm test       # types and unit tests
pnpm e2e                          # Playwright: the mock, then a production build (reads public servers, sends nothing)
pnpm build && node scripts/check-build.mjs
```

**The mock** (`mock/`) plays every state of the design's sections 2 and 8. It needs `CIPHERRAMP_MOCK=1` and the
development server; `next build` and `next start` stop with an error when the flag is set. Every page and slip then says
MOCK, and its hashes start with `deadbeef`. For `/balance` it is also the token and Zama (`mock/ledger.ts`), and it offers no real wallet: the tests put a
stand-in into the page (`e2e/wallet.ts`).

**The recorded run** is `public/recorded/run.json`, written by `../scripts/record-run.ts` from one run through the public site and never
edited by hand. It holds one key on purpose: the checker key of that test order, with which "Verify it yourself" decrypts the two amounts
live. `scripts/check-build.mjs` refuses every other key; the allowed one is named by its address, `PUBLISHED_CHECKER` in
`../protocol/constants.ts`, so a new recording has to be entered there and in `../README.md`. `node ../scripts/record-run.ts --check` runs the page's checks without a browser. `test/vectors.json` is made from the services' own code (`scripts/make-vectors.mjs`).

**Limits in the text** come from `LIMITS` in `lib/config.ts`. A test compares them with `../contracts/deployments/97.json`.

## Settings of a hosted site

| Variable | Value |
|---|---|
| `BACKEND_URL` | `https://host:port` of the desk's machine |
| `BACKEND_CERT_PEM` | its certificate, the only one accepted. The host in the URL must be in its `subjectAltName` |
| `BACKEND_HMAC_KEY` | 32 bytes in hex, the same as on the machine |

Without them `/api/*` answers 503 and `/api/zcash/*` still works. The forwarder (`lib/server/forwarder.ts`) reads the visitor's
address from `x-forwarded-for` only when `VERCEL=1`; another host needs its own rule there. The server code should run
near the machine; the region is set in `vercel.json` (`hkg1`) and on the project.

## The shared package

`@cipherramp/protocol` is `file:../protocol`. pnpm links the files at install time, so after a change there run the install again;
`test/protocol.test.ts` fails when the two differ. Never edit it below `node_modules`: the files are the same ones.

## Zama's SDK in a real browser

`pnpm e2e:fhe` makes a build of its own (`.next-check`) with one page more. It encrypts a transfer with Zama's relayer and lets chain
97 estimate it from the address of the recorded run. It then does what `/balance` does, with a stand-in for the wallet that signs with the published checker key:
one signature, one real amount decrypted, another address's balance refused. It sends nothing. `scripts/check-build.mjs` refuses a build with that page.

## With the real back end

`pnpm local --chain sim` in the root starts the services and this site together on 127.0.0.1 (`../docs/DESIGN-G2.md` 10.2). It makes a build of
its own, `.next-sim`, with `CIPHERRAMP_SIM=<file>`: desk and servers of a local fork, decryption without Zama's relayer, LOCAL SIMULATION on every
page. `scripts/check-build.mjs` refuses that in the site's own build. `pnpm e2e:joined` runs a browser against it (about 8 minutes).

`COPY-REVIEW.md` lists every sentence on the site that is not from the design.
