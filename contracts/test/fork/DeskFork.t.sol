// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {TestFhevm} from "@fhevm/forge/TestFhevm.sol";
import {IACL} from "@fhevm/forge/interfaces/IACL.sol";
import {FhevmHCUMeter, FhevmProtocolConfig} from "@fhevm/forge/IFhevm.sol";
import {euint64, externalEuint64} from "encrypted-types/EncryptedTypes.sol";

import {ConfidentialDesk} from "../../src/ConfidentialDesk.sol";
import {IERC7984Legacy} from "../../src/interfaces/IERC7984Legacy.sol";
import {QuoteVectors} from "../QuoteVectors.sol";

interface IUSDCMock {
    function mint(address to, uint256 amount) external;
    function approve(address spender, uint256 amount) external returns (bool);
    function decimals() external view returns (uint8);
}

interface ICUSDCMock is IERC7984Legacy {
    function confidentialTransfer(address to, externalEuint64 amount, bytes calldata inputProof)
        external
        returns (euint64);
    function confidentialTotalSupply() external view returns (euint64);
    function inferredTotalSupply() external view returns (uint256);
    function underlying() external view returns (address);
    function decimals() external view returns (uint8);
    function rate() external view returns (uint256);
    function paused() external view returns (bool);
    function owner() external view returns (address);
    function isBlocked(address user) external view returns (bool);
    function blockUser(address user) external;
    function unblockUser(address user) external;

    error WrapperBlockedAddress(address user);
}

