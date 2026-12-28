# CipherRamp: technical design for milestone G1

Written 22 Dec 2026 by the planner (Fable 5.2). Audience: the implementer and the independent reviewer of G1.
Read `AGENTS.md` and `docs/PLAN.md` (both internal, not in this repository) first. This file is self-contained for everything G1 needs.

**G1 in one sentence:** one command takes a real shielded test-ZEC payment through to a decrypted confidential
balance on BNB Smart Chain testnet (chain 97), with the rules below enforced and tested.

Labels used in this file:

- **[ran]** I executed it on 22 Dec 2026 (read-only RPC, registry read, or a local test in my scratch folder).
- **[docs]** stated by official documentation or source; not executed by me.
- **[stipend]** measured earlier in the owner's `../stipend` project (`docs/fhevm-spike.md` there); not re-run by me.
- **[assumed]** not verified; a named test in section 11 or a preflight check in section 12 must settle it.

Prior art, to be cited in every public text: [Himess/zec-desk](https://github.com/Himess/zec-desk) (MIT) swaps
shielded ZEC against confidential USDC on Ethereum Sepolia with a zero-knowledge payment proof
([Himess/seam](https://github.com/Himess/seam)). CipherRamp is not the first of its kind and does not claim to be.

---

## 1. Scope decisions this design makes (differences from `docs/PLAN.md`)

The plan stays: shielded ZEC in, confidential dollars out, fresh address, reserve before paying, viewing-key
watcher, gas drip. Five points change. Reasons are in appendix C.

1. **Recipient and checker are two addresses.** `recipient` receives the tokens and the gas. `checker` is a
   throwaway key in the payer's browser (or script) that may decrypt the reserved amount before paying. They may be
   equal (the plan's "fresh wallet" flow). Splitting them costs one field and makes "pay any BNB Chain address from
   shielded ZEC" and "fund my hardware wallet" the same flow.
2. **The on-chain payment commitment is a keyed, deterministic nullifier**, not `keccak(txid, salt)` with a free
   salt. A free salt cannot enforce "one payment releases one order": the same txid with another salt gives another
   commitment. Section 7.
3. **A signed quote, and its salted hash on chain**, so that a cheated taker holds evidence. Section 6.
4. **Four BSC keys with separate powers** (owner, reserver, settler, quote signer) and an on-chain settlement rate
   limit, so that "what if the hot key leaks" has a bounded answer. Sections 2 and 4.
5. **The token is Zama's registered `cUSDCMock`**, not a token of our own. It is the confidential token listed in
   Zama's documentation for chain 97 and it is already proven with this toolchain.

Out of scope for G1: web UI, hosted demo payer, Noir adapter, ZIP-321 QR, refunds, more than one maker, any
on-chain proof of the Zcash payment, mainnet.

---

## 2. Actors, keys, assets

| Actor | Key | Lives where | Can do | Cannot do |
|---|---|---|---|---|
| Maker, cold | BSC `owner` | owner's machine, not on any server | deploy; deposit and withdraw **unreserved** inventory; set roles and limits; pause new reservations | take reserved inventory; change an order |
| Quote service | BSC `reserver` | quote process | create reservations (lock inventory for a recipient) | release tokens; withdraw |
| Quote service | `quoteSigner` (EIP-712) | quote process | sign quotes | anything on chain |
| Watcher | BSC `settler` | watcher process | settle a reserved order; expire one after its expiry | create orders; choose the recipient or the amount; withdraw |
| Watcher | Zcash unified full viewing key (UFVK) of the desk's receiving account | watcher process, watch-only wallet | see every payment to the desk: amount, memo, height | spend ZEC |
| Watcher | `K_desk`, 32 random bytes | watcher process | derive payment keys (section 7) | – |
| Maker, cold | Zcash spending key of the receiving account | `../cipherramp-local` only, never in the watcher's wallet directory | spend received ZEC | – |
| Demo payer (stands in for a customer) | Zcash seed of a separate wallet with a small float | payer process, its own wallet directory | send test ZEC | anything on the desk |
| Taker | `checker` key, `recipient` key | taker's device (in G1: generated in the script, memory only) | decrypt its own reservation and receipt; spend what it received | – |

Rules for G1, enforced by the script's preflight (section 12):

- The four BSC addresses and the recipient are pairwise different.
- The watcher's wallet reports `has_spend_key: false`; the watcher refuses to start otherwise.
- The payer and the watcher are separate OS processes with separate wallet directories.
- No key, seed, UFVK or `K_desk` is printed, logged or written under the repo. They are read from
  `../cipherramp-local` (which this design does not specify further; the implementer owns that layout).

Assets:

- Payout token: `cUSDCMock` `0xbD875FBC6048461f703691793049Da082CeF9e78` (6 decimals, ERC-7984, wraps `USDCMock`
  `0xF468c93b4F9c5Fc72698d0674B7C5c61ceD124DC`, which has an open `mint` **[stipend]**). **[ran]** name, symbol,
  decimals, underlying, rate 1, `paused() == false`; **[docs]** listed under "BSC Testnet, Confidential tokens".
- Gas: tBNB held by the desk contract for drips.
- ZEC: Zcash testnet (TAZ), shielded only.

---

## 3. Sequence (what the G1 script does)

```
taker (script)            quote + reserver            desk contract (97)          watcher + settler        Zcash testnet
     |  request(zatoshi, recipient, checker)  |                |                          |                     |
     |--------------------------------------->|                |                          |                     |
     |        signed quote Q, signature       |                |                          |                     |
     |<---------------------------------------|                |                          |                     |
     |                                        | reserve(orderId, ..., quoteHash, enc(payout))                   |
     |                                        |--------------->| locked = payout or 0     |                     |
     |  read order, check quoteHash, DECRYPT locked == Q.payout (section 5)               |                     |
     |<--------------------------------------------------------|                          |                     |
     |  pay Q.zatoshi to Q.payTo with memo Q.memo (shielded)                               |                     |
     |---------------------------------------------------------------------------------------------------------->|
     |                                        |                |        note seen, matched, minConf reached      |
     |                                        |                |<-------------------------|<--------------------|
     |                                        |                | settle(orderId, nullifier)                      |
     |                                        |                | token.confidentialTransfer(recipient, locked)  |
     |                                        |                | + gas drip               |                     |
     |  decrypt balance == Q.payout; spend a little with the dripped gas                  |                     |
```

No party decrypts anything on chain. There is no public decryption and no oracle callback anywhere in the design.

---

## 4. Contract `ConfidentialDesk`

One contract, not upgradeable, no proxy, no delegatecall. Solidity `^0.8.27`, compiled with 0.8.27, EVM `cancun`.
Inherits `ZamaBscConfig` from `@fhevm/solidity/config/ZamaConfig.sol` (**do not** use `ZamaEthereumConfig`: its
constructor reverts on chain 97 **[stipend]**).

A scratch implementation of exactly this section compiles and passes 9 unit tests (64 fuzz runs) on the in-memory
stack and 1 fork test against the real `cUSDCMock` bytecode on chain 97 **[ran]**. It lives in the planner's
scratch folder, is not part of the repo and is not the implementation: the implementer writes the contract from
this section and may not copy the scratch file without re-deriving every line against it.

### 4.1 Token interface

Use a minimal local interface, not OpenZeppelin's current `IERC7984`: the deployed token is a port of OpenZeppelin
Confidential Contracts 0.5.3 with the older operator model, and its selectors differ from OpenZeppelin `master`
**[stipend]**. Selectors present in the deployed implementation `0xc2200ccdb8900a7678f0223528536332c2496795`
**[ran]**:

| Function | Selector |
|---|---|
| `confidentialTransfer(address to, euint64 amount) returns (euint64 transferred)` | `0x5bebed7e` |
| `confidentialTransferFrom(address from, address to, euint64 amount) returns (euint64 transferred)` | `0xeb3155b5` |
| `setOperator(address operator, uint48 until)` | `0xd4febb96` |
| `confidentialBalanceOf(address) returns (euint64)` | `0x344ff101` |
| `wrap(address to, uint256 amount)` | `0xbf376c7a` |

Token behaviour the desk relies on (**[stipend]** for `confidentialTransferFrom`, **[ran]** on a fork for
`confidentialTransfer` from the desk):

- The caller must be allowed on `amount` (`ERC7984UnauthorizedUseOfEncryptedAmount` otherwise), and the token itself
  must be allowed on `amount`: call `FHE.allowTransient(amount, address(token))` first, or the token's own FHE
  operations revert with `ACLNotAllowed`.
- A transfer moves **all or nothing**: if the sender's balance is smaller than `amount`, it moves 0 and does not
  revert. The returned `transferred` handle is what actually moved.
- The token grants `transferred` persistently to `from`, `to` and itself, and transiently to `msg.sender`.

### 4.2 Storage

```solidity
enum Status { None, Reserved, Settled, Expired }

struct Order {
    Status  status;
    address recipient;   // receives tokens and gas
    address checker;     // may decrypt `locked` and `paid`; may equal recipient
    uint48  expiry;      // BSC unix time after which the maker may reclaim the lock
    uint96  drip;        // 0 or the desk's gasDrip at reservation time
    bytes32 quoteHash;   // EIP-712 digest of the signed quote (section 6); salted, so not guessable
    euint64 locked;      // what was reserved: the full quoted payout, or 0
    euint64 paid;        // the token's receipt at settlement (zero handle before)
}

IERC7984Legacy public immutable token;
address public immutable owner;
address public reserver;
address public settler;
address public quoteSigner;        // not used by contract logic; published so quotes verify against chain state
uint64  public maxOrder;           // public cap per order, token base units
uint32  public maxOpenOrders;
uint32  public openOrders;
uint96  public gasDrip;            // wei per order that asks for gas
uint32  public maxSettlesPerHour;  // >= 1
uint32  private _settleHour;       // block.timestamp / 3600 of the current window
uint32  private _settlesThisHour;
bool    public paused;             // blocks reserve and deposit only
bytes32 public immutable DOMAIN_SEPARATOR;

euint64 private _free;                               // unreserved inventory, as accounted by the desk
mapping(bytes32 orderId   => Order) private _orders;
mapping(bytes32 nullifier => bool)  public  paymentUsed;
mapping(bytes32 handle    => bool)  public  inputUsed;  // every reserve input handle, accepted once
```

Views: `free() returns (euint64)`, `getOrder(bytes32) returns (Order memory)`.

`_free` is initialised in the constructor to `FHE.asEuint64(0)` with `allowThis` and `allow(owner)`.

### 4.3 External functions

```solidity
// owner
function deposit(externalEuint64 amount, bytes calldata inputProof) external;
function withdraw(externalEuint64 amount, bytes calldata inputProof) external;
function withdrawGas(uint256 weiAmount) external;
function setRoles(address reserver_, address settler_, address quoteSigner_) external;
function setLimits(uint64 maxOrder_, uint32 maxOpenOrders_, uint96 gasDrip_, uint32 maxSettlesPerHour_) external;
function setPaused(bool paused_) external;
receive() external payable;                      // anyone may add gas for drips

// reserver
function reserve(bytes32 orderId, address recipient, address checker, uint48 expiry, uint96 drip,
                 bytes32 quoteHash, externalEuint64 amount, bytes calldata inputProof) external;

// settler
function settle(bytes32 orderId, bytes32 nullifier) external;

// settler or owner
function expire(bytes32 orderId) external;
```

All state-changing functions are `nonReentrant` (one storage lock is enough).

Events (none carries an amount or a Zcash identifier):

```solidity
event Reserved(bytes32 indexed orderId, address indexed recipient, address indexed checker,
               uint48 expiry, uint96 drip, bytes32 quoteHash);
event Settled(bytes32 indexed orderId, bytes32 nullifier);
event Expired(bytes32 indexed orderId);
event DripFailed(bytes32 indexed orderId);
event Deposited();
event Withdrawn();
event RolesSet(address reserver, address settler, address quoteSigner);
event LimitsSet(uint64 maxOrder, uint32 maxOpenOrders, uint96 gasDrip, uint32 maxSettlesPerHour);
event PausedSet(bool paused);
```

Errors: `NotAuthorized()`, `BadStatus()`, `BadParams()`, `PaymentAlreadyUsed()`, `InputAlreadyUsed()`,
`NotExpired()`, `RateLimited()`, `Reentrancy()`.

### 4.4 State machine

```
            reserve (reserver)                 settle (settler, any time while Reserved)
  None ------------------------> Reserved -------------------------------------------> Settled
                                    |
                                    |  expire (settler or owner, only if block.timestamp > expiry)
                                    +-----------------------------------------------> Expired
```

- `Settled` and `Expired` are final. An `orderId` is never reused.
- `settle` has **no** time check: an honest but late operator can still pay while the order is `Reserved`.
- `expire` is never automatic and never permissionless. Only the maker has a stake in it, and a permissionless
  expiry would let a stranger cancel an order at the deadline while its payment is confirming.
- There is no cancel before `expiry`. Between `reserve` and `expiry` the locked amount can leave the desk only to
  `recipient`. This is the property the taker's check in section 5 rests on (invariant I2).

### 4.5 Function rules

**`deposit`** (owner; not when paused). The owner must first call `token.setOperator(desk, until)`.

```
amt   = FHE.fromExternal(amount, inputProof)            // proof bound to (desk, owner)
FHE.allowTransient(amt, token)
moved = token.confidentialTransferFrom(owner, desk, amt) // what really moved; 0 if the owner is short
_free = FHE.add(moved, _free)                            // receipt FIRST, see the note on handle collisions
FHE.allowThis(_free); FHE.allow(_free, owner)
```

**`withdraw`** (owner). Takes from unreserved inventory only.

```
amt   = FHE.fromExternal(amount, inputProof)
w     = FHE.select(FHE.le(amt, _free), amt, FHE.asEuint64(0))
_free = FHE.sub(_free, w)
FHE.allowThis(_free); FHE.allow(_free, owner)
FHE.allowTransient(w, token)
token.confidentialTransfer(owner, w)
```

**`reserve`** (reserver). Reverts with `BadParams` unless all hold: not paused; `orderId != 0`; `recipient != 0`;
`checker != 0`; `recipient` is neither the desk nor the token (tokens settled there would be lost); `checker` is not
the token (it, and whoever it lets decrypt, would get lasting access to `locked`); `quoteHash != 0`;
`block.timestamp + 10 minutes < expiry <= block.timestamp + 2 hours`;
`drip == 0 || drip == gasDrip`; `openOrders < maxOpenOrders`. Reverts with `BadStatus` if the order exists, with
`InputAlreadyUsed` if this input handle was accepted before.

```
inputUsed[handle] = true
amt    = FHE.fromExternal(amount, inputProof)            // proof bound to (desk, reserver)
ok     = FHE.and(FHE.le(amt, _free), FHE.le(amt, maxOrder))
locked = FHE.select(ok, amt, FHE.asEuint64(0))           // all or nothing
_free  = FHE.sub(_free, locked)
FHE.allowThis(_free);  FHE.allow(_free, owner)
FHE.allowThis(locked); FHE.allow(locked, checker); FHE.allow(locked, recipient); FHE.allow(locked, msg.sender)
store the order (status Reserved); openOrders++; emit Reserved
```

**`settle`** (settler). `BadStatus` unless `Reserved`; `BadParams` if `nullifier == 0`; `PaymentAlreadyUsed` if
seen; `RateLimited` if this hour's count is at `maxSettlesPerHour`. Effects before interactions:

```
paymentUsed[nullifier] = true; status = Settled; openOrders--; count the settlement
FHE.allowTransient(locked, token)
paid = token.confidentialTransfer(recipient, locked)
order.paid = paid
FHE.allowThis(paid); FHE.allow(paid, checker); FHE.allow(paid, msg.sender)
emit Settled(orderId, nullifier)
if (drip != 0):
    sent = address(this).balance >= drip && recipient.call{value: drip, gas: 10_000}("") succeeds
    if (!sent) emit DripFailed(orderId)                  // never reverts the settlement
```

**`expire`** (settler or owner). `BadStatus` unless `Reserved`; `NotExpired` unless `block.timestamp > expiry`.

```
status = Expired; openOrders--
_free  = FHE.add(locked, _free)
FHE.allowThis(_free); FHE.allow(_free, owner)
emit Expired(orderId)
```

**`setRoles`, `setLimits`, `setPaused`, `withdrawGas`**: owner only; `maxSettlesPerHour_ >= 1`; no effect on
existing orders (an order keeps the `drip` stored at reservation). `setPaused` does not stop `settle` or `expire`.
Drips are not set aside: `withdrawGas`, or a float that ran out, leaves open orders to settle with `DripFailed`.

Note on handle collisions **[stipend]**: a result handle is a function of the operation and its operand handles,
not of the contract that computes it. If the desk computed `add(_free, moved)` while the token computes
`add(balance, moved)` from equal operands, both would get the same handle and share its access list. Always put
the token's receipt first (`FHE.add(moved, _free)`, `FHE.add(locked, _free)`) and keep test T-C14. This separates
access lists, not knowledge: see the owner's note in 4.6.

### 4.6 Access-control grants per step

"Token grants" are made by `cUSDCMock`, not by the desk.

| Step | Handle | Persistent access | Transient access (this transaction only) |
|---|---|---|---|
| constructor | `_free` (zero) | desk, owner | – |
| deposit | input `amt` | none | desk (from `fromExternal`), token (desk grants) |
| deposit | `moved` | token grants: owner (`from`), desk (`to`), token | desk as caller (token grants) |
| deposit | new `_free` | desk, owner | – |
| reserve | input `amt` | **none, ever** | desk |
| reserve | `locked` | desk, checker, recipient, reserver | – |
| reserve | new `_free` | desk, owner | – |
| settle | `locked` | unchanged | token (desk grants) |
| settle | `paid` | token grants: desk (`from`), recipient (`to`), token. Desk adds: checker, settler | – |
| settle | recipient's balance | token grants: recipient, token | – |
| expire | new `_free` | desk, owner | – |
| withdraw | `w` | none | token (desk grants) |
| withdraw | token's receipt | token grants: desk, owner, token | – |

Who has access to which handle, as a consequence:

| Value | Recipient / checker | Reserver | Settler | Owner | Anyone else |
|---|---|---|---|---|---|
| `locked` of an order | yes | yes | no | no | no |
| `paid` of an order | yes | no | yes | no | no |
| recipient's token balance | recipient only | no | no | no | no |
| `_free` | no | no | no | yes | no |
| desk's token balance | no | no | no | no | no (desk and token only) |

**The owner knows the amounts anyway.** The table is about handles. The owner decrypts `_free` after every
transaction, so the difference between two values is the lock of the order in between (and `paid` equals `locked`).
The owner also knows what it deposited, and can recompute the handle of the desk's first token balance, which is
0 + the first deposit's receipt, a handle the token lets the owner use. The owner is the maker, whose orders these
are: amounts are hidden from the public, not from the maker (section 10, point 2).

Other limits of this table: Zama's key management network can decrypt anything by threshold. The token's owner
(`BNB_TESTNET_DAO`, `0xE3c1b892FfC56d7653c7F9c76Bc2D91AEe768d17` **[ran]** `owner()`, **[docs]** name) can add
"observers" with decryption rights over handles the token can access (balances and `paid`, not `locked` or `_free`),
and can pause or upgrade the token **[stipend]**.

### 4.7 When encrypted inventory is too small

A confidential transfer cannot revert on "insufficient balance" without revealing the balance, so it moves 0. The
design makes that outcome visible **before** the taker pays and impossible **after**:

1. **At `reserve`** the lock is all-or-nothing under FHE: `locked = payout` if `payout <= _free` and
   `payout <= maxOrder`, else `locked = 0`. The transaction succeeds either way and looks the same on chain.
2. **Before paying** the taker decrypts `locked` with the checker key (section 5). `0` means "the desk cannot fill
   this order": the client stops and tells the user not to pay. The reserver decrypts `locked` too and marks the
   order `NO_INVENTORY`; such an order is left to expire and is never settled.
3. **At `settle`** the token again moves all or nothing, but by invariant I1 the desk's token balance is at least
   the sum of all open locks, so a non-zero lock always moves in full.
4. **After `settle`** the watcher decrypts `paid` and compares it with the quoted payout. A mismatch is an alarm
   (it means I1 was broken or the token misbehaved); the order is recorded as `UNDERPAID` for manual repair by the
   owner. The taker sees the same value.

A `settle` on a zero lock moves nothing and does not revert **[ran]**. The contract cannot know the lock is zero,
so this is a watcher rule (R-W9), not a contract rule.

### 4.8 Invariants

- **I1 (solvency).** `balance(desk) >= _free + Σ locked(o) for o in Reserved`, with equality unless tokens were sent
  to the desk outside `deposit`. Tokens sent that way are not counted and cannot be withdrawn in G1 (documented).
- **I2 (lock is binding).** While an order is `Reserved`, no call sequence by any role, the owner included, moves
  its `locked` amount anywhere except to its `recipient` (`settle`) or, after `expiry`, back to `_free` (`expire`).
- **I3 (once).** An order settles at most once; a nullifier is consumed at most once; an input handle is accepted
  at most once.
- **I4 (exact).** For every `Settled` order with the supported token, `paid == locked`.
- **I5 (no plaintext).** No event, return value or revert reason depends on an encrypted value.

Measured on the fork of chain 97 with the real token bytecode and the cleartext FHE hosts of `@fhevm/forge`
**[ran]**: `deposit` 748,064 HCU; `reserve` 510,032 HCU (deepest chain 391,000); `settle` 586,064 HCU (deepest
369,000). Limits on chain 97: 20,000,000 per transaction **[ran]**, 5,000,000 depth **[stipend]**. Real gas is not
known from this route; G1 records it.

---

## 5. How the taker checks the reservation before paying

All steps are read-only and need no gas. The checker key signs one EIP-712 decryption permit.

1. Wait until the `reserve` transaction is final: the RPC's `finalized` block is at or above its block **and** at
   least 20 blocks are on top (on 22 Dec the public testnet RPC returned `finalized == latest` **[ran]**, so the
   block count is the real margin; blocks are about 0.45 s apart **[ran]**).
2. `getOrder(orderId)` must show: `status == Reserved`; `recipient`, `checker`, `expiry`, `drip` equal to the
   quote; `quoteHash` equal to the digest the client computes **locally** from the quote it holds (never through an
   `eth_call`, which would send the amounts to the RPC provider).
3. The quote signature must recover to `desk.quoteSigner()`, and `desk.token()` must equal `quote.token`.
4. `expiry - now >= 20 minutes` and `quote.payByHeight - zcashTip >= 12`.
5. Decrypt `order.locked` with the checker key (user decryption, contract address = the desk). It must equal
   `quote.payout` exactly. If the relayer answers "not ready", retry with backoff for up to 60 s; a failure to
   decrypt is **not** a pass.
6. The quote is for what the taker asked for: same `recipient`, `checker` and `zatoshi`; gas in it exactly when gas was
   asked for; `payByHeight` no more than the asked window (2 blocks of slack) above the Zcash tip the taker sees. Without
   this a desk could sign and lock something else, consistent in itself (added after the review of G1).

Only if all six hold does the client show the payment request. What the check proves: the desk has set aside
exactly the quoted amount for this recipient, and no later order or withdrawal can take it before `expiry` (I1,
I2). What it does not prove: that the desk will call `settle` (section 10).

---

## 6. Quote format and signature

EIP-712. Domain: `name = "CipherRamp Desk"`, `version = "1"`, `chainId = 97`, `verifyingContract = desk`.

```
Quote(bytes32 orderId,address recipient,address checker,address token,uint64 payout,uint64 zatoshi,
      string payTo,string memo,uint32 payByHeight,uint16 minConf,uint48 expiry,uint96 drip,bytes32 salt)
```

(The type string has no line break; type hash
`0x647d51e6e5b2640bac90c8bf47fc16992ea2e545d23e73a032c1d64ea3b9ffc8` **[ran]**.)

| Field | Meaning |
|---|---|
| `orderId` | 32 bytes from a CSPRNG. Never derived from the recipient, the amount or the time |
| `recipient`, `checker` | as in section 2 |
| `token` | the payout token; must equal `desk.token()` |
| `payout` | token base units (6 decimals) the recipient will receive |
| `zatoshi` | ZEC amount due, in zatoshi (1e-8 ZEC) |
| `payTo` | the desk's Zcash unified address, as the exact string to pay |
| `memo` | the exact memo text: `CR1:` followed by `orderId` as 64 lowercase hex characters, no `0x` |
| `payByHeight` | the payment must be mined at a Zcash height `<= payByHeight` |
| `minConf` | confirmations the desk waits for before settling (tip − height + 1) |
| `expiry` | BSC unix time written into the order |
| `drip` | wei of gas the recipient gets at settlement: 0 or `desk.gasDrip()` |
| `salt` | 32 random bytes; makes `quoteHash` unguessable although the amounts have little entropy |

The promise a signed quote states: *if at least `zatoshi` arrive in one shielded note at `payTo` with memo `memo`,
mined at or below `payByHeight`, the desk will transfer `payout` of `token` to `recipient` (and `drip` wei) once the
payment has `minConf` confirmations.*

`quoteHash` passed to `reserve` is the EIP-712 digest of this struct
(`keccak256(0x1901 ‖ DOMAIN_SEPARATOR ‖ hashStruct(Quote))`). The contract does not verify the signature: the
`reserve` transaction, sent by the role the owner appointed, is itself the desk's on-chain commitment to that digest.

G1 defaults (configuration, not constants of the contract): `payByHeight = tip + 36` (about 15 minutes at 25 s per
block), `minConf = 3`, `expiry = now + 30 minutes`, rate = one fixed demo number (`usdMicrosPerZec`), fee 0,
`payout = floor(zatoshi × usdMicrosPerZec / 1e8)`, `maxOrder = 10e6` (10 cUSDCMock), `maxOpenOrders = 20`,
`maxSettlesPerHour = 12`, `gasDrip = 0.0005 tBNB`. `minConf = 3` is a testnet demo value; the Zcash testnet has
minimum-difficulty blocks and was recently forked, so reorg statistics from G0 and G1 decide the final number.

**Evidence a taker holds** (written by the client as `receipt.json`; no key in it):

- the quote, its signature, the desk address, the `reserve` transaction hash;
- the Zcash txid it paid with;
- after settlement: the opening of the nullifier (section 7), given by the desk.

With the first two, anyone can check that the desk committed, on chain and by signature, to pay `payout` to
`recipient` for that payment, and whether the order ended `Settled` or `Expired`. **Not publicly checkable:** that
the txid really paid `zatoshi` to `payTo` with that memo, because the payment is shielded. That half can be checked
by whoever holds the desk's viewing key (an arbiter), or publicly if the taker's wallet can export a per-output
payment disclosure. No such export was verified for the current Zcash testnet tooling **[assumed]**; G1 does not
ship one and the README must say so.

Known-answer vector for both the digest and a signature: appendix A.

---

## 7. Payment commitment and per-payment uniqueness

A payment is one received shielded note, identified by `(txid, pool, index)`:

- `txid`: 32 bytes, the transaction id as explorers and the wallet print it (hex, big-endian display order);
- `pool`: `0x01` sapling, `0x02` orchard, `0x03` ironwood;
- `index`: the note's output (action) index in that pool, `uint32`. The G0 wallet driver reports it per note.

```
paymentId = txid (32) ‖ pool (1) ‖ index (4, big-endian)                               // 37 bytes
payKey    = HMAC-SHA256(key = K_desk, msg = utf8("cipherramp/pay/v1") ‖ paymentId)     // 32 bytes
nullifier = keccak256(abi.encode(
                keccak256(utf8("cipherramp/nullifier/v1")),   // bytes32
                uint256(97), address(desk),
                bytes32(txid), uint8(pool), uint32(index), bytes32(payKey)))
```

Properties, and exactly what each is worth:

- **Deterministic.** The same note always gives the same nullifier, across restarts and database loss, as long as
  `K_desk` is kept. `paymentUsed[nullifier]` therefore stops the watcher from releasing two orders for one note
  even if its own database is wrong. This protects the **maker's inventory against its own software**. It is not
  a trustless guarantee to anyone else: the settler could invent nullifiers. Say so in the README.
- **Not linkable by outsiders.** Without `payKey` nobody can test a Zcash txid against the nullifiers on BSC.
  A bare `keccak(txid)` would let anyone match every shielded transaction to its order.
- **Openable one at a time.** Giving `(txid, pool, index, payKey)` for one payment lets anyone recompute that one
  nullifier and find it in a `Settled` event. Nothing else is revealed. The desk gives the opening to the taker
  after settlement; for demo orders it may publish it. An opening shows which Zcash transaction the desk says
  funded the order. It does not show what that transaction paid.
- `K_desk` is generated once per desk deployment, never rotated in place (a new key needs a new desk), backed up
  with the owner's cold material. If it leaks, past orders become linkable to their Zcash txids; no funds move.

Primary uniqueness is still the watcher's database: unique key `(txid, pool, index)` → at most one `orderId`, and
`orderId` → at most one payment (section 9.4). The nullifier is the second lock.

Known-answer vector: appendix A.

---

## 8. What each on-chain field leaks

| Where | Field | Who sees | What it tells |
|---|---|---|---|
| `reserve` tx | sender | public | this is a desk reservation; when |
| | `orderId` | public | nothing by itself (random); links `Reserved` to `Settled` or `Expired` |
| | `recipient`, `checker` | public | the address about to be funded; that it used this desk |
| | `expiry` | public | constant offset, nothing more |
| | `drip` | public | one bit: the recipient asked for gas (so it is probably a new address) |
| | `quoteHash` | public | nothing without the salt; with the taker's receipt, the full quote |
| | input handle and proof | public | ciphertext only. Reusing a handle would show two orders have equal amounts, hence `inputUsed` |
| | gas used, HCU | public | constant: the FHE path does not branch on values |
| `settle` tx | `orderId`, sender, time | public | the order was paid; **when** |
| | `nullifier` | public | nothing without `payKey` |
| | token event `ConfidentialTransfer(desk, recipient, handle)` | public | a transfer happened; not how much |
| | internal value transfer of `drip` | public | fixed amount; marks the address as desk-funded |
| `expire` tx | `orderId` | public | the order was not paid, or could not be filled (not distinguishable) |
| `deposit`, `withdraw` | sender, time | public | inventory changed; not by how much. A public `wrap` or `unwrap` next to it does show an amount |
| limits | `maxOrder` | public | upper bound of every payout |

Leaks that are not on BSC:

- **Timing links the two chains.** `settle` follows the Zcash block of the payment by about `minConf × 25 s` plus
  polling delay. An observer who lists shielded transactions mined `minConf − 1` blocks before a settlement gets a
  short candidate list; on the quiet testnet usually one. The design therefore does **not** claim that the Zcash
  transaction and the BSC order are unlinkable. It claims that BSC carries no Zcash identifier, and that the linked
  Zcash transaction shows no amount, sender or receiver. Not in G1: a random extra delay per order, or batching.
- **The desk sees everything about its own orders:** recipient, amounts, the payment, the requester's IP address.
  Amounts are hidden from the public and from chain analysts, not from the desk.
- **Probing.** A reservation tells its requester whether `payout <= free inventory`. Repeated quotes can
  bracket the inventory up to `maxOrder`. Rate limiting belongs in the quote service (G2).
- **Service operators.** Zama's relayer sees which address asks to decrypt which handle, and from where. The
  lightwalletd server sees the payer's IP address with its transaction, and the watcher's queries.
- **After the fact.** If the recipient unwraps to public `USDCMock`, the unwrapped amount is public. A leaked desk
  viewing key reveals every past payment's amount and memo, and the memo names the BSC order.
- **The gas drip** is a plain transfer of a constant amount inside `settle`. It reveals no amount. It costs the
  maker gas per order, so the quote service must enforce a minimum order size and a request rate (G2).

---

## 9. Watcher

TypeScript (Node ≥ 22.12), one process, one SQLite database (WAL, `synchronous=FULL`). It drives the settler key
and reads Zcash through two independent paths.

### 9.1 Zcash inputs

**Path A, the wallet.** `zwallet/` (promoted from the G0 spike; full interface in `zwallet/README.md`) is a JSON-lines
driver over zingolib `zingolib_v9.0.0-rc.0`. The watcher runs `zwallet run --dir <watch-only wallet>` as a child process
and consumes:

- `{"ev":"open","wallet":{"address","birthday","has_spend_key"}}`
- `{"ev":"tx","tx":{"txid","status","height","block_hash","expiry_height","kind","fee","received":[{"pool","index","zat",
  "memo","spend","scope"}],"sent":[{"pool","index","zat","memo","to"}]}}`: when a transaction is first seen and again
  on any change. After a restart every known transaction is emitted again. `status` is `calculated`, `transmitted`,
  `mempool`, `confirmed` or `failed`; only `confirmed` means mined, and only then is `height` a real height. A reorganisation
  turns `confirmed` into `failed`, and the transaction may become `confirmed` again at another height.
- `{"ev":"tx_gone","txid"}`: the wallet no longer knows this transaction.
- `{"ev":"height","height":H,"complete":bool}`: `H` is the known chain tip, not a scanned height. Only with
  `complete: true` has everything up to `H` been scanned, and were transactions up to `H` emitted before this line.
  Every rule in 9.3 to 9.6 that needs a scanned height uses complete events only.
- `{"ev":"sync_error"|"save_error","error"}`: `zwallet` retries by itself. `{"ev":"fatal","error"}`: it ends.
- command `{"cmd":"list","id":…}` → `{"ev":"list","id":…,"transactions":[…]}`: the full current set.

The payer uses the same driver with a spending wallet: `build` signs a payment and saves it, `broadcast` sends it, and
`send_failed` says whether it was `never` sent or its fate is `unknown`. One process per wallet directory (file lock);
`zwallet` ends when its parent closes stdin, dies, or stops reading.

**Path B, lightwalletd directly** (gRPC to the same endpoint the wallet uses, default
`https://testnet.zec.rocks:443`): `GetLatestBlock`, `GetTransaction(txid)` → `{height}`, `GetBlock(height)` →
`{hash}`. Purpose: a wallet bug or stale wallet state cannot by itself cause a settlement. Limit: both paths trust
one server; a lying lightwalletd could show a payment that is not on chain. On testnet that risk is accepted and
written down; on mainnet the desk must run its own node. The byte order of the txid in `GetTransaction` must be
pinned by a known-answer test against a real testnet transaction (T-W20).

### 9.2 Off-chain order states

```
QUOTED → RESERVE_SENT → RESERVED ──────────────→ PAYMENT_SEEN → CONFIRMED → SETTLE_SENT → SETTLED
                      ↘ NO_INVENTORY (locked decrypts to 0)                             ↘ UNDERPAID (alarm)
                        RESERVE_SENT / RESERVED / PAYMENT_SEEN → EXPIRE_SENT → EXPIRED
                      ↘ RESERVE_FAILED (→ RESERVE_SENT again if the reservation is found on chain, 9.6)
```

Tables: `orders(order_id PK, quote_json, sig, state, …)`,
`payments(txid, pool, idx, PRIMARY KEY(txid,pool,idx), order_id NULL, zat, memo, scope, height, block_hash, class, …)`,
`settlements(order_id PK, txid, pool, idx, UNIQUE(txid,pool,idx), nullifier UNIQUE, …)`,
`outbox(id PK, role, order_id, action, nonce, raw_tx, tx_hash, state)`,
`replaced(tx_hash PK, outbox_id, raw_tx, at_ms)`, `swept(order_id PK, at_ms)`.

### 9.3 Matching rules

A note **qualifies** for order `O` (quote `Q`) only if all hold:

| # | Rule |
|---|---|
| R-W1 | `scope` is external (not change) and `pool` is a shielded pool. Transparent receipts never qualify |
| R-W2 | memo, after trimming trailing NUL bytes and whitespace, equals `Q.memo` (hex compared case-insensitively) |
| R-W3 | `zat >= Q.zatoshi` in this **single** note. Notes are never summed |
| R-W4 | the note's transaction is mined at height `h <= Q.payByHeight` in the best chain |
| R-W5 | confirmations `tip − h + 1 >= Q.minConf`, and the wallet's last `height` event is complete with `H >= h + minConf − 1` |
| R-W6 | path B agrees now: `GetTransaction(txid).height == h`, `GetBlock(h).hash` equals the hash recorded when the note first had a confirmation, `GetLatestBlock − h + 1 >= minConf` |
| R-W7 | the note is not linked to another order, and no other note is linked to `O` |
| R-W8 | on chain: `O` is `Reserved`, `paymentUsed(nullifier)` is false, and an `eth_call` of `settle` succeeds |
| R-W9 | the reserver's decryption of `locked` equalled `Q.payout` (the order is `RESERVED`, not `NO_INVENTORY`) |

If several notes satisfy R-W1 to R-W4 for one order, the one with the lowest height wins; ties go to the smallest
`(txid, pool, index)` in byte order.

Classification of every other note (stored in `payments.class`, never settled automatically, listed by a
`pnpm exceptions` command):

| Class | When |
|---|---|
| `UNMATCHED` | no memo, unreadable memo, or a memo naming no known order |
| `SHORT` | memo matches, `zat < Q.zatoshi`. The order stays open for a correct payment until `payByHeight`, so a stranger's dust cannot block it |
| `LATE` | memo matches, mined above `payByHeight` |
| `DUPLICATE` | memo matches an order that already has a linked or settled payment |
| `UNFILLABLE` | memo matches an order in `NO_INVENTORY` |
| `MULTI` | a second note of the same transaction for the same order |
| `OVERPAID` | qualifies with `zat > Q.zatoshi`: settled normally; the surplus is recorded |

G1 has no refund path: the watcher holds no spending key, and a shielded sender has no return address. The README
must state that exceptions are resolved by hand by the owner and that a production desk needs a refund address in
the quote request.

### 9.4 Idempotence across restarts

- Every incoming `tx` event is an upsert on `(txid, pool, idx)`. Replays after a restart change nothing.
- A link note → order is one database transaction that fails on either unique constraint.
- Every BSC send goes through the outbox: (1) write the row with the signed raw transaction and its nonce,
  (2) broadcast, (3) wait for finality, (4) mark done. On start, for each unfinished row: read the order's on-chain
  status first; if the effect is already there, mark done; else rebroadcast the **same** raw transaction; if its
  nonce was consumed by another transaction, mark failed and re-evaluate from 9.3. A node that is behind can make a nonce
  look consumed, so this is believed only after 30 seconds and when one final block shows the nonce used and the order
  without the effect.
- A reservation that is neither mined nor refused for 10 minutes is parked: an alarm is raised, the order becomes
  `RESERVE_FAILED`, and the next reservation gets its turn. Settlements are never parked.
- One transaction per role is open at a time. Reservations that are asked for at the same time wait for their turn; one
  that does not get it within 5 minutes is refused, unsigned.
- A transaction the network has taken but not mined for 45 s is replaced: same nonce, recipient, data and gas limit, a gas
  price 25% higher or that of the network if it is more, at most 1 gwei and at most five times. The new bytes are stored
  before they are sent, and all earlier hashes stay watched. For `settle` the server is asked again (R-W6) before each
  replacement. When the limit is reached one alarm is raised, and the last bytes are still sent again.
- The contract is the final guard: a second `settle` reverts with `BadStatus`, a reused note with
  `PaymentAlreadyUsed`. The watcher treats both as "already done", never as an error to retry.
- The watcher never settles from memory: R-W6 and R-W8 are evaluated immediately before signing, every time.

### 9.5 Reorganisations

- A `tx` event with a changed height updates the row, clears `block_hash` and restarts the confirmation count.
- On every complete `height` event and at start, reconcile with `list`: a payment in `PAYMENT_SEEN` or `CONFIRMED`
  that is missing or no longer confirmed becomes `ORPHANED` and is not eligible. If it is mined again it re-enters
  at its new height (and may now be `LATE`).
- R-W6 compares the block hash at the payment's height against the recorded one right before settling.
- A reorganisation deeper than `minConf` after settlement is the maker's loss, bounded by `maxOrder` per order and
  by the rate limit. The watcher re-checks each settled payment once at 100 confirmations and records
  `final` or `reorged_after_settle`.

### 9.6 Expiry

The watcher sends `expire(orderId)` only when all hold: `block.timestamp > expiry` on a final BSC block; the wallet
scan is complete through `payByHeight + minConf`; no note for this order satisfies R-W1 to R-W4, and none is
waiting for confirmations. A lightwalletd outage therefore delays expiries; it never causes one.

This includes orders still in `RESERVE_SENT`, left by a quote service that stopped before it read the lock: the chain says
whether the reservation arrived. If such an order was paid it is not expired; an alarm asks for the quote service, which
finishes it on start.

A `RESERVE_FAILED` order may be on chain all the same (parked, and mined later). Every 15 seconds each one is looked up in a
final block. One that is found goes back to `RESERVE_SENT`: its lock is read and it settles or expires like any other. The
search ends when a final block's time has passed `expiry − 600 s`, because the contract refuses the reservation from then on
(`MIN_LOCK`). So no lock is ever forgotten.

### 9.7 After settlement

Wait for finality of the `settle` transaction, decrypt `paid` with the settler key, compare with `Q.payout`
(mismatch → `UNDERPAID`, section 4.7), store the nullifier opening for the taker. Receipts are read beside the main
loop, four at a time, 60 s each, with growing waits after a failure: a relayer outage delays `SETTLED`, not settlements or
expiries.

---

## 10. What remains trusted (to be stated in the README in these words or stronger)

1. **The desk settles.** Nothing on BSC can tell that ZEC arrived. If the desk does not call `settle`, the taker
   loses that one payment (at most `maxOrder`). The reservation removes two other risks: that the desk has no
   inventory, and that it pays less than quoted. zec-desk removes this trust with a zero-knowledge proof; its
   proof guest and relay were last updated on 12 Nov 2026, before the testnet's NU8 upgrade, and its Sepolia relay
   tip is at Zcash height 4,611,483 **[ran]**, about 160,000 blocks behind the testnet tip the research report
   read the same day. `settle` is one role on purpose: a
   verifier contract can take it over when such a proof exists for the current network.
2. **The desk knows its customers' orders** (section 8). Confidential here means hidden from the public.
3. **Zama's protocol:** coprocessors compute honestly, the key management network does not decrypt without
   permission, the relayer is available. Chain 97 is a testnet deployment.
4. **The token's administrator** can pause, upgrade and add observers, and keeps a deny list
   (`WrapperBlockedAddress`; the desk itself can be on it too). While the recipient or the desk is blocked, or the
   token is paused, `settle` reverts and the order stays `Reserved`. After `expiry` the maker can then take the lock
   back although the ZEC was paid; the contract cannot tell this case from an unpaid order. The taker relies on the
   maker to wait and settle once the block is lifted (there is no time limit on `settle`), or to make it good by hand.
   The token has a public view: `isBlocked(address) returns (bool)`, selector `0xfbac3951`, which covers its own list
   and the underlying token's. The quote service must call it for the recipient and for the desk before it quotes,
   and treat a revert as blocked. An address can still be blocked after the quote.
5. **One lightwalletd server** for the watcher and, in the demo, for the payer.
6. **The hot keys.** A stolen settler key can release reserved orders without payment, including orders the thief
   requested, until the owner replaces the key with `setRoles`. **Pausing does not stop `settle`**; it only stops
   new reservations. The limit counts per clock hour, so the loss is at most `maxSettlesPerHour × maxOrder` in one
   clock hour and `2 × maxSettlesPerHour × maxOrder` in any 60 minutes, around the turn of an hour. Demo values:
   12 per hour and 10 cUSDCMock per order, so 120 per clock hour and at most 240 in any 60 minutes, against an
   inventory of 500. A stolen reserver key can only lock inventory until expiry.
7. **The rate is a demo number**, shown and signed before the taker pays.
8. **In the hosted demo the server pays itself.** It is a real shielded payment between separate wallets and
   processes, but it shows the machinery, not a customer.

---

## 11. Tests

Unit tests run on the in-memory stack of `@fhevm/forge` with a token double (port
`../stipend/contracts/test/mocks/MockConfidentialToken.sol`, same owner, MIT, with attribution in a comment). Fork
tests run the same flows against the real token on a fork of chain 97 and **fail, never skip**, when the RPC
variable is unset. To assert that a decryption is refused, call `decrypt` through an external wrapper and use
`try/catch`; `vm.expectRevert` does not work around the library's cheat calls **[ran]**.

### 11.1 Contract (Foundry)

| Test | Rule |
|---|---|
| T-C1 | `reserve` only by reserver; duplicate `orderId` → `BadStatus`; each `BadParams` condition of 4.5, one test per condition (including the desk or the token as recipient and the token as checker), at both edges of the expiry window |
| T-C2 | lock is all or nothing: `payout <= free` and `<= maxOrder` → `locked == payout`, else `0`; `_free` drops by `locked` (4.7 step 1). Fuzz over `payout ∈ {0, 1, free−1, free, free+1, maxOrder, maxOrder+1, 2^64−1}` and random |
| T-C3 | ACL matrix of 4.6, positive and negative: checker, recipient, reserver have access to `locked`; settler, owner (to the handle; see 4.6), outsider and another order's checker do not; only the owner reads `_free`; checker and settler read `paid`; reserver and outsider do not |
| T-C4 | input handle accepted once (`InputAlreadyUsed`); a proof made for another sender is refused |
| T-C5 | `settle` only by settler, only `Reserved`; pays exactly `locked` to `recipient`; `paid == locked` (I4); second settle → `BadStatus`; `nullifier == 0` → `BadParams` |
| T-C6 | nullifier reuse across two orders → `PaymentAlreadyUsed` (I3) |
| T-C7 | `settle` succeeds after `expiry` while `Reserved`; fails after `expire` |
| T-C8 | `expire`: before expiry → `NotExpired`, for the owner too; by outsider or reserver → `NotAuthorized`; returns `locked` to `_free`; twice → `BadStatus`; after settle → `BadStatus` |
| T-C9 | second order cannot use locked inventory; `withdraw` of `free + 1` moves 0; `withdraw` of `free` moves all of it and leaves the locks intact (I2) |
| T-C10 | `settle` on a zero lock moves 0 and does not revert (documents 4.7) |
| T-C11 | drip: paid when asked and funded; skipped with `DripFailed` when the desk has no gas (also after `withdrawGas`), the recipient reverts or needs more than the 10,000 gas; a small `receive` passes; settlement still completes; a recipient that re-enters `settle`, `expire` or `reserve` from `receive` fails with `Reentrancy` and changes nothing |
| T-C12 | rate limit: the `maxSettlesPerHour + 1`-th settlement in one hour → `RateLimited`; allowed again in the next hour; twice the limit passes around the turn of an hour |
| T-C13 | pause blocks `reserve` and `deposit`; `settle`, `expire`, `withdraw` still work; only `setRoles` stops the old settler |
| T-C14 | handle distinctness: `_free` ≠ desk's token balance handle; `paid` ≠ `locked`; `locked` ≠ recipient balance handle, including first deposit and first settlement to a never-funded recipient |
| T-C15 | `deposit` when the owner is short: 0 moves, `_free` unchanged |
| T-C16 | role and limit setters: owner only; `maxSettlesPerHour = 0` rejected; an existing order keeps its `drip` |
| T-C17 | a token that moves less than asked (test double): `paid != locked` is observable by checker and settler; the desk never pays more than `locked` |
| T-I1 | **invariant** (handler with actors owner, reserver, settler, outsider; actions deposit, withdraw, reserve, settle, expire, warp): after every call, decrypted `balance(desk) == _free + Σ open locks` (I1) and `Σ paid == Σ locked` over settled orders (I4) |
| T-I2 | **invariant**: for every `Reserved` order the desk balance never falls below its `locked`, whatever the owner does (I2) |
| T-F1 | **fork**: deposit, reserve, taker decrypts lock, settle, recipient balance, drip, zero lock, expire, against real `cUSDCMock`; log HCU per call and assert each is under 25% of the per-transaction limit. A recipient blocked by the token's owner: `settle` reverts, works once unblocked, and the lock can expire |
| T-F2 | **fork**: every selector in 4.1 exists on the deployed implementation; `ZamaBscConfig` resolves to the addresses in section 13 |
| T-Q1 | the Solidity-side `DOMAIN_SEPARATOR` and a test-only `hashQuote` reproduce the digest of appendix A after setting the vector's desk address with `vm.etch` or `deployCodeTo` |

### 11.2 Off-chain (vitest, fixtures recorded from real `zwallet` output in G0)

| Test | Rule |
|---|---|
| T-W1 | exact payment settles once (R-W1 to R-W9) |
| T-W2 | `SHORT`: not settled; a later correct payment for the same order settles |
| T-W3 | `OVERPAID`: settled, surplus recorded |
| T-W4 | `UNMATCHED`: no memo, garbage memo, memo for an unknown order |
| T-W5 | `LATE`: mined at `payByHeight + 1`; and at exactly `payByHeight` it qualifies |
| T-W6 | `DUPLICATE`: two qualifying notes, lowest height wins, tie broken by `(txid, pool, index)` |
| T-W7 | `MULTI`: two notes in one transaction for one order |
| T-W8 | not enough confirmations; wallet height not complete (R-W5) |
| T-W9 | change note (internal scope) and transparent receipt ignored (R-W1) |
| T-W10 | path B disagrees: not found, other height, other block hash → no settlement (R-W6) |
| T-W11 | reorg before `minConf`: height changes → count restarts; transaction vanishes → `ORPHANED`; reappears above `payByHeight` → `LATE` (9.5) |
| T-W12 | crash injection: kill the process after each database write and each broadcast in 9.4, restart, and assert exactly one `settle` reaches the (simulated) chain and the final state is `SETTLED` |
| T-W13 | replay of all `tx` events after restart changes nothing (9.4) |
| T-W14 | chain says already `Settled` or `PaymentAlreadyUsed`: treated as done, no retry loop |
| T-W15 | `NO_INVENTORY` order is never settled, and a payment for it is `UNFILLABLE` (R-W9) |
| T-W16 | expiry sent only under 9.6; not while the scan is behind; not while a payment awaits confirmations |
| T-W17 | watcher refuses to start when the wallet reports `has_spend_key: true`, or when two role addresses are equal |
| T-W18 | nullifier and `payKey` match appendix A, in TypeScript and in a Solidity test |
| T-W19 | quote digest and signature match appendix A; a changed field changes the digest; recovery fails for another signer |
| T-W20 | lightwalletd txid byte order: `GetTransaction` of a real testnet txid recorded in G0 returns its known height (network test, separate vitest project) |
| T-W21 | taker check (section 5): each of the six conditions failing alone blocks payment, including "decryption not available" |
| T-W22 | evidence writer emits only whitelisted fields; a planted secret-looking value in the inputs does not reach the file |

### 11.3 End to end on testnets (`scripts/g1.ts`)

| Case | What must hold |
|---|---|
| E1 happy path | section 12, assertions a to i |
| E2 inventory too small | reserve an amount above `_free` (owner decrypts `_free` first); `locked` decrypts to 0 for the checker; the script refuses to pay; nothing is settled |
| E3 expiry | a reservation that is never paid is expired after `expiry`; the owner's decryption of `_free` returns to its earlier value |
| E4 restart | kill the watcher after it has seen the payment and before `settle`; restart; exactly one `settle` transaction exists for the order |
| E5 short payment (optional, needs spare test ZEC) | pay `zatoshi − 1`; no settlement; then pay in full; settles once |
| E6 the wallet is usable | the fresh recipient sends a confidential transfer of 1 base unit to a sink address, paying gas from the drip alone; record gas used and what is left |

---

## 12. Definition of done for G1

G1 is done when **all** of these are true and recorded in `docs/PROGRESS.md` with commands and outputs:

1. `forge test` passes with every test of 11.1, unit and invariant without an RPC, fork tests with one.
2. `pnpm test` passes with every test of 11.2 except T-W20; `pnpm test:network` passes T-W20.
3. `pnpm g1` runs E1 from a clean state with one command and exits 0 only if every assertion holds:
   - a. the `reserve` receipt succeeded and is final; the on-chain order equals the quote; `quoteHash` equals the
     locally computed digest; the signature recovers to `quoteSigner()`;
   - b. the checker's decryption of `locked` equals `quote.payout`;
   - c. the payer's transaction is seen by the watch-only wallet with the memo and `zat >= quote.zatoshi`, mined at
     `h <= payByHeight`, with `minConf` confirmations on both paths;
   - d. the `settle` receipt succeeded; its `Settled` event carries the nullifier recomputed from the opening;
   - e. the recipient's decrypted token balance equals `quote.payout` (the address is new, so equality is exact),
     and the decrypted `paid` equals it too;
   - f. the recipient's tBNB balance equals `quote.drip`;
   - g. E6 succeeds from that balance;
   - h. `pnpm verify <evidence file>` re-checks a, c (height and confirmations by txid), d and f with no key at all; for e2
     and e3 it checks a, that the order was never settled, and for e3 the `Expired` event. It fails on a missing section and
     lists what cannot be checked without a key (the amounts, so b and e). It also fails when an assertion in the file is
     false or one the case needs is missing, when desk or chain are not those of `contracts/deployments/97.json`, when a
     transaction was not sent by its role (now, or in `history`), when E6's transaction does not hold, and when the payment
     was mined after `payByHeight`. It reads the receipt of the website (`cipherramp/receipt/1`) too, with the payment the new
     address made afterwards if there is one, and names every field of a file that no check reads;
   - i. running the watcher again on the same database sends no transaction.
4. `pnpm g1 --case e2`, `--case e3`, `--case e4` pass (E5 if test ZEC allows; if skipped, say so).
5. Each run writes `evidence/g1-<utc timestamp>.json`: addresses, transaction hashes on both chains, heights,
   handles, decrypted values, gas used, HCU where readable, and a timing per step (quote, encrypt, reserve mined,
   lock decrypted, payment broadcast, first seen, `minConf` reached, settle mined, balance decrypted); a step that is
   missing fails the run. Schema `cipherramp/evidence/2`; files of schema 1 do not assert `timings`. No key, seed,
   viewing key, `K_desk` or `payKey` of a non-demo order.
6. Preflight runs first and aborts with a clear message if any fails: chain id 97; host contract versions as in
   section 13; `HCULimit.isAllowlistActivated() == false`; token not paused; relayer `GET /v2/keyurl` returns 200;
   lightwalletd reachable and on chain `test`; watch-only wallet has no spending key; role addresses distinct and
   funded, the owner too; desk gas `>= gasDrip`; `_free >= payout` as decrypted by the owner.
7. `contracts/deployments/97.json` records the desk address, deploy transaction and block, token, roles and limits.
8. A fresh read-only reviewer has passed the milestone (per `AGENTS.md`).

Not required for G1: any UI, the hosted payer, a Noir payment, real gas optimisation.

---

## 13. Pinned versions and addresses

| Item | Pin | Evidence |
|---|---|---|
| Foundry | 1.10.1 (`7c15a1dd0c`) | **[ran]** installed here, compiled and tested the scratch contract |
| solc / EVM | 0.8.27 / `cancun`, optimizer 800 runs | **[ran]** live `zama-ai/fhevm-foundry-template` `foundry.toml` (commit `da6b0f7`, 14 Dec 2026) |
| `@fhevm/solidity` | **0.14.9** (Soldeer `@fhevm-solidity`) | **[ran]** live template lock file; **[docs]** Foundry quickstart; npm: `next` = 0.14.9, `latest` is still 0.13.4 |
| `@fhevm/forge` | **0.14.1** (Soldeer `@fhevm-forge`) | **[ran]** live template lock file; **[docs]** quickstart. npm has 0.14.2 (15 Dec): not in the template, not used |
| `encrypted-types` | 0.0.4 | **[ran]** template lock file, npm `latest` |
| `forge-std` | 1.11.0 | **[ran]** template lock file |
| OpenZeppelin Confidential Contracts | **not a build dependency.** The deployed `cUSDCMock` implementation is a port of **0.5.3** compiled with `@fhevm/solidity` 0.13.0 and solc 0.8.28 | **[ran]** Sourcify exact match for `0xc2200ccd…6795` on chain 97; sources name `@openzeppelin-confidential-contracts-0.5.3` and `@fhevm-solidity-0.13.0`. npm `latest` is 0.5.3 with a peer pin on `@fhevm/solidity` 0.11.1, which is why it is not installed |
| `@zama-fhe/sdk` | **3.9.2** (bundles `@fhevm/sdk` 0.13.9), preset `bscTestnet`, relayer `node()` in Node and `web()` in the browser | **[stipend]** encrypt and user decryption on chain 97 from Node and from a browser. npm `latest` became 3.10.0 on 21 Dec: untested, do not take it without re-running E1 |
| `@zama-fhe/relayer-sdk` | not used. `latest` 0.4.5 (Oct 2026) is the older client; nothing here shows it works on chain 97 | **[ran]** registry only |
| `viem` | 2.58.13 | **[stipend]** |
| Node / pnpm | ≥ 22.12 / 10.3.0 | **[stipend]**; Node 22.24.0 is installed here |
| Zcash wallet | zingolib tag `zingolib_v9.0.0-rc.0` through G0's `zwallet` | G0 decides; not verified by this design |

Chain 97 addresses (all **[docs]** "Contract addresses, Testnet" and **[ran]** `getVersion()` unless noted):

| Contract | Address | Version read on 22 Dec |
|---|---|---|
| ACL | `0x9Adac873Ae2f737AF011f0778305Cff0B220ac36` | ACL v0.5.0 |
| FHEVMExecutor (coprocessor) | `0x24f6bBCd97E2FE90E43cb9C32B89A9828d8Ece08` | FHEVMExecutor v0.6.0 |
| KMSVerifier | `0x1F7CAD0c05fDED5F988683AdfDB4F242b310cdcB` | KMSVerifier v0.4.0 |
| InputVerifier | `0xDd378841F0125656b97818d9d371e1027Df4c424` | InputVerifier v0.2.0 |
| HCULimit | `0x7bDfa66E82659de3e47C6bc69E97B82f7142441E` | HCULimit v0.5.0; allowlist off; 20,000,000 HCU per transaction |
| Wrappers registry | `0x84c5B9669b1BA109D31096c64AFEF1473Ac4Db43` | code present; on 23 Dec 2026 `getConfidentialTokenAddress(USDCMock)` answered `(true, cUSDCMock)` **[ran]** |
| `cUSDCMock` (proxy) | `0xbD875FBC6048461f703691793049Da082CeF9e78` | implementation `0xc2200ccdb8900a7678f0223528536332c2496795` |
| `USDCMock` | `0xF468c93b4F9c5Fc72698d0674B7C5c61ceD124DC` | 6 decimals |

The first three equal `ZamaConfig._getBscTestnetConfig()` in `@fhevm/solidity` 0.14.9 **[ran]** (source read).
Relayer: `https://relayer.testnet.zama.org` (`/v2/keyurl` returned 200 **[ran]**). The SDK preset also reads
Ethereum Sepolia to verify Zama's public key; the first encryption in a new process takes about 30 s, later ones
about 4 s, user decryption about 5 s **[stipend]**. Start the SDK when the quote process starts.

For the README's "path to production" (not used by G1): Zama's host contracts are also deployed on **BNB Smart
Chain mainnet (56)**: ACL `0xf54F39596A0CADd7b6f3611053e710CC334f5bc9` (v0.5.0), FHEVMExecutor
`0x2bD8708Aab9DE5D65f52E351893878e4D6a0db25` (v0.6.0), KMSVerifier `0x38956e8Cf7Fd93C1EC70740b14Ba81CB75cFa06F`
(v0.4.0), HCULimit `0x583C297C7A03F2Ed75fA66116CE4765CCe5A4A27` (v0.5.0, allowlist off) **[docs]** + **[ran]**.
Zama's documentation lists **no** confidential token or wrappers registry on BSC mainnet as of 22 Dec **[docs]**;
that is the missing piece, and the README must say so rather than imply a mainnet dollar leg exists.

---

## 14. Open questions for the owner

Only these block G1, and only its live half (everything in 11.1 and 11.2 can be built first):

1. **Deployment on chain 97.** `AGENTS.md` requires a separate yes for deploying `ConfidentialDesk`. Along with
   it: sending the testnet transactions that mint `USDCMock`, wrap it, approve the desk as operator and deposit
   inventory.
2. **tBNB for four new testnet addresses** (owner, reserver, settler, and the desk's drip float), about 0.05 tBNB in
   total, so that nothing is taken from the Stipend wallets.

Not blocking, to decide before G3: whether to publish the viewing key of a **demo-only** receiving account so that
anyone can decrypt demo payments. It makes the ZEC half of demo orders publicly verifiable and makes their amounts
public; real orders would use another account.

---

## Appendix A. Known-answer vectors **[ran]** (viem 2.58.13, Node `crypto`)

Nullifier (the txid is a made-up value, not a real transaction):

```
K_desk     0x1111111111111111111111111111111111111111111111111111111111111111
txid       0xe7d31f0d00000000000000000000000000000000000000000000000000564f34
pool       3 (ironwood)      index 1
paymentId  0xe7d31f0d00000000000000000000000000000000000000000000000000564f340300000001
payKey     0x7bac6ac5c08bfd08a98157a2ac6fd54dc35b4da4d95554937501c7f258d78d6b
tag        0xed1ac096a97c538f3f204a61403ad47c1f591421819121d89914ff5e28e9deeb   keccak256("cipherramp/nullifier/v1")
chainId    97                desk  0x00000000000000000000000000000000000d35c0
nullifier  0x5568824f4ecb0fcfb616b09a79b903697a9c627cbe609d5bca90f1adde68cb3a
```

Quote (domain `CipherRamp Desk` / `1` / 97 / `0x00000000000000000000000000000000000d35c0`):

```
orderId      0xabab…ab (32 bytes of 0xab)
recipient    0x1111111111111111111111111111111111111111
checker      0x2222222222222222222222222222222222222222
token        0xbD875FBC6048461f703691793049Da082CeF9e78
payout       124200            zatoshi 20000
payTo        "utest1exampleaddressnotreal"
memo         "CR1:" + "ab" × 32
payByHeight  4771500           minConf 3
expiry       1797913447        drip 500000000000000
salt         0xcdcd…cd (32 bytes of 0xcd)
digest       0xdcf9d94b3900c0556f87fcb1ee954cda203f9142afdaa7288c9b0ed722e1b9fb
```

Signature by the secp256k1 key whose 32 bytes are all `0x01` (a public test value; never fund it), address
`0x1a642f0E3c3aF545E7AcBD38b07251B3990914F1`:

```
0x248e3e81db1e8c58bb611b0ec6c8bf75020450be2685cfe1ed90a4c7f86ef9c06238d6e4acef50c7dbec6bae126750986d031897debb6fc1293785e635b138731c
```

## Appendix B. What was checked for this design, and how

- npm registry metadata for `@fhevm/solidity`, `@fhevm/forge`, `@fhevm/sdk`, `@zama-fhe/sdk`,
  `@zama-fhe/relayer-sdk`, `@openzeppelin/confidential-contracts`, `encrypted-types` (dist-tags, dates, peers).
- `zama-ai/fhevm-foundry-template` `foundry.toml`, `soldeer.lock`, `remappings.txt` at `main`.
- Zama documentation: Foundry quickstart; "Contract addresses" (testnet and mainnet, core and apps); "Chains".
- Read-only RPC on chain 97 and 56 (`bsc-testnet-rpc.publicnode.com`, `bsc-rpc.publicnode.com`): `getVersion()` of
  the host contracts, HCU limit and allowlist, token metadata, ERC-1967 implementation, selectors in the
  implementation bytecode, gas price (0.1 gwei on 97), block time, `finalized` tag.
- Sourcify: exact match of the token implementation and the versions in its source paths.
- Relayer: `GET https://relayer.testnet.zama.org/v2/keyurl` → 200.
- zec-desk and Seam: both repositories at their heads (12 Nov 2026); zec-desk's Sepolia relay tip by `eth_call`.
- A scratch contract and tests for section 4: 9 unit tests (64 fuzz runs of the accounting check) and 1 fork test
  on chain 97, all passing, with the pins of section 13.

Not checked: real gas of `reserve` and `settle` on chain 97; user decryption of `locked` by a key that never sent a
transaction (expected to work: Stipend's merchant key did exactly that); `@zama-fhe/sdk` 3.10.0; the final `zwallet`
interface and its status strings; whether any current Zcash tool exports a per-output payment disclosure; reorg
depth statistics of the Zcash testnet; how lightwalletd orders txid bytes.

## Appendix C. Why the plan changes (section 1)

1. **Recipient ≠ checker, and a use for the money.** The track scores ZEC adoption, BNB Chain value, user
   experience and adoption potential; it has no privacy criterion. "A ZEC holder wants test dollars at a new
   address" reads as an exit from ZEC with nothing to do afterwards. "Fund or pay any BNB Chain address from
   shielded ZEC, gas included, amount hidden" covers the track's own words ("payments", "wallet funding"), and E6
   shows the funded wallet doing something. A browser-made key as the only possible recipient is also a security
   objection a judge can raise; letting the user name their own address answers it.
2. **Nullifier.** As written in the plan, the uniqueness rule is not enforceable (free salt) and the public
   cannot check any order. The keyed nullifier fixes the first and gives per-order openings for the second.
3. **Signed quote.** Without it a cheated taker has nothing to show. With it the remaining gap is stated exactly
   (the shielded payment itself), instead of a vague "trust the operator".
4. **Roles and rate limit.** A single operator key that can both create and release orders can drain the inventory
   in one block. Splitting it costs a few lines and turns the worst case into a bounded rate.
5. **Official token.** Our own token would make "value to BNB Chain" a claim about a token nobody else uses. The
   registered `cUSDCMock` is what other confidential apps on chain 97 use, and the host contracts' presence on
   chain 56 (section 13) gives the mainnet path a factual start and a factual gap.

Positioning against zec-desk, for the README: it is stronger on trust (proof instead of operator) and has two
directions and maker competition. CipherRamp is narrower on purpose: it runs on the post-NU8 testnet today, on BNB
Chain, needs no EVM wallet, no gas and no bidding round from the payer, shows the reserved payout before payment,
and can be triggered by a judge. It should present the proof-based settlement as the next step and credit
zec-desk and Seam for it, not compete with them on trustlessness.
