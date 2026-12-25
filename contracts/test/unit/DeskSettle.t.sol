// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {Vm} from "forge-std/Vm.sol";
import {externalEuint64} from "encrypted-types/EncryptedTypes.sol";

import {ConfidentialDesk} from "../../src/ConfidentialDesk.sol";
import {IERC7984Legacy} from "../../src/interfaces/IERC7984Legacy.sol";
import {
    CountingWallet,
    GasBurner,
    GasMeter,
    GreedyOwner,
    HungryWallet,
    Reenterer,
    Rejector,
    StateProbe
} from "../mocks/Recipients.sol";
import {DeskTestBase} from "./DeskTestBase.sol";

/// @notice T-C5 to T-C8, T-C10 to T-C12 and T-C17, plus reentrancy through a hostile token and the order of effects.
contract DeskSettleTest is DeskTestBase {
    function setUp() public override {
        super.setUp();
        _deposit(400e6);
    }

    // -- T-C5 ---------------------------------------------------------------------------------------------------------

    function test_TC5_settle_paysExactlyTheLock() public {
        _reserve(1, 120e6);
        vm.expectEmit(address(desk));
        emit ConfidentialDesk.Settled(_id(1), _nullifier(1));
        _settle(1);
        _assertStatus(1, ConfidentialDesk.Status.Settled);
        assertEq(this.decryptAs(token.confidentialBalanceOf(taker), address(token), takerKey), 120e6);
        assertEq(_paid(1), 120e6);
        assertEq(_locked(1), 120e6);
        assertEq(_bal(checker), 0);
        assertEq(_bal(address(desk)), 280e6);
        assertEq(_freeClear(), 280e6);
        assertEq(desk.openOrders(), 0);
        assertTrue(desk.paymentUsed(_nullifier(1)));
    }

    function test_TC5_onlySettler() public {
        _reserve(1, 120e6);
        address[4] memory others = [owner, reserver, taker, outsider];
        for (uint256 i = 0; i < others.length; ++i) {
            vm.prank(others[i]);
            vm.expectRevert(ConfidentialDesk.NotAuthorized.selector);
            desk.settle(_id(1), _nullifier(1));
        }
    }

    function test_TC5_onlyReserved_andOnce() public {
        vm.startPrank(settler);
        vm.expectRevert(ConfidentialDesk.BadStatus.selector);
        desk.settle(_id(1), _nullifier(1)); // never reserved
        vm.stopPrank();
        _reserve(1, 120e6);
        _settle(1);
        vm.prank(settler);
        vm.expectRevert(ConfidentialDesk.BadStatus.selector);
        desk.settle(_id(1), keccak256("another payment"));
        assertEq(_bal(taker), 120e6);
    }

    function test_TC5_zeroNullifier() public {
        _reserve(1, 120e6);
        vm.prank(settler);
        vm.expectRevert(ConfidentialDesk.BadParams.selector);
        desk.settle(_id(1), 0);
    }

    // -- T-C6 ---------------------------------------------------------------------------------------------------------

    function test_TC6_nullifierOnce() public {
        _reserve(1, 10e6);
        _reserve(2, 10e6);
        vm.startPrank(settler);
        desk.settle(_id(1), "one payment");
        vm.expectRevert(ConfidentialDesk.PaymentAlreadyUsed.selector);
        desk.settle(_id(2), "one payment");
        desk.settle(_id(2), "a second payment");
        vm.stopPrank();
    }

    // -- T-C7, T-C8 ---------------------------------------------------------------------------------------------------

    function test_TC7_lateSettleWhileReserved() public {
        _reserve(1, 10e6);
        vm.warp(block.timestamp + 30 days);
        _settle(1);
        assertEq(_bal(taker), 10e6);
    }

    function test_TC7_noSettleAfterExpire() public {
        _reserve(1, 10e6);
        vm.warp(block.timestamp + 31 minutes);
        _expire(1);
        vm.prank(settler);
        vm.expectRevert(ConfidentialDesk.BadStatus.selector);
        desk.settle(_id(1), _nullifier(1));
        assertFalse(desk.paymentUsed(_nullifier(1)));
    }

    function test_TC8_expire_returnsLock() public {
        _reserve(1, 120e6);
        _reserve(2, 30e6);
        assertEq(_freeClear(), 250e6);
        uint48 expiry = desk.getOrder(_id(1)).expiry;
        vm.warp(expiry); // still held at the deadline itself
        vm.prank(settler);
        vm.expectRevert(ConfidentialDesk.NotExpired.selector);
        desk.expire(_id(1));
        vm.warp(uint256(expiry) + 1);
        vm.expectEmit(address(desk));
        emit ConfidentialDesk.Expired(_id(1));
        _expire(1);
        _assertStatus(1, ConfidentialDesk.Status.Expired);
        assertEq(this.decryptAs(desk.free(), address(desk), ownerKey), 370e6);
        assertEq(desk.openOrders(), 1);
        vm.prank(owner); // the owner may do it too
        desk.expire(_id(2));
        assertEq(_freeClear(), 400e6);
        // The returned inventory is usable again.
        _reserve(3, 400e6);
        assertEq(_locked(3), 400e6);
    }

    /// @dev I2 for the one who would gain from breaking it: the maker cannot take a lock back early.
    function test_TC8_ownerCannotExpireEarly() public {
        _reserve(1, 120e6);
        uint48 expiry = desk.getOrder(_id(1)).expiry;
        uint256[3] memory times = [block.timestamp, uint256(expiry) - 1, expiry];
        for (uint256 i = 0; i < times.length; ++i) {
            vm.warp(times[i]);
            vm.prank(owner);
            vm.expectRevert(ConfidentialDesk.NotExpired.selector);
            desk.expire(_id(1));
        }
        _assertStatus(1, ConfidentialDesk.Status.Reserved);
        assertEq(_freeClear(), 280e6);
        vm.warp(uint256(expiry) + 1);
        vm.prank(owner);
        desk.expire(_id(1));
        assertEq(_freeClear(), 400e6);
    }

    function test_TC8_expire_authorization() public {
        _reserve(1, 10e6);
        vm.warp(block.timestamp + 31 minutes);
        address[4] memory others = [reserver, taker, checker, outsider];
        for (uint256 i = 0; i < others.length; ++i) {
            vm.prank(others[i]);
            vm.expectRevert(ConfidentialDesk.NotAuthorized.selector);
            desk.expire(_id(1));
        }
    }

    function test_TC8_expire_onlyReserved_andOnce() public {
        vm.startPrank(settler);
        vm.expectRevert(ConfidentialDesk.BadStatus.selector);
        desk.expire(_id(1));
        vm.stopPrank();
        _reserve(1, 10e6);
        _reserve(2, 10e6);
        _settle(2);
        vm.warp(block.timestamp + 31 minutes);
        _expire(1);
        for (uint256 id = 1; id <= 2; ++id) {
            vm.prank(settler);
            vm.expectRevert(ConfidentialDesk.BadStatus.selector);
            desk.expire(_id(id));
        }
        assertEq(_freeClear(), 390e6);
    }

    // -- T-C10 --------------------------------------------------------------------------------------------------------

    function test_TC10_zeroLockSettlesToNothing() public {
        _reserve(1, 400e6 + 1);
        assertEq(this.decryptAs(desk.getOrder(_id(1)).locked, address(desk), checkerKey), 0);
        _settle(1);
        assertEq(_paid(1), 0);
        assertEq(_bal(taker), 0);
        assertEq(_bal(address(desk)), 400e6);
        assertEq(_freeClear(), 400e6);
    }

    // -- T-C11 --------------------------------------------------------------------------------------------------------

    function test_TC11_drip_paidOnceWhenAsked() public {
        _reserve(1, taker, checker, DRIP, 10e6);
        _reserve(2, outsider, checker, 0, 10e6);
        _settle(1);
        _settle(2);
        assertEq(taker.balance, DRIP);
        assertEq(outsider.balance, 0);
        assertEq(checker.balance, 0);
        assertEq(address(desk).balance, 1 ether - DRIP);
    }

    function _settleExpectingDripFailure(address recipient) internal {
        _reserve(1, recipient, checker, DRIP, 10e6);
        vm.expectEmit(address(desk));
        emit ConfidentialDesk.DripFailed(_id(1));
        _settle(1);
        _assertStatus(1, ConfidentialDesk.Status.Settled);
        assertEq(_bal(recipient), 10e6);
        assertEq(recipient.balance, 0);
    }

    function test_TC11_drip_deskHasNotEnoughGas() public {
        vm.deal(address(desk), DRIP - 1);
        _settleExpectingDripFailure(taker);
    }

    function test_TC11_drip_exactlyEnoughGas() public {
        vm.deal(address(desk), DRIP);
        _reserve(1, taker, checker, DRIP, 10e6);
        _settle(1);
        assertEq(taker.balance, DRIP);
    }

    function test_TC11_drip_recipientReverts() public {
        _settleExpectingDripFailure(address(new Rejector()));
    }

    function test_TC11_drip_recipientCannotBurnTheSettlersGas() public {
        address burner = address(new GasBurner());
        _reserve(1, taker, checker, 0, 10e6);
        _reserve(2, burner, checker, DRIP, 10e6);
        vm.prank(settler);
        desk.settle{gas: 5_000_000}(_id(2), _nullifier(2));
        _assertStatus(2, ConfidentialDesk.Status.Settled);
        assertEq(burner.balance, 0);
        assertEq(_bal(burner), 10e6);
    }

    /// @dev Would a burner get the default 63/64 of the gas, the settlement would cost millions.
    function test_TC11_drip_gasIsCapped() public {
        address burner = address(new GasBurner());
        _reserve(1, burner, checker, DRIP, 10e6);
        vm.prank(settler);
        uint256 before = gasleft();
        desk.settle{gas: 20_000_000}(_id(1), _nullifier(1));
        assertLt(before - gasleft(), 5_000_000);
    }

    /// @dev Pins the 10,000 gas of the specification; the EVM adds a stipend of 2,300 to a call with value.
    function test_TC11_drip_gasCapIsExactly10000() public {
        address meter = address(new GasMeter());
        _reserve(1, meter, checker, DRIP, 10e6);
        vm.recordLogs();
        _settle(1);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        uint256 seen;
        for (uint256 i = 0; i < logs.length; ++i) {
            if (logs[i].emitter == meter) seen = abi.decode(logs[i].data, (uint256));
        }
        assertLe(seen, 12_300);
        assertGt(seen, 12_200); // a few dozen are gone before the contract can look
        assertEq(meter.balance, DRIP);
    }

    function test_TC11_drip_smallReceivePasses() public {
        CountingWallet w = new CountingWallet();
        _reserve(1, address(w), checker, DRIP, 10e6);
        _settle(1);
        assertEq(w.received(), 2);
        assertEq(address(w).balance, DRIP);
    }

    function test_TC11_drip_receiveAboveTheCapFails() public {
        _settleExpectingDripFailure(address(new HungryWallet()));
    }

    /// @dev Drips are not set aside: the owner can take the float while orders that were promised one are open.
    function test_TC11_drip_floatWithdrawnMeanwhile() public {
        _reserve(1, taker, checker, DRIP, 10e6);
        vm.prank(owner);
        desk.withdrawGas(1 ether);
        vm.expectEmit(address(desk));
        emit ConfidentialDesk.DripFailed(_id(1));
        _settle(1);
        assertEq(_bal(taker), 10e6);
        assertEq(taker.balance, 0);
    }

    function _reenter(Reenterer.Target target) internal {
        Reenterer r = new Reenterer(desk, target);
        _reserve(1, address(r), checker, DRIP, 10e6);
        _reserve(2, taker, checker, 0, 20e6);
        vm.expectEmit(address(r));
        emit Reenterer.ReentryResult(false, ConfidentialDesk.Reentrancy.selector);
        _settle(1);
        _assertStatus(1, ConfidentialDesk.Status.Settled);
        _assertStatus(2, ConfidentialDesk.Status.Reserved);
        _assertStatus(3, ConfidentialDesk.Status.None);
        assertEq(_bal(address(r)), 10e6);
        assertEq(address(r).balance, DRIP);
        assertEq(_bal(address(desk)), 390e6);
        assertEq(_freeClear(), 370e6);
        assertEq(desk.openOrders(), 1);
    }

    function test_TC11_reentry_settle() public {
        _reenter(Reenterer.Target.Settle);
    }

    function test_TC11_reentry_expire() public {
        _reenter(Reenterer.Target.Expire);
    }

    function test_TC11_reentry_reserve() public {
        _reenter(Reenterer.Target.Reserve);
    }

    // -- Reentrancy with full gas, through a hostile token that also holds the settler role ---------------------------

    function _assertCallbackBlocked() internal view {
        assertEq(token.hookCalls(), 1, "the token did call back");
        assertFalse(token.hookCallSucceeded());
        assertEq(bytes4(token.hookCallReturn()), ConfidentialDesk.Reentrancy.selector);
    }

    function _tokenBecomesSettler() internal {
        vm.prank(owner);
        desk.setRoles(reserver, address(token), signer);
    }

    /// @dev Every state-changing function, called back in the middle of `withdraw`.
    function test_reentry_everyFunctionIsLocked() public {
        _reserve(1, 10e6);
        _tokenBecomesSettler();
        bytes[] memory calls = new bytes[](9);
        externalEuint64 h = externalEuint64.wrap("h");
        calls[0] = abi.encodeCall(ConfidentialDesk.settle, (_id(1), "n"));
        calls[1] = abi.encodeCall(ConfidentialDesk.expire, (_id(1)));
        calls[2] = abi.encodeCall(ConfidentialDesk.deposit, (h, "p"));
        calls[3] = abi.encodeCall(ConfidentialDesk.withdraw, (h, "p"));
        calls[4] = abi.encodeCall(ConfidentialDesk.withdrawGas, (1));
        calls[5] = abi.encodeCall(ConfidentialDesk.setRoles, (taker, taker, taker));
        calls[6] = abi.encodeCall(ConfidentialDesk.setLimits, (1, 1, 1, 1));
        calls[7] = abi.encodeCall(ConfidentialDesk.setPaused, (true));
        calls[8] = abi.encodeCall(ConfidentialDesk.reserve, (_id(9), taker, taker, _expiry(), 0, QUOTE, h, "p"));
        for (uint256 i = 0; i < calls.length; ++i) {
            uint256 snap = vm.snapshotState();
            token.setCallBack(address(desk), address(desk), calls[i]);
            _withdraw(1e6);
            _assertCallbackBlocked();
            _assertStatus(1, ConfidentialDesk.Status.Reserved);
            vm.revertToState(snap);
        }
    }

    function test_reentry_duringDeposit() public {
        _reserve(1, 10e6);
        _tokenBecomesSettler();
        token.setCallBack(address(desk), address(desk), abi.encodeCall(ConfidentialDesk.settle, (_id(1), "n")));
        _deposit(5e6);
        _assertCallbackBlocked();
        assertEq(_bal(address(desk)), 405e6);
    }

    function test_reentry_duringSettle_doubleSettle() public {
        _reserve(1, 10e6);
        _reserve(2, 20e6);
        _tokenBecomesSettler();
        token.setCallBack(address(desk), address(desk), abi.encodeCall(ConfidentialDesk.settle, (_id(2), "n2")));
        vm.prank(address(token));
        desk.settle(_id(1), "n1");
        _assertCallbackBlocked();
        assertEq(_bal(taker), 10e6);
        _assertStatus(2, ConfidentialDesk.Status.Reserved);
    }

    function test_reentry_withdrawGas() public {
        GreedyOwner o = new GreedyOwner();
        desk = _newDesk(address(o));
        o.setDesk(desk);
        vm.deal(address(desk), 1 ether);
        o.exec(abi.encodeCall(ConfidentialDesk.withdrawGas, (0.25 ether)));
        assertTrue(o.reentered());
        assertEq(o.selector(), ConfidentialDesk.Reentrancy.selector);
        assertEq(address(o).balance, 0.25 ether);
    }

    // -- Effects before interactions ----------------------------------------------------------------------------------

    function test_effectsBeforeTransfer_settle() public {
        _reserve(1, 10e6);
        _reserve(2, 10e6);
        StateProbe probe = new StateProbe(desk);
        token.setCallBack(address(desk), address(probe), abi.encodeCall(StateProbe.observe, (_id(1), _nullifier(1))));
        _settle(1);
        assertTrue(token.hookCallSucceeded());
        assertEq(uint8(probe.status()), uint8(ConfidentialDesk.Status.Settled));
        assertTrue(probe.used());
        assertEq(probe.openOrders(), 1);
    }

    function test_effectsBeforeTransfer_withdraw() public {
        StateProbe probe = new StateProbe(desk);
        bytes32 before = _raw(desk.free());
        token.setCallBack(address(desk), address(probe), abi.encodeCall(StateProbe.observe, (_id(1), _nullifier(1))));
        _withdraw(1e6);
        assertTrue(token.hookCallSucceeded());
        assertTrue(probe.freeHandle() != before);
        assertEq(probe.freeHandle(), _raw(desk.free()));
    }

    // -- T-C12 --------------------------------------------------------------------------------------------------------

    function _fillHour(uint256 firstId) internal {
        for (uint256 i = 0; i < 3; ++i) {
            _settle(firstId + i);
        }
        vm.prank(settler);
        vm.expectRevert(ConfidentialDesk.RateLimited.selector);
        desk.settle(_id(firstId + 3), _nullifier(firstId + 3));
    }

    /// @dev The window is a clock hour, so twice the limit can settle within two seconds. DESIGN 10.6 counts on this.
    function test_TC12_twiceTheLimitAroundTheHour() public {
        vm.prank(owner);
        desk.setLimits(MAX_ORDER, MAX_OPEN, DRIP, 3);
        for (uint256 i = 1; i <= 8; ++i) {
            _reserve(i, 1e6);
        }
        vm.warp(T0 + 1 hours - 1);
        _fillHour(1);
        vm.warp(T0 + 1 hours);
        _fillHour(4);
        assertEq(_bal(taker), 6e6);
    }

    /// @dev What stops a stolen settler key: not the pause, only a new settler.
    function test_TC13_pauseDoesNotStopTheSettler_setRolesDoes() public {
        _reserve(1, 1e6);
        _reserve(2, 1e6);
        vm.prank(owner);
        desk.setPaused(true);
        _settle(1);
        vm.prank(owner);
        desk.setRoles(reserver, outsider, signer);
        vm.prank(settler);
        vm.expectRevert(ConfidentialDesk.NotAuthorized.selector);
        desk.settle(_id(2), _nullifier(2));
    }

    function test_TC12_rateLimit() public {
        vm.prank(owner);
        desk.setLimits(MAX_ORDER, MAX_OPEN, DRIP, 3);
        for (uint256 i = 1; i <= 8; ++i) {
            _reserve(i, 1e6);
        }
        _fillHour(1);
        assertFalse(desk.paymentUsed(_nullifier(4)));
        vm.warp(T0 + 1 hours - 1); // same hour
        vm.prank(settler);
        vm.expectRevert(ConfidentialDesk.RateLimited.selector);
        desk.settle(_id(4), _nullifier(4));
        vm.warp(T0 + 1 hours); // the next one: a full allowance again, and no more than that
        _fillHour(4);
        assertEq(_bal(taker), 6e6);
        // Raising the limit in the middle of an hour takes effect at once.
        vm.prank(owner);
        desk.setLimits(MAX_ORDER, MAX_OPEN, DRIP, 4);
        _settle(7);
        vm.prank(settler);
        vm.expectRevert(ConfidentialDesk.RateLimited.selector);
        desk.settle(_id(8), _nullifier(8));
    }

    // -- T-C17 --------------------------------------------------------------------------------------------------------

    function test_TC17_tokenMovesLess_isVisible() public {
        _reserve(1, 100e6);
        token.setMoveOnly(address(desk), 40e6);
        _settle(1);
        ConfidentialDesk.Order memory o = desk.getOrder(_id(1));
        assertEq(this.decryptAs(o.locked, address(desk), checkerKey), 100e6);
        assertEq(this.decryptAs(o.paid, address(desk), checkerKey), 40e6);
        assertEq(this.decryptAs(o.paid, address(desk), settlerKey), 40e6);
        assertEq(_bal(taker), 40e6);
        assertLe(_bal(taker), _locked(1));
    }

    /// @dev The desk hands the token exactly the lock, so it never asks for more than `locked`.
    function test_TC17_deskAsksForExactlyTheLock() public {
        _reserve(1, 100e6);
        vm.expectCall(
            address(token),
            abi.encodeCall(IERC7984Legacy.confidentialTransfer, (taker, desk.getOrder(_id(1)).locked)),
            1
        );
        _settle(1);
    }

    // -- I5: nothing public depends on an encrypted value -------------------------------------------------------------

    function test_I5_fullAndZeroLockLookTheSame() public {
        vm.recordLogs();
        _reserve(1, 100e6);
        Vm.Log[] memory full = vm.getRecordedLogs();
        _reserve(2, 100e9);
        Vm.Log[] memory zero = vm.getRecordedLogs();
        assertEq(_locked(1), 100e6);
        assertEq(_locked(2), 0);
        assertEq(full.length, zero.length);
        for (uint256 i = 0; i < full.length; ++i) {
            assertEq(full[i].emitter, zero[i].emitter);
            assertEq(full[i].topics.length, zero[i].topics.length);
            assertEq(full[i].topics[0], zero[i].topics[0]);
            assertEq(full[i].data.length, zero[i].data.length);
        }
    }
}
