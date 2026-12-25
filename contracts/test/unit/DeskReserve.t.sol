// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {euint64, externalEuint64} from "encrypted-types/EncryptedTypes.sol";

import {ConfidentialDesk} from "../../src/ConfidentialDesk.sol";
import {DeskTestBase} from "./DeskTestBase.sol";

/// @notice T-C1, T-C2, T-C4 and the inventory half of T-C9.
contract DeskReserveTest is DeskTestBase {
    struct Args {
        bytes32 id;
        address recipient;
        address checker;
        uint48 expiry;
        uint96 drip;
        bytes32 quoteHash;
    }

    function setUp() public override {
        super.setUp();
        _deposit(400e6);
    }

    function _valid() internal view returns (Args memory) {
        return Args(_id(1), taker, checker, _expiry(), DRIP, QUOTE);
    }

    function _callReserve(address from, Args memory a, bytes4 err) internal {
        (externalEuint64 h, bytes memory p) = encryptUint64(10e6, address(desk), from);
        vm.prank(from);
        if (err != 0) vm.expectRevert(err);
        desk.reserve(a.id, a.recipient, a.checker, a.expiry, a.drip, a.quoteHash, h, p);
    }

    function _refused(Args memory a) internal {
        _callReserve(reserver, a, ConfidentialDesk.BadParams.selector);
        assertEq(desk.openOrders(), 0);
        // The base arguments are valid, so the refusal came from the one field that was changed.
        _callReserve(reserver, _valid(), 0);
        assertEq(desk.openOrders(), 1);
    }

    // -- T-C1: who, and which parameters ------------------------------------------------------------------------------

    function test_TC1_reserve_storesOrderAndEmits() public {
        (externalEuint64 h, bytes memory p) = encryptUint64(10e6, address(desk), reserver);
        uint48 expiry = _expiry();
        vm.expectEmit(address(desk));
        emit ConfidentialDesk.Reserved(_id(1), taker, checker, expiry, DRIP, QUOTE);
        vm.prank(reserver);
        desk.reserve(_id(1), taker, checker, expiry, DRIP, QUOTE, h, p);

        ConfidentialDesk.Order memory o = desk.getOrder(_id(1));
        assertEq(uint8(o.status), uint8(ConfidentialDesk.Status.Reserved));
        assertEq(o.recipient, taker);
        assertEq(o.checker, checker);
        assertEq(o.expiry, expiry);
        assertEq(o.drip, DRIP);
        assertEq(o.quoteHash, QUOTE);
        assertEq(_raw(o.paid), bytes32(0));
        assertEq(desk.openOrders(), 1);
        assertTrue(desk.inputUsed(externalEuint64.unwrap(h)));
    }

    function test_TC1_onlyReserver() public {
        address[4] memory others = [owner, settler, taker, outsider];
        for (uint256 i = 0; i < others.length; ++i) {
            _callReserve(others[i], _valid(), ConfidentialDesk.NotAuthorized.selector);
        }
    }

    function test_TC1_duplicateOrderId_inEveryState() public {
        _reserve(1, 10e6);
        _callReserve(reserver, _valid(), ConfidentialDesk.BadStatus.selector);
        _settle(1);
        _callReserve(reserver, _valid(), ConfidentialDesk.BadStatus.selector);

        _reserve(2, 10e6);
        vm.warp(block.timestamp + 31 minutes);
        _expire(2);
        Args memory a = _valid();
        a.id = _id(2);
        _callReserve(reserver, a, ConfidentialDesk.BadStatus.selector);
    }

    function test_TC1_badParams_paused() public {
        vm.prank(owner);
        desk.setPaused(true);
        _callReserve(reserver, _valid(), ConfidentialDesk.BadParams.selector);
    }

    function test_TC1_badParams_zeroOrderId() public {
        Args memory a = _valid();
        a.id = 0;
        _refused(a);
    }

    function test_TC1_badParams_zeroRecipient() public {
        Args memory a = _valid();
        a.recipient = address(0);
        _refused(a);
    }

    function test_TC1_badParams_zeroChecker() public {
        Args memory a = _valid();
        a.checker = address(0);
        _refused(a);
    }

    function test_TC1_badParams_recipientIsDesk() public {
        Args memory a = _valid();
        a.recipient = address(desk);
        _refused(a);
    }

    function test_TC1_badParams_recipientIsToken() public {
        Args memory a = _valid();
        a.recipient = address(token);
        _refused(a);
    }

    function test_TC1_badParams_checkerIsToken() public {
        Args memory a = _valid();
        a.checker = address(token);
        _refused(a);
    }

    function test_TC1_badParams_zeroQuoteHash() public {
        Args memory a = _valid();
        a.quoteHash = 0;
        _refused(a);
    }

    function test_TC1_badParams_expiryTooSoon_edge() public {
        Args memory a = _valid();
        a.expiry = uint48(block.timestamp + 10 minutes);
        _refused(a);
    }

    function test_TC1_expiry_firstAllowedSecond() public {
        Args memory a = _valid();
        a.expiry = uint48(block.timestamp + 10 minutes + 1);
        _callReserve(reserver, a, 0);
    }

    function test_TC1_expiry_lastAllowedSecond() public {
        Args memory a = _valid();
        a.expiry = uint48(block.timestamp + 2 hours);
        _callReserve(reserver, a, 0);
    }

    function test_TC1_badParams_expiryTooLate_edge() public {
        Args memory a = _valid();
        a.expiry = uint48(block.timestamp + 2 hours + 1);
        _refused(a);
    }

    function test_TC1_badParams_dripNeitherZeroNorGasDrip() public {
        Args memory a = _valid();
        a.drip = DRIP - 1;
        _callReserve(reserver, a, ConfidentialDesk.BadParams.selector);
        a.drip = DRIP + 1;
        _refused(a);
        a = _valid();
        a.id = _id(2);
        a.drip = 0;
        _callReserve(reserver, a, 0);
    }

    function test_TC1_badParams_tooManyOpenOrders() public {
        vm.prank(owner);
        desk.setLimits(MAX_ORDER, 2, DRIP, MAX_PER_HOUR);
        _reserve(11, 1e6);
        _reserve(12, 1e6);
        _callReserve(reserver, _valid(), ConfidentialDesk.BadParams.selector);
        _settle(11); // frees a slot
        _callReserve(reserver, _valid(), 0);
        _callReserve(reserver, Args(_id(13), taker, checker, _expiry(), 0, QUOTE), ConfidentialDesk.BadParams.selector);
        vm.warp(block.timestamp + 31 minutes);
        _expire(12); // so does this
        _callReserve(reserver, Args(_id(13), taker, checker, _expiry(), 0, QUOTE), 0);
    }

    // -- T-C2: all or nothing -----------------------------------------------------------------------------------------

    function _checkLock(uint64 freeBefore, uint64 maxOrder, uint64 payout) internal {
        vm.prank(owner);
        desk.setLimits(maxOrder, MAX_OPEN, DRIP, MAX_PER_HOUR);
        assertEq(_freeClear(), freeBefore);
        _reserve(1, payout);
        uint64 want = payout <= freeBefore && payout <= maxOrder ? payout : 0;
        assertEq(this.decryptAs(desk.getOrder(_id(1)).locked, address(desk), checkerKey), want, "locked");
        assertEq(this.decryptAs(desk.free(), address(desk), ownerKey), freeBefore - want, "free");
        assertEq(_bal(address(desk)), freeBefore, "reserving moves no token");
    }

    /// @dev Every boundary payout against a cap above, at, and below the free inventory.
    function test_TC2_lockAllOrNothing_boundaries() public {
        uint64 f = 400e6;
        uint64[4] memory caps = [uint64(500e6), f, 100e6, 0];
        for (uint256 c = 0; c < caps.length; ++c) {
            uint64 cap = caps[c];
            uint64[8] memory payouts = [0, 1, f - 1, f, f + 1, cap, cap + 1, type(uint64).max];
            for (uint256 i = 0; i < payouts.length; ++i) {
                uint256 snap = vm.snapshotState();
                _checkLock(f, cap, payouts[i]);
                vm.revertToState(snap);
            }
        }
    }

    function testFuzz_TC2_lockAllOrNothing(uint64 payout, uint64 cap, uint8 near) public {
        uint64 f = 400e6;
        if (near % 4 == 1) payout = uint64(bound(payout, 0, 2 * f));
        if (near % 4 == 2) payout = uint64(bound(payout, f - 2, f + 2));
        if (near % 4 == 3) {
            cap = uint64(bound(cap, 1, 2 * f));
            payout = uint64(bound(payout, cap - 1, uint256(cap) + 1));
        }
        _checkLock(f, cap, payout);
    }

    // -- T-C4: inputs -------------------------------------------------------------------------------------------------

    function test_TC4_inputHandleOnce_evenAfterZeroLock() public {
        (externalEuint64 h, bytes memory p) = encryptUint64(401e6, address(desk), reserver); // does not fit: locks 0
        vm.startPrank(reserver);
        desk.reserve(_id(1), taker, checker, _expiry(), 0, QUOTE, h, p);
        vm.expectRevert(ConfidentialDesk.InputAlreadyUsed.selector);
        desk.reserve(_id(2), taker, checker, _expiry(), 0, QUOTE, h, p);
        vm.stopPrank();
    }

    /// @dev InputVerifier.InvalidSigner(address): the proof is bound to (contract, user).
    bytes4 private constant INVALID_SIGNER = bytes4(keccak256("InvalidSigner(address)"));

    function test_TC4_proofOfAnotherSenderRefused() public {
        (externalEuint64 h, bytes memory p) = encryptUint64(5e6, address(desk), outsider);
        vm.prank(reserver);
        vm.expectPartialRevert(INVALID_SIGNER);
        desk.reserve(_id(1), taker, checker, _expiry(), 0, QUOTE, h, p);
        assertEq(desk.openOrders(), 0);

        // Same for the owner's two inputs.
        vm.startPrank(owner);
        vm.expectPartialRevert(INVALID_SIGNER);
        desk.deposit(h, p);
        vm.expectPartialRevert(INVALID_SIGNER);
        desk.withdraw(h, p);
        vm.stopPrank();
    }

    /// @dev `FHE.fromExternal` takes an empty proof for any handle the caller is allowed on. The reserver is allowed on
    ///      earlier locks, so this would lock a second order from the first one's handle.
    function test_TC4_emptyProofRefused() public {
        _reserve(1, 10e6);
        externalEuint64 old = externalEuint64.wrap(_raw(desk.getOrder(_id(1)).locked));
        vm.startPrank(reserver);
        vm.expectRevert(ConfidentialDesk.BadParams.selector);
        desk.reserve(_id(2), taker, checker, _expiry(), 0, QUOTE, old, "");
        vm.expectRevert(ConfidentialDesk.BadParams.selector);
        desk.reserve(_id(2), taker, checker, _expiry(), 0, QUOTE, externalEuint64.wrap(0), "");
        vm.stopPrank();

        externalEuint64 freeHandle = externalEuint64.wrap(_raw(desk.free()));
        vm.startPrank(owner);
        vm.expectRevert(ConfidentialDesk.BadParams.selector);
        desk.withdraw(freeHandle, "");
        vm.expectRevert(ConfidentialDesk.BadParams.selector);
        desk.deposit(freeHandle, "");
        vm.stopPrank();
    }

    // -- T-C9 (first half): one lock cannot use another's inventory ---------------------------------------------------

    function test_TC9_secondOrderCannotUseLockedInventory() public {
        _reserve(1, 300e6);
        _reserve(2, 100e6 + 1);
        _reserve(3, 100e6);
        assertEq(_locked(1), 300e6);
        assertEq(_locked(2), 0);
        assertEq(_locked(3), 100e6);
        assertEq(_freeClear(), 0);
    }
}
