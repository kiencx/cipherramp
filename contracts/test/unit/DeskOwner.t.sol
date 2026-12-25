// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {euint64, externalEuint64} from "encrypted-types/EncryptedTypes.sol";

import {ConfidentialDesk} from "../../src/ConfidentialDesk.sol";
import {IERC7984Legacy} from "../../src/interfaces/IERC7984Legacy.sol";
import {Rejector} from "../mocks/Recipients.sol";
import {MockConfidentialToken} from "../mocks/MockConfidentialToken.sol";
import {DeskTestBase} from "./DeskTestBase.sol";

/// @notice T-C3, T-C9, T-C13 to T-C16, and the owner's other functions.
contract DeskOwnerTest is DeskTestBase {
    // -- T-C3 ---------------------------------------------------------------------------------------------------------

    /// @param allowed bit per actor: 0 owner, 1 reserver, 2 settler, 3 taker, 4 checker, 5 outsider, 6 other checker
    function _assertReaders(euint64 h, uint256 allowed, string memory what) internal {
        (, uint256 otherKey) = makeAddrAndKey("other checker");
        uint256[7] memory keys = [ownerKey, reserverKey, settlerKey, takerKey, checkerKey, outsiderKey, otherKey];
        for (uint256 i = 0; i < keys.length; ++i) {
            assertEq(_can(h, keys[i]), (allowed >> i) & 1 == 1, string.concat(what, ", actor ", vm.toString(i)));
        }
    }

    function test_TC3_aclMatrix() public {
        _assertReaders(desk.free(), 1, "initial free");
        _deposit(300e6);
        _assertReaders(desk.free(), 1, "free after deposit");

        _reserve(1, 100e6);
        _reserve(2, outsider, makeAddr("other checker"), 0, 50e6);
        euint64 locked = desk.getOrder(_id(1)).locked;
        _assertReaders(locked, 2 | 8 | 16, "locked");
        _assertReaders(desk.free(), 1, "free after reserve");

        _settle(1);
        _assertReaders(desk.getOrder(_id(1)).paid, 4 | 8 | 16, "paid");
        _assertReaders(locked, 2 | 8 | 16, "locked after settle");
        assertFalse(_can(desk.getOrder(_id(2)).locked, checkerKey), "another order's lock");
        _assertReaders(desk.free(), 1, "free after settle");

        vm.warp(block.timestamp + 31 minutes);
        _expire(2);
        _assertReaders(desk.free(), 1, "free after expire");
        _withdraw(10e6);
        _assertReaders(desk.free(), 1, "free after withdraw");

        // Token balances: the recipient alone reads its own, nobody reads the desk's.
        euint64 b = token.confidentialBalanceOf(taker);
        uint256[5] memory keys = [ownerKey, reserverKey, settlerKey, checkerKey, outsiderKey];
        for (uint256 i = 0; i < keys.length; ++i) {
            try this.decryptAs(b, address(token), keys[i]) returns (uint64) {
                fail();
            } catch {}
            try this.decryptAs(token.confidentialBalanceOf(address(desk)), address(token), keys[i]) returns (uint64) {
                fail();
            } catch {}
        }
        assertEq(this.decryptAs(b, address(token), takerKey), 100e6);
    }

    /// @dev "Persistent access: none, ever" for the inputs of reserve, deposit and withdraw.
    function test_TC3_inputsHaveNoPersistentAccess() public {
        (externalEuint64 h1, bytes memory p1) = encryptUint64(300e6, address(desk), owner);
        vm.prank(owner);
        desk.deposit(h1, p1);
        (externalEuint64 h2, bytes memory p2) = encryptUint64(10e6, address(desk), reserver);
        vm.prank(reserver);
        desk.reserve(_id(1), taker, checker, _expiry(), 0, QUOTE, h2, p2);
        (externalEuint64 h3, bytes memory p3) = encryptUint64(10e6, address(desk), owner);
        vm.prank(owner);
        desk.withdraw(h3, p3);

        bytes32[3] memory handles = [externalEuint64.unwrap(h1), externalEuint64.unwrap(h2), externalEuint64.unwrap(h3)];
        address[7] memory who = [address(desk), address(token), owner, reserver, settler, taker, checker];
        for (uint256 i = 0; i < handles.length; ++i) {
            for (uint256 j = 0; j < who.length; ++j) {
                assertFalse(_acl().persistAllowed(handles[i], who[j]));
            }
        }
        // The token is only ever allowed on a lock for the transaction that pays it.
        bytes32 locked = _raw(desk.getOrder(_id(1)).locked);
        _settle(1);
        assertFalse(_acl().persistAllowed(locked, address(token)));
        assertFalse(_acl().persistAllowed(_raw(desk.free()), address(token)));
    }

    // -- T-C9 ---------------------------------------------------------------------------------------------------------

    function test_TC9_withdrawOnlyFree() public {
        _deposit(150e6);
        _reserve(1, 100e6);
        uint64 ownerBefore = _bal(owner);
        _withdraw(50e6 + 1);
        assertEq(_bal(owner), ownerBefore, "free + 1 moves nothing");
        assertEq(_bal(address(desk)), 150e6);
        assertEq(_freeClear(), 50e6);
        (externalEuint64 h, bytes memory p) = encryptUint64(50e6, address(desk), owner);
        vm.expectEmit(address(desk));
        emit ConfidentialDesk.Withdrawn();
        vm.prank(owner);
        desk.withdraw(h, p);
        assertEq(_bal(owner), ownerBefore + 50e6, "free moves in full");
        assertEq(_bal(address(desk)), 100e6);
        assertEq(this.decryptAs(desk.free(), address(desk), ownerKey), 0);
        _withdraw(1);
        assertEq(_bal(address(desk)), 100e6, "the lock stays");
        _settle(1);
        assertEq(_bal(taker), 100e6);
    }

    function test_onlyOwner() public {
        address[4] memory others = [reserver, settler, taker, outsider];
        for (uint256 i = 0; i < others.length; ++i) {
            (externalEuint64 h, bytes memory p) = encryptUint64(1, address(desk), others[i]);
            vm.startPrank(others[i]);
            vm.expectRevert(ConfidentialDesk.NotAuthorized.selector);
            desk.deposit(h, p);
            vm.expectRevert(ConfidentialDesk.NotAuthorized.selector);
            desk.withdraw(h, p);
            vm.expectRevert(ConfidentialDesk.NotAuthorized.selector);
            desk.withdrawGas(1);
            vm.expectRevert(ConfidentialDesk.NotAuthorized.selector);
            desk.setRoles(taker, taker, taker);
            vm.expectRevert(ConfidentialDesk.NotAuthorized.selector);
            desk.setLimits(1, 1, 1, 1);
            vm.expectRevert(ConfidentialDesk.NotAuthorized.selector);
            desk.setPaused(true);
            vm.stopPrank();
        }
    }

    // -- T-C13 --------------------------------------------------------------------------------------------------------

    function test_TC13_pause() public {
        _deposit(300e6);
        _reserve(1, 100e6);
        _reserve(2, 100e6);
        vm.expectEmit(address(desk));
        emit ConfidentialDesk.PausedSet(true);
        vm.prank(owner);
        desk.setPaused(true);

        (externalEuint64 h, bytes memory p) = encryptUint64(1e6, address(desk), owner);
        vm.prank(owner);
        vm.expectRevert(ConfidentialDesk.BadParams.selector);
        desk.deposit(h, p);
        (h, p) = encryptUint64(1e6, address(desk), reserver);
        vm.prank(reserver);
        vm.expectRevert(ConfidentialDesk.BadParams.selector);
        desk.reserve(_id(3), taker, checker, _expiry(), 0, QUOTE, h, p);

        _settle(1);
        assertEq(_bal(taker), 100e6);
        vm.warp(block.timestamp + 31 minutes);
        _expire(2);
        _withdraw(200e6);
        assertEq(_bal(address(desk)), 0);

        vm.prank(owner);
        desk.setPaused(false);
        _deposit(5e6);
        _reserve(3, 5e6);
        assertEq(_locked(3), 5e6);
    }

    // -- T-C14 --------------------------------------------------------------------------------------------------------

    function _assertDistinct(uint256 id) internal view {
        ConfidentialDesk.Order memory o = desk.getOrder(_id(id));
        bytes32[5] memory h = [
            _raw(desk.free()),
            _raw(token.confidentialBalanceOf(address(desk))),
            _raw(o.locked),
            _raw(o.paid),
            _raw(token.confidentialBalanceOf(o.recipient))
        ];
        for (uint256 i = 0; i < h.length; ++i) {
            for (uint256 j = i + 1; j < h.length; ++j) {
                if (h[i] != 0) assertTrue(h[i] != h[j], string.concat(vm.toString(i), " = ", vm.toString(j)));
            }
        }
    }

    function test_TC14_handlesDistinct() public {
        _deposit(300e6); // the very first deposit
        assertTrue(_raw(desk.free()) != _raw(token.confidentialBalanceOf(address(desk))));
        _reserve(1, 300e6); // locks everything, so equal values are around everywhere
        _assertDistinct(1);
        _settle(1); // the first settlement, to a recipient that never held the token
        _assertDistinct(1);
        _deposit(300e6);
        _reserve(2, 100e6);
        _settle(2); // a recipient that already has a balance
        _assertDistinct(2);
        _reserve(3, outsider, checker, 0, 50e6);
        vm.warp(block.timestamp + 31 minutes);
        _expire(3);
        _assertDistinct(3);
    }

    /// @dev After all inventory went out and an expired lock came back, `_free` and the desk's balance hold equal values.
    function test_TC14_expireIntoEmptyInventory() public {
        _deposit(100e6);
        _reserve(1, 100e6);
        vm.warp(block.timestamp + 31 minutes);
        _expire(1);
        _assertDistinct(1);
        assertFalse(_acl().persistAllowed(_raw(desk.free()), address(token)));
        assertFalse(_acl().persistAllowed(_raw(token.confidentialBalanceOf(address(desk))), owner));
    }

    /// @dev The case the operand order exists for: on the first deposit both `_free` and the desk's token balance are
    ///      0 + moved. With the token's operand order they would be one handle with one access list. This is about access
    ///      lists only: the owner knows what it deposited, and could recompute this first balance handle itself.
    function test_TC14_firstDeposit_accessListsStayApart() public {
        _deposit(100e6);
        bytes32 deskBalance = _raw(token.confidentialBalanceOf(address(desk)));
        assertTrue(deskBalance != _raw(desk.free()));
        assertFalse(_acl().persistAllowed(deskBalance, owner));
        assertFalse(_acl().persistAllowed(_raw(desk.free()), address(token)));
    }

    // -- T-C15 --------------------------------------------------------------------------------------------------------

    function test_TC15_depositWhenOwnerIsShort() public {
        _deposit(100e6);
        (externalEuint64 h, bytes memory p) = encryptUint64(OWNER_FUNDS - 100e6 + 1, address(desk), owner);
        vm.expectEmit(address(desk));
        emit ConfidentialDesk.Deposited();
        vm.prank(owner);
        desk.deposit(h, p);
        assertEq(_bal(address(desk)), 100e6);
        assertEq(_freeClear(), 100e6);
        assertEq(_bal(owner), OWNER_FUNDS - 100e6);
    }

    function test_deposit_creditsWhatMoved_notWhatWasAsked() public {
        token.setMoveOnly(address(desk), 7e6);
        _deposit(100e6);
        assertEq(_freeClear(), 7e6);
    }

    function test_deposit_needsOperator() public {
        vm.prank(owner);
        token.setOperator(address(desk), 0);
        (externalEuint64 h, bytes memory p) = encryptUint64(1e6, address(desk), owner);
        vm.prank(owner);
        vm.expectPartialRevert(MockConfidentialToken.ERC7984UnauthorizedSpender.selector);
        desk.deposit(h, p);
    }

    // -- T-C16 --------------------------------------------------------------------------------------------------------

    function test_TC16_setters() public {
        vm.startPrank(owner);
        vm.expectEmit(address(desk));
        emit ConfidentialDesk.RolesSet(address(11), address(12), address(13));
        desk.setRoles(address(11), address(12), address(13));
        assertEq(desk.reserver(), address(11));
        assertEq(desk.settler(), address(12));
        assertEq(desk.quoteSigner(), address(13));

        vm.expectEmit(address(desk));
        emit ConfidentialDesk.LimitsSet(1, 2, 3, 4);
        desk.setLimits(1, 2, 3, 4);
        assertEq(desk.maxOrder(), 1);
        assertEq(desk.maxOpenOrders(), 2);
        assertEq(desk.gasDrip(), 3);
        assertEq(desk.maxSettlesPerHour(), 4);

        vm.expectRevert(ConfidentialDesk.BadParams.selector);
        desk.setLimits(1, 2, 3, 0);
        vm.stopPrank();
    }

    function test_TC16_openOrderKeepsItsTerms() public {
        _deposit(100e6);
        _reserve(1, taker, checker, DRIP, 50e6);
        vm.prank(owner);
        desk.setLimits(1, 1, DRIP * 2, 1);
        _settle(1);
        assertEq(taker.balance, DRIP);
        assertEq(_bal(taker), 50e6);
    }

    function test_TC16_oldKeysStopWorking() public {
        _deposit(100e6);
        _reserve(1, 50e6);
        vm.prank(owner);
        desk.setRoles(outsider, outsider, signer);
        vm.prank(settler);
        vm.expectRevert(ConfidentialDesk.NotAuthorized.selector);
        desk.settle(_id(1), "n");
        vm.prank(outsider);
        desk.settle(_id(1), "n");
        assertEq(_bal(taker), 50e6);
    }

    // -- Constructor and gas ------------------------------------------------------------------------------------------

    function test_constructor() public {
        assertEq(address(desk.token()), address(token));
        assertEq(desk.owner(), owner);
        assertEq(desk.reserver(), reserver);
        assertEq(desk.settler(), settler);
        assertEq(desk.quoteSigner(), signer);
        assertEq(desk.maxOrder(), MAX_ORDER);
        assertEq(desk.maxOpenOrders(), MAX_OPEN);
        assertEq(desk.gasDrip(), DRIP);
        assertEq(desk.maxSettlesPerHour(), MAX_PER_HOUR);
        assertEq(this.decryptAs(desk.free(), address(desk), ownerKey), 0);
        vm.expectRevert(ConfidentialDesk.BadParams.selector);
        new ConfidentialDesk(IERC7984Legacy(address(token)), reserver, settler, signer, 1, 1, 1, 0);
        vm.expectRevert(ConfidentialDesk.BadParams.selector);
        new ConfidentialDesk(IERC7984Legacy(address(0)), reserver, settler, signer, 1, 1, 1, 1);
    }

    function test_gas_anyoneAdds_ownerTakes() public {
        vm.deal(outsider, 1 ether);
        vm.prank(outsider);
        (bool ok,) = address(desk).call{value: 0.5 ether}("");
        assertTrue(ok);
        vm.prank(owner);
        desk.withdrawGas(1.2 ether);
        assertEq(owner.balance, 1.2 ether);
        assertEq(address(desk).balance, 0.3 ether);
        vm.prank(owner);
        vm.expectRevert(ConfidentialDesk.BadParams.selector);
        desk.withdrawGas(0.3 ether + 1);
    }

    function test_withdrawGas_ownerRefuses() public {
        address o = address(new Rejector());
        desk = _newDesk(o);
        vm.deal(address(desk), 1);
        vm.prank(o);
        vm.expectRevert(ConfidentialDesk.BadParams.selector);
        desk.withdrawGas(1);
    }
}
