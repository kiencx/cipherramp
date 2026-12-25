// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {ConfidentialDesk} from "../../src/ConfidentialDesk.sol";
import {QuoteVectors} from "../QuoteVectors.sol";
import {DeskTestBase} from "./DeskTestBase.sol";

/// @notice T-Q1 and the Solidity half of T-W18. The in-memory stack has chain id 31337, so the desk's own separator is
///         checked here for that chain; test/fork repeats T-Q1 on chain 97 with the desk at the vector's address.
contract DeskVectorsTest is DeskTestBase {
    function test_TQ1_digestAndSignature() public pure {
        assertEq(QuoteVectors.QUOTE_TYPEHASH, QuoteVectors.TYPEHASH_ANSWER);
        bytes32 digest =
            QuoteVectors.hashQuote(QuoteVectors.domainSeparator(97, QuoteVectors.DESK), QuoteVectors.exampleQuote());
        assertEq(digest, QuoteVectors.DIGEST_ANSWER);
        assertEq(
            ecrecover(
                digest,
                28,
                0x248e3e81db1e8c58bb611b0ec6c8bf75020450be2685cfe1ed90a4c7f86ef9c0,
                0x6238d6e4acef50c7dbec6bae126750986d031897debb6fc1293785e635b13873
            ),
            0x1a642f0E3c3aF545E7AcBD38b07251B3990914F1
        );
    }

    function test_TQ1_domainSeparator() public {
        assertEq(desk.DOMAIN_SEPARATOR(), QuoteVectors.domainSeparator(block.chainid, address(desk)));
        deployCodeTo(
            "ConfidentialDesk.sol:ConfidentialDesk",
            abi.encode(address(token), reserver, settler, signer, MAX_ORDER, MAX_OPEN, DRIP, MAX_PER_HOUR),
            QuoteVectors.DESK
        );
        assertEq(
            ConfidentialDesk(payable(QuoteVectors.DESK)).DOMAIN_SEPARATOR(),
            QuoteVectors.domainSeparator(block.chainid, QuoteVectors.DESK)
        );
    }

    function test_TW18_payKeyAndNullifier() public pure {
        bytes32 txid = 0xe7d31f0d00000000000000000000000000000000000000000000000000564f34;
        bytes32 key =
            QuoteVectors.payKey(0x1111111111111111111111111111111111111111111111111111111111111111, txid, 3, 1);
        assertEq(key, 0x7bac6ac5c08bfd08a98157a2ac6fd54dc35b4da4d95554937501c7f258d78d6b);
        assertEq(QuoteVectors.nullifier(97, QuoteVectors.DESK, txid, 3, 1, key), QuoteVectors.NULLIFIER_ANSWER);
    }
}
