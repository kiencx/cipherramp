// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, ebool, euint64, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";

import {IERC7984Legacy} from "./interfaces/IERC7984Legacy.sol";

/// @title ConfidentialDesk
/// @notice Holds a maker's confidential dollar inventory and releases it against shielded ZEC payments that the maker's
///         own watcher observes on Zcash. A reservation locks an encrypted amount for one recipient before that person
///         pays; from then until `expiry` the lock can only go to the recipient.
/// @dev Specification: docs/DESIGN.md section 4.
///
///      TRUST. Nothing here can tell that ZEC arrived: `settle` trusts the settler role. The contract guarantees that
///      a lock is exact or zero, that it cannot be taken back before `expiry`, that an order settles at most once, that
///      a payment commitment is used at most once, and that a stolen settler key can settle at most `maxSettlesPerHour`
///      orders per clock hour (so up to twice that around the turn of an hour) until the owner replaces it with
///      `setRoles`. Pausing does not stop `settle`. The token can refuse a transfer (pause, deny list): `settle` then
///      reverts, and the order stays `Reserved` until it is settled later or expires.
///
///      CONFIDENTIALITY. No event, revert reason or branch depends on an encrypted value. A lock that did not fit is an
///      encrypted 0, which the recipient, the checker and the reserver can decrypt. The owner has no access to a lock's
///      handle, but decrypts `_free` after every change and so learns each lock by subtraction. The owner is the maker:
///      amounts are hidden from the public, not from the maker.
///
///      HANDLE ORDER. An FHE result handle is a function of the operation and its operand handles, whoever computes it.
///      The token computes `add(balance, moved)`. The desk always puts the moved or locked amount first, so its
///      bookkeeping never shares a handle, and with it an access list, with a token balance. This keeps the access lists
///      apart; it hides nothing from the owner, who can work out what the desk holds, and can even recompute the handle
///      of the desk's first balance from 0 and the receipt of the first deposit, which the token lets the owner use.
contract ConfidentialDesk is ZamaBscConfig {
    enum Status {
        None,
        Reserved,
        Settled,
        Expired
    }

    struct Order {
        Status status;
        address recipient; // receives the tokens and the gas
        address checker; // may decrypt `locked` and `paid`; may equal `recipient`
        uint48 expiry; // unix time after which the maker may reclaim the lock
        uint96 drip; // 0, or `gasDrip` as it was at reservation
        bytes32 quoteHash; // EIP-712 digest of the signed quote; salted, so it cannot be guessed
        euint64 locked; // the full quoted payout, or 0
        euint64 paid; // the token's receipt; zero handle until settled
    }

    uint256 private constant MIN_LOCK = 10 minutes;
    uint256 private constant MAX_LOCK = 2 hours;
    /// @dev Enough for a plain account or a small `receive`; too little for a recipient to do harm with. The EVM adds its
    ///      2,300 stipend, so the recipient sees 12,300.
    uint256 private constant DRIP_CALL_GAS = 10_000;

    IERC7984Legacy public immutable token;
    address public immutable owner;
    address public reserver;
    address public settler;
    /// @notice Key that signs quotes. Not used by the contract; published so that a quote can be checked against chain state.
    address public quoteSigner;
    uint64 public maxOrder;
    uint32 public maxOpenOrders;
    uint32 public openOrders;
    uint96 public gasDrip;
    uint32 public maxSettlesPerHour;
    uint32 private _settleHour;
    uint32 private _settlesThisHour;
    bool public paused;
    bytes32 public immutable DOMAIN_SEPARATOR;

    euint64 private _free;
    mapping(bytes32 orderId => Order) private _orders;
    mapping(bytes32 nullifier => bool) public paymentUsed;
    mapping(bytes32 handle => bool) public inputUsed;

    uint256 private _lock = 1;

    event Reserved(
        bytes32 indexed orderId,
        address indexed recipient,
        address indexed checker,
        uint48 expiry,
        uint96 drip,
        bytes32 quoteHash
    );
    event Settled(bytes32 indexed orderId, bytes32 nullifier);
    event Expired(bytes32 indexed orderId);
    event DripFailed(bytes32 indexed orderId);
    event Deposited();
    event Withdrawn();
    event RolesSet(address reserver, address settler, address quoteSigner);
    event LimitsSet(uint64 maxOrder, uint32 maxOpenOrders, uint96 gasDrip, uint32 maxSettlesPerHour);
    event PausedSet(bool paused);

    error NotAuthorized();
    error BadStatus();
    error BadParams();
    error PaymentAlreadyUsed();
    error InputAlreadyUsed();
    error NotExpired();
    error RateLimited();
    error Reentrancy();

    modifier nonReentrant() {
        if (_lock != 1) revert Reentrancy();
        _lock = 2;
        _;
        _lock = 1;
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotAuthorized();
        _;
    }

    /// @notice The deployer becomes the owner, for good. Roles and limits are set here so that the desk is never live
    ///         without them; the same rules apply as in `setRoles` and `setLimits`.
    constructor(
        IERC7984Legacy token_,
        address reserver_,
        address settler_,
        address quoteSigner_,
        uint64 maxOrder_,
        uint32 maxOpenOrders_,
        uint96 gasDrip_,
        uint32 maxSettlesPerHour_
    ) {
        if (address(token_) == address(0)) revert BadParams();
        token = token_;
        owner = msg.sender;
        DOMAIN_SEPARATOR = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("CipherRamp Desk"),
                keccak256("1"),
                block.chainid,
                address(this)
            )
        );
        _setRoles(reserver_, settler_, quoteSigner_);
        _setLimits(maxOrder_, maxOpenOrders_, gasDrip_, maxSettlesPerHour_);
        _storeFree(FHE.asEuint64(0));
    }

    /// @notice Anyone may add gas for drips.
    receive() external payable {}

    // -- Views ----------------------------------------------------------------------------------------------------

    /// @notice Handle of the unreserved inventory. Only the owner can decrypt it.
    function free() external view returns (euint64) {
        return _free;
    }

    function getOrder(bytes32 orderId) external view returns (Order memory) {
        return _orders[orderId];
    }

    // -- Owner ----------------------------------------------------------------------------------------------------

    /// @notice Moves inventory from the owner to the desk. The owner must have made the desk an operator on the token.
    /// @dev Credits what the token says it moved (0 if the owner is short), never what was asked for.
    function deposit(externalEuint64 amount, bytes calldata inputProof) external nonReentrant onlyOwner {
        if (paused) revert BadParams();
        euint64 amt = _verifiedInput(amount, inputProof);
        FHE.allowTransient(amt, address(token));
        euint64 moved = token.confidentialTransferFrom(msg.sender, address(this), amt);
        _storeFree(FHE.add(moved, _free)); // receipt first: see HANDLE ORDER
        emit Deposited();
    }

    /// @notice Takes unreserved inventory back: all of `amount`, or 0 if that much is not free.
    function withdraw(externalEuint64 amount, bytes calldata inputProof) external nonReentrant onlyOwner {
        euint64 amt = _verifiedInput(amount, inputProof);
        euint64 w = FHE.select(FHE.le(amt, _free), amt, FHE.asEuint64(0));
        _storeFree(FHE.sub(_free, w));
        FHE.allowTransient(w, address(token));
        token.confidentialTransfer(msg.sender, w);
        emit Withdrawn();
    }

    /// @notice Takes gas back. Drips are not set aside: whatever leaves here is missing for the drips of open orders, which
    ///         then settle with `DripFailed`.
    function withdrawGas(uint256 weiAmount) external nonReentrant onlyOwner {
        (bool sent,) = msg.sender.call{value: weiAmount}("");
        if (!sent) revert BadParams();
    }

    function setRoles(address reserver_, address settler_, address quoteSigner_) external nonReentrant onlyOwner {
        _setRoles(reserver_, settler_, quoteSigner_);
    }

    function setLimits(uint64 maxOrder_, uint32 maxOpenOrders_, uint96 gasDrip_, uint32 maxSettlesPerHour_)
        external
        nonReentrant
        onlyOwner
    {
        _setLimits(maxOrder_, maxOpenOrders_, gasDrip_, maxSettlesPerHour_);
    }

    /// @notice Blocks new reservations and deposits. Open orders can still be settled or expired, by a stolen settler key
    ///         too: only `setRoles` stops that.
    function setPaused(bool paused_) external nonReentrant onlyOwner {
        paused = paused_;
        emit PausedSet(paused_);
    }

    // -- Reserver -------------------------------------------------------------------------------------------------

    /// @notice Locks an encrypted payout for `recipient`. The lock is the full amount, or 0 when the amount is above the
    ///         free inventory or `maxOrder`. The transaction looks the same either way: the recipient or the checker
    ///         must decrypt `locked` before anything is paid.
    function reserve(
        bytes32 orderId,
        address recipient,
        address checker,
        uint48 expiry,
        uint96 drip,
        bytes32 quoteHash,
        externalEuint64 amount,
        bytes calldata inputProof
    ) external nonReentrant {
        if (msg.sender != reserver) revert NotAuthorized();
        if (
            paused || orderId == 0 || recipient == address(0) || checker == address(0) || quoteHash == 0
                // tokens settled to the desk or the token would be lost; a token as checker would give it, and whoever
                // it lets decrypt, lasting access to the lock
                || recipient == address(this) || recipient == address(token) || checker == address(token)
                || expiry <= block.timestamp + MIN_LOCK || expiry > block.timestamp + MAX_LOCK
                || (drip != 0 && drip != gasDrip) || openOrders >= maxOpenOrders
        ) {
            revert BadParams();
        }
        Order storage o = _orders[orderId];
        if (o.status != Status.None) revert BadStatus();

        // A repeated handle would show the public that two orders have the same amount.
        bytes32 handle = externalEuint64.unwrap(amount);
        if (inputUsed[handle]) revert InputAlreadyUsed();
        inputUsed[handle] = true;

        euint64 amt = _verifiedInput(amount, inputProof);
        ebool fits = FHE.and(FHE.le(amt, _free), FHE.le(amt, maxOrder));
        euint64 locked = FHE.select(fits, amt, FHE.asEuint64(0));
        _storeFree(FHE.sub(_free, locked));

        FHE.allowThis(locked);
        FHE.allow(locked, checker);
        FHE.allow(locked, recipient);
        FHE.allow(locked, msg.sender);

        o.status = Status.Reserved;
        o.recipient = recipient;
        o.checker = checker;
        o.expiry = expiry;
        o.drip = drip;
        o.quoteHash = quoteHash;
        o.locked = locked;
        ++openOrders;
        emit Reserved(orderId, recipient, checker, expiry, drip, quoteHash);
    }

    // -- Settler --------------------------------------------------------------------------------------------------

    /// @notice Releases a lock to its recipient, once, against a payment commitment that is used once.
    /// @dev No time check: while an order is `Reserved`, a late but honest operator can still pay it. A lock of 0 moves
    ///      0 and does not revert, because the contract cannot know; the watcher must not settle such an order.
    function settle(bytes32 orderId, bytes32 nullifier) external nonReentrant {
        if (msg.sender != settler) revert NotAuthorized();
        Order storage o = _orders[orderId];
        if (o.status != Status.Reserved) revert BadStatus();
        if (nullifier == 0) revert BadParams();
        if (paymentUsed[nullifier]) revert PaymentAlreadyUsed();
        _countSettlement();

        paymentUsed[nullifier] = true;
        o.status = Status.Settled;
        --openOrders;

        address recipient = o.recipient;
        FHE.allowTransient(o.locked, address(token));
        euint64 paid = token.confidentialTransfer(recipient, o.locked);
        o.paid = paid;
        FHE.allowThis(paid);
        FHE.allow(paid, o.checker);
        FHE.allow(paid, msg.sender);
        emit Settled(orderId, nullifier);

        uint256 drip = o.drip;
        if (drip != 0) {
            bool sent;
            if (address(this).balance >= drip) (sent,) = recipient.call{value: drip, gas: DRIP_CALL_GAS}("");
            if (!sent) emit DripFailed(orderId);
        }
    }

    /// @notice Returns an unpaid lock to the free inventory, only after `expiry`.
    /// @dev Not permissionless: a stranger could otherwise cancel an order whose payment is still confirming.
    function expire(bytes32 orderId) external nonReentrant {
        if (msg.sender != settler && msg.sender != owner) revert NotAuthorized();
        Order storage o = _orders[orderId];
        if (o.status != Status.Reserved) revert BadStatus();
        if (block.timestamp <= o.expiry) revert NotExpired();
        o.status = Status.Expired;
        --openOrders;
        _storeFree(FHE.add(o.locked, _free)); // lock first: see HANDLE ORDER
        emit Expired(orderId);
    }

    // -- Internal -------------------------------------------------------------------------------------------------

    /// @dev `FHE.fromExternal` accepts an EMPTY proof for any existing handle the caller is allowed on. Here every input
    ///      must be a fresh ciphertext whose proof is bound to (desk, msg.sender), so an empty proof is refused.
    function _verifiedInput(externalEuint64 amount, bytes calldata inputProof) private returns (euint64) {
        if (inputProof.length == 0) revert BadParams();
        return FHE.fromExternal(amount, inputProof);
    }

    function _storeFree(euint64 value) private {
        _free = value;
        FHE.allowThis(value);
        FHE.allow(value, owner);
    }

    function _countSettlement() private {
        uint32 hour = uint32(block.timestamp / 1 hours);
        uint32 used = hour == _settleHour ? _settlesThisHour : 0;
        if (used >= maxSettlesPerHour) revert RateLimited();
        _settleHour = hour;
        _settlesThisHour = used + 1;
    }

    function _setRoles(address reserver_, address settler_, address quoteSigner_) private {
        reserver = reserver_;
        settler = settler_;
        quoteSigner = quoteSigner_;
        emit RolesSet(reserver_, settler_, quoteSigner_);
    }

    function _setLimits(uint64 maxOrder_, uint32 maxOpenOrders_, uint96 gasDrip_, uint32 maxSettlesPerHour_) private {
        if (maxSettlesPerHour_ == 0) revert BadParams();
        maxOrder = maxOrder_;
        maxOpenOrders = maxOpenOrders_;
        gasDrip = gasDrip_;
        maxSettlesPerHour = maxSettlesPerHour_;
        emit LimitsSet(maxOrder_, maxOpenOrders_, gasDrip_, maxSettlesPerHour_);
    }
}
