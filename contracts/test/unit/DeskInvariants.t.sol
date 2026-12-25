// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {externalEuint64} from "encrypted-types/EncryptedTypes.sol";

import {ConfidentialDesk} from "../../src/ConfidentialDesk.sol";
import {DeskTestBase} from "./DeskTestBase.sol";

/// @notice Drives the desk with random calls of every role next to a plaintext model of what must happen.
/// @dev The test contract is its own handler: the FHEVM library allows one test contract per EVM. Amounts are never
///      bounded to what would succeed, because the ones that do not fit are the interesting case. Any difference from
///      the model reverts, and `fail_on_revert` is on.
contract DeskInvariantsTest is DeskTestBase {
    struct Model {
        uint64 locked;
        address recipient;
        uint48 expiry;
        ConfidentialDesk.Status status;
        bytes32 lockHandle;
    }

    uint256 internal orders;
    mapping(uint256 id => Model) internal model;
    uint64 internal free;
    uint64 internal totalSettledLocks;
    uint256 internal nullifiers;
    mapping(string => uint256) internal count;

    address[3] internal recipients;

    function setUp() public override {
        super.setUp();
        recipients = [taker, checker, outsider];
        vm.prank(owner);
        desk.setLimits(MAX_ORDER, 8, DRIP, 1000);

        bytes4[] memory s = new bytes4[](10);
        s[0] = this.deposit.selector;
        s[1] = this.withdraw.selector;
        s[2] = this.ownerSetters.selector;
        s[3] = this.reserve.selector;
        s[4] = this.reserveAgain.selector;
        s[5] = this.settle.selector;
        s[6] = this.expire.selector;
        s[7] = this.outsiderTries.selector;
        s[8] = this.warp.selector;
        s[9] = this.reserveForbidden.selector;
        targetContract(address(this));
        targetSelector(FuzzSelector(address(this), s));
    }

    // -- Owner --------------------------------------------------------------------------------------------------------

    function deposit(uint64 amount) external {
        amount = uint64(bound(amount, 0, 600e6));
        uint64 has = _bal(owner);
        bool paused = desk.paused();
        (externalEuint64 h, bytes memory p) = encryptUint64(amount, address(desk), owner);
        if (paused) vm.expectRevert(ConfidentialDesk.BadParams.selector);
        vm.prank(owner);
        desk.deposit(h, p);
        if (!paused && amount <= has) free += amount;
        ++count["deposit"];
    }

    function withdraw(uint64 amount, uint8 mode) external {
        // Mostly small, so that inventory remains; sometimes all of it, one too many, or anything at all.
        if (mode % 8 == 0) amount = free;
        else if (mode % 8 == 1) amount = free + 1;
        else if (mode % 8 != 2) amount = uint64(bound(amount, 0, free / 4));
        _withdraw(amount);
        if (amount <= free) free -= amount;
        ++count["withdraw"];
    }

    function ownerSetters(uint64 maxOrder, uint32 maxOpen, bool paused, uint8 which) external {
        vm.startPrank(owner);
        if (which % 4 == 0) {
            desk.setLimits(uint64(bound(maxOrder, 1e6, 600e6)), uint32(bound(maxOpen, 1, 8)), DRIP, 1000);
        } else if (which % 4 == 1) {
            desk.setPaused(paused && which > 200); // rarely, or little else happens
        } else if (which % 4 == 2) {
            desk.setRoles(reserver, settler, signer);
        } else {
            desk.withdrawGas(address(desk).balance / 2);
        }
        vm.stopPrank();
        ++count["setters"];
    }

    // -- Reserver -----------------------------------------------------------------------------------------------------

    function reserve(uint64 amount, uint8 who, uint16 ttl, bool wantsDrip) public {
        // Half of them small enough to fit; the rest often do not.
        amount = uint64(bound(amount, 0, who % 2 == 0 ? free / 3 : 400e6));
        uint256 id = orders + 1;
        address recipient = recipients[who % recipients.length];
        uint48 expiry = uint48(block.timestamp + bound(ttl, 10 minutes + 1, 2 hours));
        bool refused = desk.paused() || desk.openOrders() >= desk.maxOpenOrders();
        (externalEuint64 h, bytes memory p) = encryptUint64(amount, address(desk), reserver);
        if (refused) vm.expectRevert(ConfidentialDesk.BadParams.selector);
        vm.prank(reserver);
        desk.reserve(_id(id), recipient, checker, expiry, wantsDrip ? DRIP : 0, QUOTE, h, p);
        if (refused) return;
        uint64 lock = amount <= free && amount <= desk.maxOrder() ? amount : 0;
        free -= lock;
        orders = id;
        model[id] =
            Model(lock, recipient, expiry, ConfidentialDesk.Status.Reserved, _raw(desk.getOrder(_id(id)).locked));
        ++count[lock == 0 ? "reserve zero" : "reserve"];
    }

    /// @dev A second selector, so that reservations are twice as likely as other calls.
    function reserveAgain(uint64 amount, uint8 who, uint16 ttl) external {
        reserve(amount, who, ttl, true);
    }

    /// @dev The desk or the token as recipient, or the token as checker: always refused, whatever the state.
    function reserveForbidden(uint64 amount, uint8 which) external {
        amount = uint64(bound(amount, 0, 400e6));
        address recipient = which % 3 == 0 ? address(desk) : which % 3 == 1 ? address(token) : taker;
        address checker_ = which % 3 == 2 ? address(token) : checker;
        (externalEuint64 h, bytes memory p) = encryptUint64(amount, address(desk), reserver);
        vm.prank(reserver);
        vm.expectRevert(ConfidentialDesk.BadParams.selector);
        desk.reserve(_id(orders + 1), recipient, checker_, _expiry(), 0, QUOTE, h, p);
        _assertStatus(orders + 1, ConfidentialDesk.Status.None);
        ++count["forbidden"];
    }

    // -- Settler ------------------------------------------------------------------------------------------------------

    function settle(uint256 pick, bool reuseNullifier) external {
        if (orders == 0) return;
        uint256 id = bound(pick, 1, orders);
        Model storage m = model[id];
        bool reserved = m.status == ConfidentialDesk.Status.Reserved;
        reuseNullifier = reuseNullifier && nullifiers != 0;
        bytes32 n = _nullifier(reuseNullifier ? 1 : nullifiers + 1);
        if (!reserved) vm.expectRevert(ConfidentialDesk.BadStatus.selector);
        else if (reuseNullifier) vm.expectRevert(ConfidentialDesk.PaymentAlreadyUsed.selector);
        vm.prank(settler);
        desk.settle(_id(id), n);
        if (!reserved || reuseNullifier) return;
        ++nullifiers;
        m.status = ConfidentialDesk.Status.Settled;
        totalSettledLocks += m.locked;
        ++count["settle"];
    }

    function expire(uint256 pick, bool byOwner) external {
        if (orders == 0) return;
        uint256 id = bound(pick, 1, orders);
        Model storage m = model[id];
        bool reserved = m.status == ConfidentialDesk.Status.Reserved;
        bool early = block.timestamp <= m.expiry;
        if (!reserved) vm.expectRevert(ConfidentialDesk.BadStatus.selector);
        else if (early) vm.expectRevert(ConfidentialDesk.NotExpired.selector);
        vm.prank(byOwner ? owner : settler);
        desk.expire(_id(id));
        if (!reserved || early) return;
        m.status = ConfidentialDesk.Status.Expired;
        free += m.locked;
        ++count["expire"];
    }

    // -- Anyone else, and time ----------------------------------------------------------------------------------------

    function outsiderTries(uint256 pick, uint8 which) external {
        bytes32 id = _id(orders == 0 ? 1 : bound(pick, 1, orders));
        (externalEuint64 h, bytes memory p) = encryptUint64(1, address(desk), outsider);
        vm.startPrank(outsider);
        vm.expectRevert(ConfidentialDesk.NotAuthorized.selector);
        if (which % 5 == 0) desk.settle(id, "stolen");
        else if (which % 5 == 1) desk.expire(id);
        else if (which % 5 == 2) desk.withdraw(h, p);
        else if (which % 5 == 3) desk.reserve(_id(1e9), outsider, outsider, _expiry(), 0, QUOTE, h, p);
        else desk.setRoles(outsider, outsider, outsider);
        vm.stopPrank();
    }

    function warp(uint16 secs) external {
        vm.warp(block.timestamp + bound(secs, 1, 1 hours));
        ++count["warp"];
    }

    // -- Invariants, checked after every call ------------------------------------------------------------------------

    /// @notice T-I1: solvency with equality (I1), exact settlement (I4), and the open-order counter.
    function invariant_TI1_solventAndExact() public {
        uint64 locks;
        uint64 paid;
        uint32 open;
        for (uint256 id = 1; id <= orders; ++id) {
            ConfidentialDesk.Status st = _status(id);
            if (st == ConfidentialDesk.Status.Reserved) {
                locks += _locked(id);
                ++open;
            } else if (st == ConfidentialDesk.Status.Settled) {
                assertEq(_paid(id), _locked(id), "paid == locked");
                paid += _paid(id);
            }
        }
        assertEq(_bal(address(desk)), _freeClear() + locks, "balance == free + open locks");
        assertEq(_freeClear(), free, "free follows the model");
        assertEq(paid, totalSettledLocks, "all settled locks were paid");
        uint64 held;
        for (uint256 i = 0; i < recipients.length; ++i) {
            held += _bal(recipients[i]);
        }
        assertEq(held, paid, "and only those reached recipients");
        assertEq(desk.openOrders(), open, "open orders");
    }

    /// @notice T-I2: a reservation is binding (I2). Its terms and lock never change, it ends only as the model says, and
    ///         the desk always holds enough for it.
    function invariant_TI2_locksAreBinding() public {
        uint64 bal = _bal(address(desk));
        for (uint256 id = 1; id <= orders; ++id) {
            Model storage m = model[id];
            ConfidentialDesk.Order memory o = desk.getOrder(_id(id));
            assertEq(uint8(o.status), uint8(m.status), "status follows the model");
            assertEq(o.recipient, m.recipient);
            assertEq(o.expiry, m.expiry);
            assertEq(_raw(o.locked), m.lockHandle);
            assertEq(_locked(id), m.locked, "locked follows the model");
            if (m.status == ConfidentialDesk.Status.Reserved) assertGe(bal, m.locked, "desk can pay this lock");
        }
    }

    function afterInvariant() public {
        string[9] memory k =
            ["deposit", "withdraw", "setters", "reserve", "reserve zero", "settle", "expire", "warp", "forbidden"];
        for (uint256 i = 0; i < k.length; ++i) {
            emit log_named_uint(k[i], count[k[i]]);
        }
    }
}