/// @notice T-F1, T-F2 and T-Q1 on a fork of chain 97: the real cUSDCMock bytecode and storage. The library replaces the
///         code of the FHEVM host contracts with its cleartext version, so gas here is not real gas.
///         Without BNB_SMART_CHAIN_TESTNET_RPC_URL these tests FAIL; they are never skipped.
contract DeskForkTest is TestFhevm {
    ICUSDCMock internal constant CUSDC = ICUSDCMock(0xbD875FBC6048461f703691793049Da082CeF9e78);
    IUSDCMock internal constant USDC = IUSDCMock(0xF468c93b4F9c5Fc72698d0674B7C5c61ceD124DC);
    address internal constant CUSDC_IMPLEMENTATION = 0xc2200ccdB8900A7678F0223528536332c2496795;
    bytes32 internal constant ERC1967_IMPLEMENTATION_SLOT =
        0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc;

    uint96 internal constant DRIP = 0.0005 ether;
    /// @dev A quarter of chain 97's 20,000,000 HCU per transaction.
    uint256 internal constant HCU_BUDGET = 5_000_000;

    ConfidentialDesk internal desk;
    address internal owner;
    address internal reserver;
    address internal settler;
    address internal taker;
    address internal checker;
    uint256 internal ownerKey;
    uint256 internal reserverKey;
    uint256 internal settlerKey;
    uint256 internal takerKey;
    uint256 internal checkerKey;

    function setUp() public override {
        super.setUp();
        require(
            bytes(vm.envOr("BNB_SMART_CHAIN_TESTNET_RPC_URL", string(""))).length != 0,
            "fork test: set BNB_SMART_CHAIN_TESTNET_RPC_URL, or run the unit tests only with FOUNDRY_PROFILE=unit"
        );
        FhevmChain memory chain = getFhevmChain("testnet", "bnb_smart_chain_testnet");
        fhevm.createSelectFork(chain);
        assertEq(block.chainid, 97);
        // The cleartext stack does not know the plaintext of a handle made before the fork; the wrapper publishes this one.
        forkUnknown(CUSDC.confidentialTotalSupply(), uint64(CUSDC.inferredTotalSupply()));

        (owner, ownerKey) = makeAddrAndKey("cipherramp-fork-owner");
        (reserver, reserverKey) = makeAddrAndKey("cipherramp-fork-reserver");
        (settler, settlerKey) = makeAddrAndKey("cipherramp-fork-settler");
        (taker, takerKey) = makeAddrAndKey("cipherramp-fork-taker");
        (checker, checkerKey) = makeAddrAndKey("cipherramp-fork-checker");

        vm.startPrank(owner);
        desk = new ConfidentialDesk(CUSDC, reserver, settler, makeAddr("quote signer"), 50e6, 20, DRIP, 12);
        USDC.mint(owner, 300e6);
        USDC.approve(address(CUSDC), 300e6);
        CUSDC.wrap(owner, 300e6);
        CUSDC.setOperator(address(desk), uint48(block.timestamp + 1 days));
        vm.stopPrank();
        vm.deal(address(desk), 1 ether);
    }

    function _meter(string memory what) internal {
        FhevmHCUMeter memory m = lastHCU();
        emit log_named_uint(string.concat(what, ": HCU"), m.transaction);
        emit log_named_uint(string.concat(what, ": deepest chain"), m.maxHandle);
        assertGt(m.transaction, 0);
        assertLt(m.transaction, HCU_BUDGET, what);
        assertLt(m.maxHandle, 5_000_000 / 4, what);
    }

    function _reserve(uint256 id, uint64 amount, uint96 drip) internal {
        (externalEuint64 h, bytes memory p) = encryptUint64(amount, address(desk), reserver);
        vm.prank(reserver);
        desk.reserve(bytes32(id), taker, checker, uint48(block.timestamp + 30 minutes), drip, "q", h, p);
    }

    function test_TF1_fullFlow_realToken() public {
        (externalEuint64 h, bytes memory p) = encryptUint64(80e6, address(desk), owner);
        vm.prank(owner);
        desk.deposit(h, p);
        _meter("deposit");
        assertEq(decrypt(desk.free(), address(desk), ownerKey), 80e6);

        _reserve(1, 50e6, DRIP);
        _meter("reserve");
        ConfidentialDesk.Order memory o = desk.getOrder(bytes32(uint256(1)));
        assertEq(decrypt(o.locked, address(desk), checkerKey), 50e6, "checker sees the lock before paying");
        assertEq(decrypt(o.locked, address(desk), takerKey), 50e6);
        assertEq(decrypt(o.locked, address(desk), reserverKey), 50e6);
        assertEq(decrypt(desk.free(), address(desk), ownerKey), 30e6);

        _reserve(2, 30e6 + 1, 0); // more than is free: locks 0
        assertEq(decrypt(desk.getOrder(bytes32(uint256(2))).locked, address(desk), checkerKey), 0);
        _reserve(3, 20e6, 0); // will expire

        vm.prank(settler);
        desk.settle(bytes32(uint256(1)), "payment 1");
        _meter("settle");
        o = desk.getOrder(bytes32(uint256(1)));
        assertEq(uint8(o.status), uint8(ConfidentialDesk.Status.Settled));
        assertEq(decrypt(o.paid, address(desk), checkerKey), 50e6);
        assertEq(decrypt(o.paid, address(desk), settlerKey), 50e6);
        euint64 balance = CUSDC.confidentialBalanceOf(taker);
        assertEq(decrypt(balance, address(CUSDC), takerKey), 50e6);
        assertEq(taker.balance, DRIP);

        // Access lists as the real token leaves them.
        IACL acl = IACL(getFhevmCoprocessorConfigOf(address(desk)).acl);
        bytes32 paid = euint64.unwrap(o.paid);
        assertTrue(acl.persistAllowed(paid, taker));
        assertTrue(acl.persistAllowed(paid, checker));
        assertTrue(acl.persistAllowed(paid, settler));
        assertFalse(acl.persistAllowed(paid, reserver));
        assertFalse(acl.persistAllowed(paid, owner));
        assertFalse(acl.persistAllowed(euint64.unwrap(o.locked), settler));
        assertFalse(acl.persistAllowed(euint64.unwrap(balance), checker));

        // Handle distinctness against the real token.
        bytes32 freeHandle = euint64.unwrap(desk.free());
        bytes32 deskBalance = euint64.unwrap(CUSDC.confidentialBalanceOf(address(desk)));
        assertTrue(freeHandle != deskBalance);
        assertFalse(acl.persistAllowed(deskBalance, owner));
        assertTrue(paid != euint64.unwrap(o.locked));
        assertTrue(euint64.unwrap(o.locked) != euint64.unwrap(balance));

        vm.prank(settler); // the watcher must not do this, but it is harmless
        desk.settle(bytes32(uint256(2)), "payment 2");
        assertEq(decrypt(CUSDC.confidentialBalanceOf(taker), address(CUSDC), takerKey), 50e6);

        vm.warp(block.timestamp + 31 minutes);
        vm.prank(settler);
        desk.expire(bytes32(uint256(3)));
        _meter("expire");
        assertEq(decrypt(desk.free(), address(desk), ownerKey), 30e6);

        (h, p) = encryptUint64(30e6, address(desk), owner);
        vm.prank(owner);
        desk.withdraw(h, p);
        _meter("withdraw");
        assertEq(decrypt(desk.free(), address(desk), ownerKey), 0);
        assertEq(decrypt(CUSDC.confidentialBalanceOf(owner), address(CUSDC), ownerKey), 250e6);

        // The recipient can use what it got.
        (h, p) = encryptUint64(1, address(CUSDC), taker);
        vm.prank(taker);
        CUSDC.confidentialTransfer(checker, h, p);
        _meter("recipient's own transfer");
        assertEq(decrypt(CUSDC.confidentialBalanceOf(checker), address(CUSDC), checkerKey), 1);
    }

    /// @notice DESIGN 10.4: the token's owner can block a recipient between reservation and settlement. `settle` then
    ///         reverts whole, and after expiry the maker gets the lock back although the payment may have been made.
    function test_TF1_blockedRecipient() public {
        (externalEuint64 h, bytes memory p) = encryptUint64(80e6, address(desk), owner);
        vm.prank(owner);
        desk.deposit(h, p);
        _reserve(1, 50e6, DRIP);
        assertFalse(CUSDC.isBlocked(taker));
        address admin = CUSDC.owner();
        vm.prank(admin);
        CUSDC.blockUser(taker);
        assertTrue(CUSDC.isBlocked(taker));

        vm.prank(settler);
        vm.expectRevert(abi.encodeWithSelector(ICUSDCMock.WrapperBlockedAddress.selector, taker));
        desk.settle(bytes32(uint256(1)), "payment 1");
        assertEq(uint8(desk.getOrder(bytes32(uint256(1))).status), uint8(ConfidentialDesk.Status.Reserved));
        assertFalse(desk.paymentUsed("payment 1"));

        uint256 snap = vm.snapshotState();
        vm.prank(admin);
        CUSDC.unblockUser(taker);
        vm.prank(settler);
        desk.settle(bytes32(uint256(1)), "payment 1");
        assertEq(uint8(desk.getOrder(bytes32(uint256(1))).status), uint8(ConfidentialDesk.Status.Settled));
        vm.revertToState(snap);

        vm.warp(block.timestamp + 31 minutes);
        vm.prank(owner);
        desk.expire(bytes32(uint256(1)));
        assertEq(uint8(desk.getOrder(bytes32(uint256(1))).status), uint8(ConfidentialDesk.Status.Expired));
    }

    function test_TF2_selectorsAndConfig() public view {
        assertEq(IERC7984Legacy.confidentialTransfer.selector, bytes4(0x5bebed7e));
        assertEq(IERC7984Legacy.confidentialTransferFrom.selector, bytes4(0xeb3155b5));
        assertEq(IERC7984Legacy.setOperator.selector, bytes4(0xd4febb96));
        assertEq(IERC7984Legacy.confidentialBalanceOf.selector, bytes4(0x344ff101));
        assertEq(IERC7984Legacy.wrap.selector, bytes4(0xbf376c7a));

        address impl = address(uint160(uint256(vm.load(address(CUSDC), ERC1967_IMPLEMENTATION_SLOT))));
        assertEq(impl, CUSDC_IMPLEMENTATION, "the token was upgraded: re-check 4.1 before relying on it");
        bytes4[5] memory s = [bytes4(0x5bebed7e), 0xeb3155b5, 0xd4febb96, 0x344ff101, 0xbf376c7a];
        for (uint256 i = 0; i < s.length; ++i) {
            assertTrue(_dispatches(impl.code, s[i]), vm.toString(s[i]));
        }

        // For the quote service: refuse a recipient the token blocks (DESIGN 10.4).
        assertEq(ICUSDCMock.isBlocked.selector, bytes4(0xfbac3951));
        assertTrue(_dispatches(impl.code, 0xfbac3951));
        assertFalse(CUSDC.isBlocked(taker));

        assertEq(CUSDC.underlying(), address(USDC));
        assertEq(CUSDC.decimals(), 6);
        assertEq(USDC.decimals(), 6);
        assertEq(CUSDC.rate(), 1);
        assertFalse(CUSDC.paused());

        FhevmProtocolConfig memory c = getFhevmCoprocessorConfigOf(address(desk));
        assertEq(c.acl, 0x9Adac873Ae2f737AF011f0778305Cff0B220ac36);
        assertEq(c.executor, 0x24f6bBCd97E2FE90E43cb9C32B89A9828d8Ece08);
        assertEq(c.kmsVerifier, 0x1F7CAD0c05fDED5F988683AdfDB4F242b310cdcB);
        assertEq(desk.confidentialProtocolId(), 10001);
    }

    /// @dev Looks for PUSH4 <selector>, which is how the dispatcher compares it.
    function _dispatches(bytes memory code, bytes4 selector) private pure returns (bool) {
        bytes5 want = bytes5(abi.encodePacked(bytes1(0x63), selector));
        for (uint256 i = 0; i + 5 <= code.length; ++i) {
            bytes5 at;
            assembly {
                at := mload(add(add(code, 32), i))
            }
            if (at == want) return true;
        }
        return false;
    }

    /// @notice T-Q1 as written: the contract at the vector's address, on chain 97.
    function test_TQ1_deployedSeparatorGivesTheDigest() public {
        deployCodeTo(
            "ConfidentialDesk.sol:ConfidentialDesk",
            abi.encode(address(CUSDC), reserver, settler, owner, uint64(50e6), uint32(20), DRIP, uint32(60)),
            QuoteVectors.DESK
        );
        bytes32 domain = ConfidentialDesk(payable(QuoteVectors.DESK)).DOMAIN_SEPARATOR();
        assertEq(QuoteVectors.hashQuote(domain, QuoteVectors.exampleQuote()), QuoteVectors.DIGEST_ANSWER);
    }
}
