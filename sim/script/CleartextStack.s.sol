// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script} from "forge-std/Script.sol";
import {VmSafe} from "forge-std/Vm.sol";
import {LibHostUpgradeCode} from "@fhevm/forge/_host/LibHostUpgradeCode.sol";
import {
    ERC1967_PROXY_CREATION_CODE,
    FhevmAddressRole as Role,
    FhevmHostContracts as Host
} from "@fhevm/forge/_host/_internal/LocalHostBytecode.sol";
import {ICleartextDB} from "@fhevm/forge/_host/_internal/interfaces/ICleartextDB.sol";
import {ICleartextArithmetic} from "@fhevm/forge/_host/_internal/interfaces/ICleartextArithmetic.sol";
import {IEmptyUUPSProxy} from "@fhevm/forge/_host/_internal/interfaces/IEmptyUUPSProxy.sol";
import {IACL} from "@fhevm/forge/_host/_internal/interfaces/IACL.sol";
import {IFHEVMExecutor} from "@fhevm/forge/_host/_internal/interfaces/IFHEVMExecutor.sol";
import {IInputVerifier} from "@fhevm/forge/_host/_internal/interfaces/IInputVerifier.sol";
import {LocalHostBootstrap} from "@fhevm/forge/_host/_internal/LocalHostBootstrap.sol";
import {LibHack} from "@fhevm/forge/_private/LibHack.sol";

interface IKmsSigners {
    function getKmsSigners() external view returns (address[] memory);
}

interface IUUPS {
    function upgradeToAndCall(address implementation, bytes calldata data) external payable;
}

