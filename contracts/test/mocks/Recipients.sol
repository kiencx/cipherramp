// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {externalEuint64} from "encrypted-types/EncryptedTypes.sol";
import {ConfidentialDesk} from "../../src/ConfidentialDesk.sol";

/// @notice Refuses gas.
contract Rejector {
    receive() external payable {
        revert("no");
    }
}

/// @notice Burns all the gas it is given.
contract GasBurner {
    receive() external payable {
        while (true) {}
    }
}

/// @notice Reports how much gas its `receive` starts with. Needs about 1,200 gas.
contract GasMeter {
    event Received(uint256 gasAtEntry);

    receive() external payable {
        emit Received(gasleft());
    }
}

/// @notice Counts its payments, as a small wallet contract might: about 6,000 gas once the counter is not zero.
contract CountingWallet {
    uint256 public received = 1;

    receive() external payable {
        ++received;
    }
}

/// @notice Writes a new storage slot, which costs more than 20,000 gas.
contract HungryWallet {
    uint256 public last;

    receive() external payable {
        last = msg.value;
    }
}

/// @notice Calls back into the desk while receiving its drip and reports the revert selector.
/// @dev Uses an event, not storage: the desk forwards only 10,000 gas.
contract Reenterer {
    enum Target {
        Settle,
        Expire,
        Reserve
    }

    event ReentryResult(bool success, bytes4 selector);

    ConfidentialDesk private immutable desk;
    Target private immutable target;

    constructor(ConfidentialDesk desk_, Target target_) {
        (desk, target) = (desk_, target_);
    }

    receive() external payable {
        bytes memory data;
        if (target == Target.Settle) data = abi.encodeCall(ConfidentialDesk.settle, (bytes32(uint256(2)), "n2"));
        else if (target == Target.Expire) data = abi.encodeCall(ConfidentialDesk.expire, (bytes32(uint256(2))));
        else data = _reserveCall();
        (bool ok, bytes memory ret) = address(desk).call(data);
        emit ReentryResult(ok, bytes4(ret));
    }

    function _reserveCall() private view returns (bytes memory) {
        return abi.encodeCall(
            ConfidentialDesk.reserve,
            (
                bytes32(uint256(3)),
                address(this),
                address(this),
                uint48(block.timestamp + 45 minutes),
                0,
                "q",
                externalEuint64.wrap("h"),
                ""
            )
        );
    }
}

/// @notice An owner contract that calls `withdrawGas` again while it is being paid.
contract GreedyOwner {
    ConfidentialDesk public desk;
    bool public reentered;
    bytes4 public selector;

    function setDesk(ConfidentialDesk desk_) external {
        desk = desk_;
    }

    function exec(bytes calldata data) external {
        (bool ok, bytes memory ret) = address(desk).call(data);
        if (!ok) {
            assembly {
                revert(add(ret, 32), mload(ret))
            }
        }
    }

    receive() external payable {
        if (reentered) return;
        reentered = true;
        (, bytes memory ret) = address(desk).call(abi.encodeCall(ConfidentialDesk.withdrawGas, (1)));
        selector = bytes4(ret);
    }
}

/// @notice Records what the desk's state looks like in the middle of a token call.
contract StateProbe {
    ConfidentialDesk public immutable desk;
    ConfidentialDesk.Status public status;
    bool public used;
    uint32 public openOrders;
    bytes32 public freeHandle;

    constructor(ConfidentialDesk desk_) {
        desk = desk_;
    }

    function observe(bytes32 orderId, bytes32 nullifier) external {
        status = desk.getOrder(orderId).status;
        used = desk.paymentUsed(nullifier);
        openOrders = desk.openOrders();
        freeHandle = abi.decode(_raw(), (bytes32));
    }

    function _raw() private view returns (bytes memory ret) {
        (, ret) = address(desk).staticcall(abi.encodeWithSignature("free()"));
    }
}
