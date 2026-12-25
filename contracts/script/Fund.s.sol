// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {ConfidentialDesk} from "../src/ConfidentialDesk.sol";
import {DeskScript, console2} from "./DeskScript.sol";

/// @notice Owner's preparation after the deployment: test dollars wrapped into cUSDCMock, the desk approved as operator,
///         gas for drips and for the two hot keys. Run it through script/fund.sh. The encrypted `deposit` that follows
///         needs the relayer and is done by the TypeScript scripts.
/// @dev Sends only what is missing, so it can be run again. The one exception is the wrap: an encrypted balance cannot
///      be read here, so every run wraps INVENTORY again. Set INVENTORY=0 to skip it.
contract Fund is DeskScript {
    uint256 internal constant DESK_GAS = 0.01 ether; // 20 drips
    uint256 internal constant RESERVER_GAS = 0.005 ether;
    uint256 internal constant SETTLER_GAS = 0.005 ether;
    uint256 internal constant OPERATOR_DAYS = 60;

    function run() external onlyChain97 {
        _checkPreconditions();
        Roles memory r = _roles();
        string memory json = vm.readFile(vm.envString("DEPLOYMENT_OUT"));
        ConfidentialDesk desk = ConfidentialDesk(payable(vm.parseJsonAddress(json, ".desk")));
        require(desk.owner() == r.owner && address(desk.token()) == address(TOKEN), "not our desk");

        uint256 inventory = vm.envOr("INVENTORY", DEMO_INVENTORY);
        require(inventory <= 1_000_000e6, "INVENTORY is in base units of 6 decimals");

        _broadcastAsOwner(r.owner);
        if (inventory != 0) {
            uint256 have = USDC.balanceOf(r.owner);
            if (have < inventory) USDC.mint(r.owner, inventory - have);
            USDC.approve(address(TOKEN), inventory);
            TOKEN.wrap(r.owner, inventory);
        }
        if (!TOKEN.isOperator(r.owner, address(desk))) {
            TOKEN.setOperator(address(desk), uint48(block.timestamp + OPERATOR_DAYS * 1 days));
        }
        _topUp(address(desk), DESK_GAS);
        _topUp(r.reserver, RESERVER_GAS);
        _topUp(r.settler, SETTLER_GAS);
        vm.stopBroadcast();
        console2.log("wrapped (base units)", inventory);
    }

    function _topUp(address to, uint256 target) private {
        if (to.balance >= target) return;
        (bool ok,) = to.call{value: target - to.balance}("");
        require(ok, "gas transfer failed");
    }
}
