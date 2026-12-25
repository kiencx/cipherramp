// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {Script, console2} from "forge-std/Script.sol";

import {IERC7984Legacy} from "../src/interfaces/IERC7984Legacy.sol";

interface IERC20Mock {
    function mint(address to, uint256 amount) external;
    function approve(address spender, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
    function decimals() external view returns (uint8);
}

interface IERC7984Mock is IERC7984Legacy {
    function underlying() external view returns (address);
    function decimals() external view returns (uint8);
    function rate() external view returns (uint256);
    function paused() external view returns (bool);
    function isOperator(address holder, address spender) external view returns (bool);
}

interface IHost {
    function getVersion() external view returns (string memory);
    function isAllowlistActivated() external view returns (bool);
}

/// @notice What every script here shares: the pinned addresses of docs/DESIGN.md section 13, the checks that they still
///         hold, and reading the owner's key from its file.
/// @dev A key never appears on a command line, in the environment, in a log or, below verbosity 5, in a trace: `readFile`,
///      `addr` and `startBroadcast` are redacted by forge, and the hex is decoded in this contract, not by a cheat code.
///      Do not run these scripts with -vvvvv.
abstract contract DeskScript is Script {
    IERC7984Mock internal constant TOKEN = IERC7984Mock(0xbD875FBC6048461f703691793049Da082CeF9e78);
    IERC20Mock internal constant USDC = IERC20Mock(0xF468c93b4F9c5Fc72698d0674B7C5c61ceD124DC);
    address internal constant TOKEN_IMPLEMENTATION = 0xc2200ccdB8900A7678F0223528536332c2496795;
    bytes32 private constant ERC1967_IMPLEMENTATION_SLOT =
        0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc;

    IHost private constant ACL = IHost(0x9Adac873Ae2f737AF011f0778305Cff0B220ac36);
    IHost private constant EXECUTOR = IHost(0x24f6bBCd97E2FE90E43cb9C32B89A9828d8Ece08);
    IHost private constant KMS_VERIFIER = IHost(0x1F7CAD0c05fDED5F988683AdfDB4F242b310cdcB);
    IHost private constant INPUT_VERIFIER = IHost(0xDd378841F0125656b97818d9d371e1027Df4c424);
    IHost private constant HCU_LIMIT = IHost(0x7bDfa66E82659de3e47C6bc69E97B82f7142441E);

    /// @dev What `fund.sh` wraps by default. The limits in Deploy.s.sol are chosen against it.
    uint256 internal constant DEMO_INVENTORY = 500e6; // 500 cUSDCMock

    struct Roles {
        address owner;
        address reserver;
        address settler;
        address quoteSigner;
    }

    modifier onlyChain97() {
        require(block.chainid == 97, "chain 97 (BNB Smart Chain testnet) only");
        _;
    }

    function _keysDir() internal view returns (string memory) {
        return vm.envOr("CIPHERRAMP_KEYS", string("../../cipherramp-local/bsc"));
    }

    function _roles() internal view returns (Roles memory r) {
        string memory json = vm.readFile(string.concat(_keysDir(), "/addresses.json"));
        r.owner = vm.parseJsonAddress(json, ".owner");
        r.reserver = vm.parseJsonAddress(json, ".reserver");
        r.settler = vm.parseJsonAddress(json, ".settler");
        r.quoteSigner = vm.parseJsonAddress(json, ".quoteSigner");
        address[4] memory a = [r.owner, r.reserver, r.settler, r.quoteSigner];
        for (uint256 i = 0; i < 4; ++i) {
            require(a[i] != address(0), "a role address is zero");
            for (uint256 j = i + 1; j < 4; ++j) {
                require(a[i] != a[j], "two roles share an address");
            }
        }
    }

    /// @dev Starts broadcasting as the owner; refuses a key that is not the owner's.
    function _broadcastAsOwner(address owner) internal {
        uint256 key = _parseKey(bytes(vm.readFile(string.concat(_keysDir(), "/owner.key"))));
        require(vm.addr(key) == owner, "owner.key does not match addresses.json");
        vm.startBroadcast(key);
    }

    function _parseKey(bytes memory s) private pure returns (uint256 key) {
        require(s.length >= 66 && s[0] == "0" && s[1] == "x", "owner.key: expected 0x and 64 hex digits");
        for (uint256 i = 2; i < 66; ++i) {
            uint8 c = uint8(s[i]);
            uint8 d;
            if (c >= 48 && c <= 57) d = c - 48;
            else if (c >= 97 && c <= 102) d = c - 87;
            else if (c >= 65 && c <= 70) d = c - 55;
            else revert("owner.key: expected 0x and 64 hex digits");
            key = key * 16 + d;
        }
    }

    function _requireVersion(IHost host, string memory want) private view {
        require(address(host).code.length != 0, string.concat("no code at the address of ", want));
        string memory got = host.getVersion();
        require(keccak256(bytes(got)) == keccak256(bytes(want)), string.concat("expected ", want, ", found ", got));
    }

    /// @dev Section 12, preflight: whatever the desk's code and its tests were written against must still be there.
    function _checkPreconditions() internal view {
        _requireVersion(ACL, "ACL v0.5.0");
        _requireVersion(EXECUTOR, "FHEVMExecutor v0.6.0");
        _requireVersion(KMS_VERIFIER, "KMSVerifier v0.4.0");
        _requireVersion(INPUT_VERIFIER, "InputVerifier v0.2.0");
        _requireVersion(HCU_LIMIT, "HCULimit v0.5.0");
        require(!HCU_LIMIT.isAllowlistActivated(), "Zama's HCU allowlist is on: FHE calls of a new contract would fail");
        require(
            vm.load(address(TOKEN), ERC1967_IMPLEMENTATION_SLOT) == bytes32(uint256(uint160(TOKEN_IMPLEMENTATION))),
            "cUSDCMock was upgraded: re-check docs/DESIGN.md 4.1 first"
        );
        require(!TOKEN.paused(), "cUSDCMock is paused");
        require(TOKEN.underlying() == address(USDC), "cUSDCMock wraps another token");
        require(TOKEN.decimals() == 6 && USDC.decimals() == 6 && TOKEN.rate() == 1, "unexpected decimals or rate");
    }
}
