# ConfidentialDesk

The contract half of CipherRamp on BNB Smart Chain **testnet** (chain 97). It holds a maker's confidential dollars
(`cUSDCMock`, ERC-7984) and releases them against shielded ZEC payments that the maker's watcher observes on Zcash. The
specification is [docs/DESIGN.md](../docs/DESIGN.md), section 4. Prior art: [Himess/zec-desk](https://github.com/Himess/zec-desk).

**What the contract guarantees.** A reservation locks the whole quoted amount or an encrypted 0, and the taker can
decrypt which one before paying. Until `expiry` a lock can only go to its recipient; the owner cannot take it back. An
order settles at most once, a payment commitment is used at most once, and settlements are limited per hour.

**What it does not guarantee.** Nothing on chain can tell that ZEC arrived: `settle` trusts the settler key. The payment
commitment protects the maker's inventory from the maker's own software; it proves nothing to anyone else.

- **Stolen settler key.** Only `setRoles` stops it. Pausing stops new reservations and deposits, not settlements. Until
  the key is replaced it can release reserved orders without payment, at the rate below.
- **Amounts are hidden from the public, not from the maker.** The owner decrypts the free inventory after every
  transaction and learns each lock by subtraction.
- **The token can refuse a transfer.** Its administrator can pause it, upgrade it, or put an address on a deny list. If
  the recipient is blocked after paying, `settle` reverts, and after `expiry` the maker can take the lock back; the
  contract cannot tell that order from an unpaid one. The quote service must check the token's public view
  `isBlocked(address)` (selector `0xfbac3951`) for the recipient and the desk before quoting; a revert counts as blocked.
- **Drips are not set aside.** If the owner calls `withdrawGas`, or the float runs out, open orders still settle but the
  recipient gets no gas and the desk emits `DripFailed`.

## Demo limits

| Limit | Value |
|---|---|
| `maxOrder` | 2 cUSDCMock |
| `maxSettlesPerHour` | 20 |
| `maxOpenOrders` | 20 |
| `gasDrip` | 0.0002 tBNB |

Set on 23 Dec 2026 with `setLimits` ([deployments/97.json](deployments/97.json)). `Deploy.s.sol` still deploys with the first ones: 10 cUSDCMock, 12 an hour, 0.0005 tBNB.

The window is a clock hour, so twice the limit can settle around the turn of an hour. What a stolen settler key can
release: 20 x 2 = 40 cUSDCMock per clock hour, and at most 2 x 20 x 2 = 80 in any 60 minutes, of an inventory of about
500. `Deploy.s.sol` refuses limits whose worst hour exceeds half of it.

## Build and test

Foundry 1.10.1, solc 0.8.27, EVM `cancun`, dependencies pinned in `soldeer.lock`.

```sh
forge soldeer install
FOUNDRY_PROFILE=unit forge test                       # unit, fuzz and invariant tests; no RPC
BNB_SMART_CHAIN_TESTNET_RPC_URL=https://bsc-testnet-rpc.publicnode.com forge test    # the same plus the fork tests
```

Without the variable the fork tests fail; they are never skipped. They run the real `cUSDCMock` bytecode, but the FHEVM
library replaces Zama's host contracts with a cleartext version, so gas in those tests is not real.

The ABI other packages use is `abi/ConfidentialDesk.json`. After an interface change:

```sh
forge build && jq .abi out/ConfidentialDesk.sol/ConfidentialDesk.json > abi/ConfidentialDesk.json
```

## Gas

Measured by `script/measure-gas.mjs` on an anvil fork of chain 97 on 22 Dec 2026: deployed bytecode of Zama's contracts
and of the token, real input proofs from Zama's relayer. Prices at 0.1 gwei. The live runs used the same within 60 gas for `reserve` and `settle`: [docs/MEASUREMENTS.md](../docs/MEASUREMENTS.md).

| Step | Sender | Gas | tBNB |
|---|---|---|---|
| deploy | owner | 2,501,538 | 0.000250 |
| `USDCMock.mint` + `approve` + `cUSDCMock.wrap` + `setOperator` | owner | 525,638 | 0.000053 |
| `deposit`, first / later | owner | 688,387 / 662,986 | 0.000069 / 0.000066 |
| `withdraw` | owner | 702,269 | 0.000070 |
| `reserve`, with / without drip | reserver | 668,186 / 648,050 | 0.000067 / 0.000065 |
| `settle`, new recipient with drip / known recipient without | settler | 579,876 / 520,116 | 0.000058 / 0.000052 |
| `expire` | settler | 162,981 | 0.000016 |
| recipient's own confidential transfer, new / known receiver | recipient | 581,914 / 556,504 | 0.000058 / 0.000056 |

The drip is **0.0002 tBNB** (0.0005 until 23 Dec 2026). Two confidential transfers took 1,138,418 gas, 0.000114 tBNB. The
drip covers that at up to 0.17 gwei, or one transfer at up to 0.34 gwei.

FHE cost (HCU, from the fork tests; the limit is 20,000,000 per transaction): deposit 748,064, reserve 510,032, settle
586,064, expire 162,000, withdraw 952,064.

## Deploy

Keys live outside the repo, one file each, mode 600. The scripts read the files; no key goes on a command line, into the
environment or into a log. Do not run the forge scripts with `-vvvvv`, which would print file contents.

```sh
node script/gen-keys.mjs                    # creates what is missing in ../../cipherramp-local, prints addresses

# Rehearsal on a local fork (in another terminal: anvil --fork-url https://bsc-testnet-rpc.publicnode.com)
cast rpc anvil_setBalance <owner address> 0x16345785d8a0000
script/deploy.sh local                      # writes deployments/97.local.json
script/fund.sh local

# Public testnet, once the owner address holds tBNB
CONFIRM_LIVE=97 script/deploy.sh live       # writes deployments/97.json from the mined transaction and chain state
CONFIRM_LIVE=97 script/fund.sh live         # INVENTORY=<base units> to change the 500 cUSDCMock; 0 skips the wrap
```

If recording fails after the deployment was sent, `deploy.sh` will not deploy again. Record what was sent, or ask for
another desk explicitly:

```sh
CONFIRM_LIVE=97 script/deploy.sh live --record    # reads the transaction from the broadcast file and its receipt from the chain
CONFIRM_LIVE=97 script/deploy.sh live --new       # keeps an existing record as deployments/97.<desk>.json
```

After restarting the local fork, the next rehearsal needs `--new` as well.

`deploy.sh` refuses any chain but 97, refuses to mix up a fork and the real network, and stops if a host contract, the
token's implementation, its pause state or Zama's HCU allowlist is not as pinned in section 13. `fund.sh` mints and wraps
test dollars, makes the desk an operator for 60 days, and tops up the desk (0.01 tBNB for drips), the reserver and the
settler (0.005 each). The encrypted `deposit` comes after that and is done by the TypeScript scripts.

## Choices the specification left open

- **Constructor.** Takes roles and limits, so that the desk never exists without them. The deployer is the owner.
- **Empty input proofs are refused** (`BadParams`) in `reserve`, `deposit` and `withdraw`. `FHE.fromExternal` accepts an
  empty proof for any handle the caller may already use; the specification wants a fresh proof bound to (desk, caller).
- **Errors** the specification does not assign: `deposit` while paused and a failed `withdrawGas` give `BadParams`.
  `reserve` checks the parameters first, then the order's status, then the input handle.

## Mutation check

`node test/mutation/run.mjs` breaks the contract in one place at a time, in a temporary copy, and runs the unit suites.
Result of 22 Dec 2026: 102 mutants: 100 killed, 2 equivalent, 0 survived, 0 errors.

| Id | Mutation | Result | Tests that fail |
|---|---|---|---|
| A1 | `onlyOwner` checks nothing | killed | `test_onlyOwner` |
| A2 | `reserve` open to anyone | killed | `test_TC1_onlyReserver` |
| A3 | `settle` open to anyone | killed | `test_TC16_oldKeysStopWorking`, `test_TC13_pauseDoesNotStopTheSettler_setRolesDoes`, `test_TC5_onlySettler` |
| A4 | `expire` open to anyone | killed | `test_TC8_expire_authorization` |
| A5 | the owner may settle | killed | `test_TC5_onlySettler` |
| A6 | the owner may not expire | killed | `test_TC8_expire_returnsLock`, `test_TC8_ownerCannotExpireEarly` |
| A7 | the reserver may expire | killed | `test_TC8_expire_authorization` |
| A8a | `deposit` without `onlyOwner` | killed | `test_onlyOwner` |
| A8b | `withdraw` without `onlyOwner` | killed | `test_onlyOwner` |
| A8c | `withdrawGas` without `onlyOwner` | killed | `test_onlyOwner` |
| A8d | `setRoles` without `onlyOwner` | killed | `test_onlyOwner` |
| A8e | `setPaused` without `onlyOwner` | killed | `test_onlyOwner` |
| A8f | `setLimits` without `onlyOwner` | killed | `test_onlyOwner` |
| N1 | a used nullifier is accepted | killed | `test_TC6_nullifierOnce` |
| N2 | the nullifier is not recorded | killed | `test_TC5_settle_paysExactlyTheLock`, `test_TC6_nullifierOnce`, `test_effectsBeforeTransfer_settle` |
| N3 | a zero nullifier is accepted | killed | `test_TC5_zeroNullifier` |
| L1 | no select: the lock is the amount asked | killed | `testFuzz_TC2_lockAllOrNothing`, `test_TC2_lockAllOrNothing_boundaries`, `test_TC4_emptyProofRefused` and 4 more |
| L2 | too large an amount locks all that is free | killed | `testFuzz_TC2_lockAllOrNothing`, `test_TC2_lockAllOrNothing_boundaries`, `test_TC9_secondOrderCannotUseLockedInventory` and 2 more |
| L3 | select branches swapped | killed | `test_TC13_pause`, `test_TC16_oldKeysStopWorking`, `test_TC16_openOrderKeepsItsTerms` and 25 more |
| L4 | inventory not checked | killed | `test_TC10_zeroLockSettlesToNothing`, `testFuzz_TC2_lockAllOrNothing`, `test_TC2_lockAllOrNothing_boundaries` and 1 more |
| L5 | `maxOrder` not checked | killed | `testFuzz_TC2_lockAllOrNothing`, `test_TC2_lockAllOrNothing_boundaries` |
| L6 | `or` instead of `and` | killed | `testFuzz_TC2_lockAllOrNothing`, `test_TC2_lockAllOrNothing_boundaries`, `test_TC9_secondOrderCannotUseLockedInventory` and 1 more |
| L7 | `lt` instead of `le` for the inventory | killed | `test_TC13_pause`, `test_TC8_expire_returnsLock`, `testFuzz_TC2_lockAllOrNothing` and 2 more |
| L8 | `lt` instead of `le` for `maxOrder` | killed | `testFuzz_TC2_lockAllOrNothing`, `test_TC2_lockAllOrNothing_boundaries` |
| L9 | `withdraw` ignores what is free | killed | `test_TC9_withdrawOnlyFree` |
| L10 | `withdraw` of exactly what is free gives 0 | killed | `test_TC13_pause`, `test_TC9_withdrawOnlyFree` |
| F1 | `reserve` does not reduce `_free` | killed | `test_TC9_withdrawOnlyFree`, `test_TC11_reentry_expire`, `test_TC11_reentry_reserve` and 8 more |
| F2 | `reserve` subtracts the amount asked, not the lock | killed | `testFuzz_TC2_lockAllOrNothing`, `test_TC2_lockAllOrNothing_boundaries`, `test_TC9_secondOrderCannotUseLockedInventory` and 1 more |
| F3 | `withdraw` does not reduce `_free` | killed | `test_TC9_withdrawOnlyFree`, `test_effectsBeforeTransfer_withdraw` |
| F4 | `deposit` does not credit | killed | `test_TC13_pause`, `test_TC15_depositWhenOwnerIsShort`, `test_TC16_oldKeysStopWorking` and 27 more |
| F5 | `deposit` credits the amount asked, not the receipt | killed | `test_TC15_depositWhenOwnerIsShort`, `test_deposit_creditsWhatMoved_notWhatWasAsked` |
| F6 | `expire` does not return the lock | killed | `test_TC13_pause`, `test_TC8_expire_onlyReserved_andOnce`, `test_TC8_expire_returnsLock` and 1 more |
| F7 | `settle` also returns the lock | killed | `test_TC11_reentry_expire`, `test_TC11_reentry_reserve`, `test_TC11_reentry_settle` and 2 more |
| F8 | `deposit` uses the token's operand order | killed | `test_TC14_expireIntoEmptyInventory`, `test_TC14_firstDeposit_accessListsStayApart`, `test_TC14_handlesDistinct` |
| F9 | `expire` uses the token's operand order | equivalent | the token never holds the handle of a lock as an operand of a balance sum, so no collision can occur today; kept as defence in depth |
| G1 | the desk forgets to allow itself on `_free` | killed | `setUp`, `test_TC13_pause`, `test_TC14_expireIntoEmptyInventory` and 10 more |
| G2 | the owner cannot read `_free` | killed | `test_TC3_aclMatrix`, `test_TC9_withdrawOnlyFree`, `test_constructor` and 3 more |
| G3 | the checker cannot read the lock | killed | `test_TC3_aclMatrix`, `testFuzz_TC2_lockAllOrNothing`, `test_TC2_lockAllOrNothing_boundaries` and 2 more |
| G4 | the recipient cannot read the lock | killed | `test_TC3_aclMatrix` |
| G5 | the reserver cannot read the lock | killed | `test_TC3_aclMatrix` |
| G6 | the settler can read the lock | killed | `test_TC3_aclMatrix` |
| G7 | the checker cannot read the receipt | killed | `test_TC17_tokenMovesLess_isVisible`, `test_TC3_aclMatrix` |
| G8 | the settler cannot read the receipt | killed | `test_TC3_aclMatrix`, `test_TC17_tokenMovesLess_isVisible` |
| G9 | the desk is not allowed on the receipt | equivalent | the token already grants its `from`, the desk; the spec asks for the grant anyway |
| G10 | the token gets the lock for good | killed | `test_TC3_inputsHaveNoPersistentAccess` |
| G11 | the desk keeps the reservation input | killed | `test_TC3_inputsHaveNoPersistentAccess` |
| S1 | `settle` in any state | killed | `test_TC5_onlyReserved_andOnce`, `test_TC7_noSettleAfterExpire` |
| S2 | `expire` in any state | killed | `test_TC8_expire_onlyReserved_andOnce` |
| S3 | an order id can be used again | killed | `test_TC1_duplicateOrderId_inEveryState` |
| S4 | `expire` before expiry | killed | `test_TC8_expire_returnsLock`, `test_TC8_ownerCannotExpireEarly` |
| S5 | `expire` at the deadline itself | killed | `test_TC8_expire_returnsLock`, `test_TC8_ownerCannotExpireEarly` |
| S6 | `settle` refused after expiry | killed | `test_TC12_rateLimit`, `test_TC12_twiceTheLimitAroundTheHour`, `test_TC7_lateSettleWhileReserved` |
| S7 | input handles can repeat | killed | `test_TC4_inputHandleOnce_evenAfterZeroLock` |
| S8 | input handles are not recorded | killed | `test_TC1_reserve_storesOrderAndEmits`, `test_TC4_inputHandleOnce_evenAfterZeroLock` |
| S9 | an empty proof is accepted | killed | `test_TC4_emptyProofRefused` |
| S10 | `settle` does not close the order | killed | `test_TC1_badParams_tooManyOpenOrders`, `test_TC11_reentry_expire`, `test_TC11_reentry_reserve` and 3 more |
| S11 | `expire` does not close the order | killed | `test_TC8_expire_returnsLock`, `test_TC1_badParams_tooManyOpenOrders` |
| S12 | the open-order cap is off by one | killed | `test_TC1_badParams_tooManyOpenOrders` |
| S13 | shortest expiry off by one | killed | `test_TC1_badParams_expiryTooSoon_edge` |
| S14 | longest expiry off by one | killed | `test_TC1_expiry_lastAllowedSecond` |
| S15 | any drip accepted | killed | `test_TC1_badParams_dripNeitherZeroNorGasDrip` |
| S16 | `reserve` while paused | killed | `test_TC13_pause`, `test_TC1_badParams_paused` |
| S17 | `deposit` while paused | killed | `test_TC13_pause` |
| S18 | zero order id | killed | `test_TC1_badParams_zeroOrderId` |
| S19 | zero recipient | killed | `test_TC1_badParams_zeroRecipient` |
| S20 | zero checker | killed | `test_TC1_badParams_zeroChecker` |
| S21 | zero quote hash | killed | `test_TC1_badParams_zeroQuoteHash` |
| S22 | the desk as recipient | killed | `test_TC1_badParams_recipientIsDesk` |
| S23 | the token as recipient | killed | `test_TC1_badParams_recipientIsToken` |
| S24 | the token as checker | killed | `test_TC1_badParams_checkerIsToken` |
| S25 | the owner may expire early | killed | `test_TC8_ownerCannotExpireEarly` |
| R1 | no rate limit | killed | `test_TC12_rateLimit`, `test_TC12_twiceTheLimitAroundTheHour` |
| R2 | one settlement too many | killed | `test_TC12_rateLimit`, `test_TC12_twiceTheLimitAroundTheHour` |
| R3 | the count never resets | killed | `test_TC12_rateLimit`, `test_TC12_twiceTheLimitAroundTheHour` |
| R4 | the hour is not recorded | killed | `test_TC12_rateLimit`, `test_TC12_twiceTheLimitAroundTheHour` |
| R5 | settlements are not counted | killed | `test_TC12_rateLimit`, `test_TC12_twiceTheLimitAroundTheHour` |
| R6 | a limit of 0 is accepted | killed | `test_TC16_setters`, `test_constructor` |
| X1 | the lock checks nothing | killed | `test_TC11_reentry_expire`, `test_TC11_reentry_reserve`, `test_TC11_reentry_settle` and 4 more |
| X2 | the lock is never taken | killed | `test_TC11_reentry_expire`, `test_TC11_reentry_reserve`, `test_TC11_reentry_settle` and 4 more |
| X3 | the lock is never released | killed | `test_TC13_pause`, `test_TC14_expireIntoEmptyInventory`, `test_TC14_handlesDistinct` and 67 more |
| X4 | `settle` unlocked | killed | `test_TC11_reentry_expire`, `test_TC11_reentry_reserve`, `test_TC11_reentry_settle` and 3 more |
| X5 | `expire` unlocked | killed | `test_TC11_reentry_expire`, `test_reentry_everyFunctionIsLocked` |
| X6 | `reserve` unlocked | killed | `test_TC11_reentry_reserve`, `test_reentry_everyFunctionIsLocked` |
| X7 | `deposit` unlocked | killed | `test_reentry_duringDeposit`, `test_reentry_everyFunctionIsLocked` |
| X8 | `withdraw` unlocked | killed | `test_reentry_everyFunctionIsLocked` |
| X9 | `withdrawGas` unlocked | killed | `test_reentry_everyFunctionIsLocked`, `test_reentry_withdrawGas` |
| E1 | status set after the transfer | killed | `test_effectsBeforeTransfer_settle` |
| E2 | nullifier recorded after the transfer | killed | `test_effectsBeforeTransfer_settle` |
| E3 | open orders counted down after the transfer | killed | `test_effectsBeforeTransfer_settle` |
| E4 | `withdraw` updates `_free` after the transfer | killed | `test_effectsBeforeTransfer_withdraw` |
| P1 | tokens go to the checker | killed | `test_TC13_pause`, `test_TC16_oldKeysStopWorking`, `test_TC16_openOrderKeepsItsTerms` and 18 more |
| P2 | the receipt is not stored | killed | `test_TC3_aclMatrix`, `test_TC17_tokenMovesLess_isVisible`, `test_TC5_settle_paysExactlyTheLock` |
| P3 | `paid` records the lock, not the receipt | killed | `test_TC14_handlesDistinct`, `test_TC3_aclMatrix`, `test_TC17_tokenMovesLess_isVisible` |
| P4 | a failed drip reverts the settlement | killed | `test_TC11_drip_deskHasNotEnoughGas`, `test_TC11_drip_floatWithdrawnMeanwhile`, `test_TC11_drip_gasIsCapped` and 3 more |
| P5 | no gas cap on the drip call | killed | `test_TC11_drip_gasCapIsExactly10000`, `test_TC11_drip_gasIsCapped`, `test_TC11_drip_receiveAboveTheCapFails` |
| P5b | the drip call gets less gas | killed | `test_TC11_drip_gasCapIsExactly10000` |
| P5c | the drip call gets more gas | killed | `test_TC11_drip_gasCapIsExactly10000` |
| P6 | the drip is the current limit, not the order's | killed | `test_TC16_openOrderKeepsItsTerms` |
| P7 | drip paid although nobody asked | killed | `test_TC16_openOrderKeepsItsTerms`, `test_TC11_drip_paidOnceWhenAsked` |
| P8 | `DripFailed` missing | killed | `test_TC11_drip_deskHasNotEnoughGas`, `test_TC11_drip_floatWithdrawnMeanwhile`, `test_TC11_drip_receiveAboveTheCapFails` and 1 more |
| P9 | `withdrawGas` hides a failed transfer | killed | `test_gas_anyoneAdds_ownerTakes`, `test_withdrawGas_ownerRefuses` |
| P10 | an exact gas balance is not enough | killed | `test_TC11_drip_exactlyEnoughGas` |