/// @notice Runs on a fork of chain 97, swaps Zama's host contracts for the cleartext variants shipped in @fhevm/forge
///         (which keep the plaintext of every value), registers the library's public test signers, and writes every
///         changed slot to cleartext-stack.jsonl. sim/anvil.ts applies that file to a fresh Anvil fork.
/// @dev LibForgeFhevmUpgrade.upgradeToCleartext does the same inside a forge test. It installs the variants that call
///      forge cheatcodes, which Anvil does not have; this installs the plain ones.
contract CleartextStack is Script {
    string constant OUT = "cleartext-stack.jsonl";
    address constant ACL = 0x9Adac873Ae2f737AF011f0778305Cff0B220ac36;
    address constant EXECUTOR = 0x24f6bBCd97E2FE90E43cb9C32B89A9828d8Ece08;
    address constant KMS_VERIFIER = 0x1F7CAD0c05fDED5F988683AdfDB4F242b310cdcB;
    address constant INPUT_VERIFIER = 0xDd378841F0125656b97818d9d371e1027Df4c424;

    address constant PROTOCOL_CONFIG = 0xC320dd3d4e15D8E4c20dff42fE09Aa936A88b3ED;
    /// @dev ERC-7201 root of ProtocolConfig's storage; field numbers as in @fhevm/forge LibHack.
    uint256 constant CONFIG_ROOT = 0x80f3585af86806c5774303b06c1ee640aa83b6ef3e45df49bb26c8524500c200;

    address private owner;
    address[10] private roles;

    function run() external {
        require(block.chainid == 97, "run on a fork of chain 97");
        owner = IACL(ACL).owner();
        roles[uint8(Role.ACL)] = ACL;
        roles[uint8(Role.FHEVMExecutor)] = EXECUTOR;
        roles[uint8(Role.KMSVerifier)] = KMS_VERIFIER;
        roles[uint8(Role.InputVerifier)] = INPUT_VERIFIER;
        roles[uint8(Role.HCULimit)] = IFHEVMExecutor(EXECUTOR).getHCULimitAddress();
        roles[uint8(Role.ProtocolConfig)] = PROTOCOL_CONFIG;
        roles[uint8(Role.PauserSet)] = IACL(ACL).getPauserSetAddress();

        vm.writeFile(OUT, "");
        address[] memory old = IKmsSigners(PROTOCOL_CONFIG).getKmsSigners();
        uint256 context = LibHack.setKmsSigners(
            PROTOCOL_CONFIG,
            LocalHostBootstrap.kmsSigners(),
            LocalHostBootstrap.KMS_NODE_COUNT,
            LocalHostBootstrap.KMS_NODE_COUNT
        );
        _writeSignerSlots(context, old);

        vm.startStateDiffRecording();
        address empty = _create(LibHostUpgradeCode.creationCodeFor(Host.EmptyUUPSProxy, roles));
        bytes memory proxy =
            abi.encodePacked(ERC1967_PROXY_CREATION_CODE, abi.encode(empty, abi.encodeCall(IEmptyUUPSProxy.initialize, ())));
        address db = _create(proxy);
        address arithmetic = _create(proxy);
        roles[uint8(Role.CleartextDB)] = db;
        roles[uint8(Role.CleartextArithmetic)] = arithmetic;

        _swap(db, Host.CleartextDB, abi.encodeCall(ICleartextDB.initializeFromEmptyProxy, (arithmetic)));
        _swap(arithmetic, Host.CleartextArithmetic, abi.encodeCall(ICleartextArithmetic.initializeFromEmptyProxy, ()));
        _swap(ACL, Host.CleartextACL, "");
        _swap(EXECUTOR, Host.CleartextFHEVMExecutor, "");
        _swap(roles[uint8(Role.HCULimit)], Host.CleartextHCULimit, "");
        _swap(KMS_VERIFIER, Host.CleartextKMSVerifier, "");
        _swap(INPUT_VERIFIER, Host.CleartextInputVerifier, "");

        vm.prank(owner);
        IInputVerifier(INPUT_VERIFIER).defineNewContext(
            LocalHostBootstrap.coprocessorSigners(), LocalHostBootstrap.COPROCESSOR_THRESHOLD
        );
        _write(vm.stopAndReturnStateDiff());
    }

    function _swap(address proxy, Host implementation, bytes memory init) private {
        address code = _create(LibHostUpgradeCode.creationCodeFor(implementation, roles));
        vm.prank(owner);
        IUUPS(proxy).upgradeToAndCall(code, init);
    }

    function _create(bytes memory creation) private returns (address at) {
        assembly {
            at := create(0, add(creation, 0x20), mload(creation))
        }
        require(at != address(0), "create failed");
    }

    /// @dev LibHack writes with vm.store, which the state diff does not record, so those slots are listed here.
    function _writeSignerSlots(uint256 context, address[] memory old) private {
        address[] memory signers = LocalHostBootstrap.kmsSigners();
        bytes32 list = _field(context, 5);
        _store(PROTOCOL_CONFIG, list);
        uint256 count = old.length > signers.length ? old.length : signers.length;
        for (uint256 i = 0; i < count; i++) {
            _store(PROTOCOL_CONFIG, bytes32(uint256(keccak256(abi.encode(list))) + i));
        }
        for (uint256 i = 0; i < old.length; i++) {
            _store(PROTOCOL_CONFIG, keccak256(abi.encode(old[i], _field(context, 3))));
        }
        for (uint256 i = 0; i < signers.length; i++) {
            _store(PROTOCOL_CONFIG, keccak256(abi.encode(signers[i], _field(context, 3))));
        }
        _store(PROTOCOL_CONFIG, _field(context, 6));
        _store(PROTOCOL_CONFIG, _field(context, 7));
    }

    function _field(uint256 context, uint256 field) private pure returns (bytes32) {
        return keccak256(abi.encode(context, CONFIG_ROOT + field));
    }

    function _store(address account, bytes32 slot) private {
        vm.writeLine(
            OUT,
            string.concat(
                '{"store":"', vm.toString(account), '","slot":"', vm.toString(slot), '","value":"',
                vm.toString(vm.load(account, slot)), '"}'
            )
        );
    }

    function _write(VmSafe.AccountAccess[] memory accesses) private {
        for (uint256 i = 0; i < accesses.length; i++) {
            VmSafe.AccountAccess memory a = accesses[i];
            if (a.reverted) continue;
            if (a.kind == VmSafe.AccountAccessKind.Create) {
                vm.writeLine(
                    OUT,
                    string.concat('{"code":"', vm.toString(a.account), '","value":"', vm.toString(a.account.code), '"}')
                );
            }
            for (uint256 j = 0; j < a.storageAccesses.length; j++) {
                VmSafe.StorageAccess memory s = a.storageAccesses[j];
                if (s.isWrite && !s.reverted) _store(s.account, s.slot);
            }
        }
    }
}
