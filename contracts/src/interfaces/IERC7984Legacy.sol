// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {euint64} from "encrypted-types/EncryptedTypes.sol";

/// @title IERC7984Legacy
/// @notice The functions CipherRamp uses on the `cUSDCMock` deployed on chain 97: a port of OpenZeppelin Confidential
///         Contracts 0.5.3 with the older operator model. Its selectors differ from OpenZeppelin `master`, so the
///         current `IERC7984` must not be used here. test/fork checks every selector against the deployed code.
interface IERC7984Legacy {
    /// @dev 0x5bebed7e. Moves all of `amount` or 0; the caller and the token must both be allowed on `amount`.
    function confidentialTransfer(address to, euint64 amount) external returns (euint64 transferred);

    /// @dev 0xeb3155b5. As above, pulling from `from`, who must have made the caller an operator.
    function confidentialTransferFrom(address from, address to, euint64 amount) external returns (euint64 transferred);

    /// @dev 0xd4febb96.
    function setOperator(address operator, uint48 until) external;

    /// @dev 0x344ff101.
    function confidentialBalanceOf(address account) external view returns (euint64);

    /// @dev 0xbf376c7a. Turns public `underlying` tokens into a confidential balance of `to`.
    function wrap(address to, uint256 amount) external returns (euint64);
}
