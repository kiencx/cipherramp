// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {ConfidentialDesk} from "../src/ConfidentialDesk.sol";
import {DeskScript, console2} from "./DeskScript.sol";

/// @notice Deploys ConfidentialDesk on chain 97 with its roles and demo limits. Run it through script/deploy.sh.
contract Deploy is DeskScript {
    // Demo limits. What a stolen settler key can release without any payment, until the owner replaces it with `setRoles`
    // (pausing does not stop `settle`):
    //   per clock hour                    12 x 10     = 120 cUSDCMock
    //   within any 60 minutes         2 x 12 x 10     = 240 cUSDCMock, because the window is a clock hour
    //   against the demo inventory           500        so at least 260 is left after the worst hour
    // The key can only settle orders the reserver key created, so less than that if nobody asks for full orders.
    uint64 internal constant MAX_ORDER = 10e6; // 10 cUSDCMock
    uint32 internal constant MAX_OPEN_ORDERS = 20;
    uint32 internal constant MAX_SETTLES_PER_HOUR = 12;
    uint96 internal constant GAS_DRIP = 0.0005 ether; // see contracts/README.md, "Gas"

    function run() external onlyChain97 returns (ConfidentialDesk desk) {
        require(
            2 * uint256(MAX_SETTLES_PER_HOUR) * MAX_ORDER <= DEMO_INVENTORY / 2,
            "limits: the worst hour must leave half of the inventory"
        );
        _checkPreconditions();
        Roles memory r = _roles();
        // 5,000,000 gas at 0.12 gwei is 0.0006 tBNB; the deployment needs less than that.
        require(r.owner.balance >= 0.0006 ether, string.concat("fund the owner first: ", vm.toString(r.owner)));

        _broadcastAsOwner(r.owner);
        desk = new ConfidentialDesk(
            TOKEN, r.reserver, r.settler, r.quoteSigner, MAX_ORDER, MAX_OPEN_ORDERS, GAS_DRIP, MAX_SETTLES_PER_HOUR
        );
        vm.stopBroadcast();
        console2.log("ConfidentialDesk", address(desk));
        console2.log("owner           ", r.owner);
    }
}

/// @notice Writes the deployment file from the state on chain. script/deploy.sh passes the desk's address, transaction and
///         block from the mined receipt.
contract Record is DeskScript {
    function run() external onlyChain97 {
        Roles memory r = _roles();
        ConfidentialDesk desk = ConfidentialDesk(payable(vm.envAddress("DESK")));
        require(address(desk).code.length != 0, "no contract at the desk's address");
        require(
            keccak256(
                    abi.encode(address(desk.token()), desk.owner(), desk.reserver(), desk.settler(), desk.quoteSigner())
                ) == keccak256(abi.encode(address(TOKEN), r.owner, r.reserver, r.settler, r.quoteSigner)),
            "the desk on chain does not have the expected token and roles"
        );

        vm.serializeAddress("roles", "owner", desk.owner());
        vm.serializeAddress("roles", "reserver", desk.reserver());
        vm.serializeAddress("roles", "settler", desk.settler());
        string memory roles = vm.serializeAddress("roles", "quoteSigner", desk.quoteSigner());

        vm.serializeUint("limits", "maxOrder", desk.maxOrder());
        vm.serializeUint("limits", "maxOpenOrders", desk.maxOpenOrders());
        // A string: wei amounts can exceed what a JSON number holds exactly in JavaScript.
        vm.serializeString("limits", "gasDrip", vm.toString(uint256(desk.gasDrip())));
        string memory limits = vm.serializeUint("limits", "maxSettlesPerHour", desk.maxSettlesPerHour());

        string memory k = "deployment";
        vm.serializeUint(k, "chainId", block.chainid);
        vm.serializeAddress(k, "desk", address(desk));
        vm.serializeBytes32(k, "deployTx", vm.envBytes32("DEPLOY_TX"));
        vm.serializeUint(k, "deployBlock", vm.envUint("DEPLOY_BLOCK"));
        vm.serializeAddress(k, "token", address(TOKEN));
        vm.serializeAddress(k, "underlying", address(USDC));
        vm.serializeBytes32(k, "domainSeparator", desk.DOMAIN_SEPARATOR());
        vm.serializeBytes32(k, "runtimeCodeHash", address(desk).codehash);
        vm.serializeString(k, "roles", roles);
        string memory json = vm.serializeString(k, "limits", limits);

        string memory out = vm.envString("DEPLOYMENT_OUT");
        require(!vm.exists(out), string.concat(out, " exists; move it away first"));
        vm.writeJson(json, out);
        console2.log("wrote", out);
    }
}
