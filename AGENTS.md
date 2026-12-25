# CipherRamp working agreement

Read docs/PLAN.md (internal, not in the public repository), docs/PROGRESS.md and, once it exists, docs/DESIGN.md. Reply to the owner in Vietnamese; code and repo docs for judges are in English.

## Roles
- Planning, design and independent review: Fable 5.2, high effort. Implementation: Opus 5.6, high effort.
- A reviewer is a fresh agent, read-only, never the builder. Milestones G0 to G3 each need a review; valid findings are fixed and re-reviewed before the next milestone starts.

## Limits
- Zcash testnet and BSC testnet (chain 97) only. No mainnet, no real funds.
- Allowed by the owner on 22 Dec 2026: install Rust, create new testnet wallets, claim test ZEC from the Valar faucet within its normal limits.
- Allowed by the owner on 22 Dec 2026, only after G0 passes independent review: deploy the CipherRamp contracts on BSC testnet (chain 97) and send the test transactions this needs (mint and wrap USDCMock, approve the desk, deposit test inventory, reserve, settle, expire), using new CipherRamp test wallets and test assets only.
- Needs a separate yes from the owner: hosting, publishing the repo, any post, any HackQuest action.
- Wallet seeds and keys live only in ../cipherramp-local (mode 700). Never print, log, commit or send them. Never read MetaMask, keychains, browser profiles, or the .env files of other projects.
- Do not modify ../stipend, ../stipend-*, ../veilpay*.
- Never commit or push implicitly.

## Evidence
- Record commands, tx ids, timings and failures in docs/PROGRESS.md as they happened. Separate "ran" from "docs say". Never call the idea the first of its kind: cite Himess/zec-desk.
