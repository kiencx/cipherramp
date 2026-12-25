// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {TestFhevm} from "@fhevm/forge/TestFhevm.sol";
import {IACL} from "@fhevm/forge/interfaces/IACL.sol";
import {euint64, externalEuint64} from "encrypted-types/EncryptedTypes.sol";

import {ConfidentialDesk} from "../../src/ConfidentialDesk.sol";
import {IERC7984Legacy} from "../../src/interfaces/IERC7984Legacy.sol";
import {MockConfidentialToken, MockUSDC} from "../mocks/MockConfidentialToken.sol";

/// @notice Desk on the in-memory cleartext FHEVM stack with the token double. No RPC.
abstract contract DeskTestBase is TestFhevm {
    uint96 internal constant DRIP = 0.0005 ether;
    uint64 internal constant MAX_ORDER = 500e6;
    uint32 internal constant MAX_OPEN = 20;
    uint32 internal constant MAX_PER_HOUR = 60;
    uint64 internal constant OWNER_FUNDS = 1000e6;
    /// @dev Start of an hour, so that the rate-limit window is known.
    uint256 internal constant T0 = 1_800_000_000;
    bytes32 internal constant QUOTE = keccak256("quote");

    MockUSDC internal usdc;
    MockConfidentialToken internal token;
    ConfidentialDesk internal desk;

    address internal owner;
    address internal reserver;
    address internal settler;
    address internal signer;
    address internal taker; // recipient
    address internal checker;
    address internal outsider;
    uint256 internal ownerKey;
    uint256 internal reserverKey;
    uint256 internal settlerKey;
    uint256 internal takerKey;
    uint256 internal checkerKey;
    uint256 internal outsiderKey;

    function setUp() public virtual override {
        super.setUp();
        vm.warp(T0);
        (owner, ownerKey) = makeAddrAndKey("owner");
        (reserver, reserverKey) = makeAddrAndKey("reserver");
        (settler, settlerKey) = makeAddrAndKey("settler");
        (taker, takerKey) = makeAddrAndKey("taker");
        (checker, checkerKey) = makeAddrAndKey("checker");
        (outsider, outsiderKey) = makeAddrAndKey("outsider");
        signer = makeAddr("quoteSigner");

        usdc = new MockUSDC();
        token = new MockConfidentialToken(usdc);
        desk = _newDesk(owner);
        vm.deal(address(desk), 1 ether);
        _fund(owner, OWNER_FUNDS);
        vm.prank(owner);
        token.setOperator(address(desk), type(uint48).max);
    }

    function _newDesk(address owner_) internal returns (ConfidentialDesk d) {
        vm.prank(owner_);
        d = new ConfidentialDesk(
            IERC7984Legacy(address(token)), reserver, settler, signer, MAX_ORDER, MAX_OPEN, DRIP, MAX_PER_HOUR
        );
    }

    function _fund(address who, uint64 amount) internal {
        usdc.mint(who, amount);
        vm.startPrank(who);
        usdc.approve(address(token), amount);
        token.wrap(who, amount);
        vm.stopPrank();
    }

    function _id(uint256 n) internal pure returns (bytes32) {
        return bytes32(n);
    }

    function _expiry() internal view returns (uint48) {
        return uint48(block.timestamp + 30 minutes);
    }

    function _deposit(uint64 amount) internal {
        (externalEuint64 h, bytes memory p) = encryptUint64(amount, address(desk), owner);
        vm.prank(owner);
        desk.deposit(h, p);
    }

    function _withdraw(uint64 amount) internal {
        (externalEuint64 h, bytes memory p) = encryptUint64(amount, address(desk), owner);
        vm.prank(owner);
        desk.withdraw(h, p);
    }

    function _reserve(uint256 id, address recipient, address checker_, uint96 drip, uint64 amount) internal {
        (externalEuint64 h, bytes memory p) = encryptUint64(amount, address(desk), reserver);
        vm.prank(reserver);
        desk.reserve(_id(id), recipient, checker_, _expiry(), drip, QUOTE, h, p);
    }

    function _reserve(uint256 id, uint64 amount) internal {
        _reserve(id, taker, checker, 0, amount);
    }

    function _settle(uint256 id) internal {
        vm.prank(settler);
        desk.settle(_id(id), _nullifier(id));
    }

    function _expire(uint256 id) internal {
        vm.prank(settler);
        desk.expire(_id(id));
    }

    function _nullifier(uint256 id) internal pure returns (bytes32) {
        return keccak256(abi.encode("nullifier", id));
    }

    function _status(uint256 id) internal view returns (ConfidentialDesk.Status) {
        return desk.getOrder(_id(id)).status;
    }

    function _assertStatus(uint256 id, ConfidentialDesk.Status want) internal view {
        assertEq(uint8(_status(id)), uint8(want), "status");
    }

    // -- Cleartext, read behind the ACL (accounting checks only) ------------------------------------------------------

    function _clear(euint64 h) internal returns (uint64) {
        return euint64.unwrap(h) == 0 ? 0 : plaintextOf(h);
    }

    function _bal(address who) internal returns (uint64) {
        return _clear(token.confidentialBalanceOf(who));
    }

    function _freeClear() internal returns (uint64) {
        return _clear(desk.free());
    }

    function _locked(uint256 id) internal returns (uint64) {
        return _clear(desk.getOrder(_id(id)).locked);
    }

    function _paid(uint256 id) internal returns (uint64) {
        return _clear(desk.getOrder(_id(id)).paid);
    }

    // -- User decryption, through the ACL -----------------------------------------------------------------------------

    /// @dev External so that a refusal can be caught: `vm.expectRevert` does not work around the library's cheat calls.
    function decryptAs(euint64 h, address contractAddress, uint256 key) external returns (uint64) {
        return decrypt(h, contractAddress, key);
    }

    function _can(euint64 h, uint256 key) internal returns (bool) {
        try this.decryptAs(h, address(desk), key) returns (uint64) {
            return true;
        } catch {
            return false;
        }
    }

    function _acl() internal view returns (IACL) {
        return IACL(getFhevmCoprocessorConfigOf(address(desk)).acl);
    }

    function _raw(euint64 h) internal pure returns (bytes32) {
        return euint64.unwrap(h);
    }
}
