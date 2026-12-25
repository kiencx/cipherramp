// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

/// @notice Reference encodings of docs/DESIGN.md sections 6 and 7 and the known answers of appendix A. Test only: the
///         contract never sees a quote or a payment id.
library QuoteVectors {
    struct Quote {
        bytes32 orderId;
        address recipient;
        address checker;
        address token;
        uint64 payout;
        uint64 zatoshi;
        string payTo;
        string memo;
        uint32 payByHeight;
        uint16 minConf;
        uint48 expiry;
        uint96 drip;
        bytes32 salt;
    }

    bytes32 internal constant QUOTE_TYPEHASH = keccak256(
        "Quote(bytes32 orderId,address recipient,address checker,address token,uint64 payout,uint64 zatoshi,"
        "string payTo,string memo,uint32 payByHeight,uint16 minConf,uint48 expiry,uint96 drip,bytes32 salt)"
    );

    address internal constant DESK = 0x00000000000000000000000000000000000D35c0;
    bytes32 internal constant TYPEHASH_ANSWER = 0x647d51e6e5b2640bac90c8bf47fc16992ea2e545d23e73a032c1d64ea3b9ffc8;
    bytes32 internal constant DIGEST_ANSWER = 0xdcf9d94b3900c0556f87fcb1ee954cda203f9142afdaa7288c9b0ed722e1b9fb;
    bytes32 internal constant NULLIFIER_ANSWER = 0x5568824f4ecb0fcfb616b09a79b903697a9c627cbe609d5bca90f1adde68cb3a;

    function domainSeparator(uint256 chainId, address desk) internal pure returns (bytes32) {
        return keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("CipherRamp Desk"),
                keccak256("1"),
                chainId,
                desk
            )
        );
    }

    function hashQuote(bytes32 domain, Quote memory q) internal pure returns (bytes32) {
        bytes memory head = abi.encode(
            QUOTE_TYPEHASH, q.orderId, q.recipient, q.checker, q.token, q.payout, q.zatoshi, keccak256(bytes(q.payTo))
        );
        bytes memory tail = abi.encode(keccak256(bytes(q.memo)), q.payByHeight, q.minConf, q.expiry, q.drip, q.salt);
        return keccak256(abi.encodePacked(hex"1901", domain, keccak256(bytes.concat(head, tail))));
    }

    function exampleQuote() internal pure returns (Quote memory) {
        return Quote({
            orderId: 0xabababababababababababababababababababababababababababababababab,
            recipient: 0x1111111111111111111111111111111111111111,
            checker: 0x2222222222222222222222222222222222222222,
            token: 0xbD875FBC6048461f703691793049Da082CeF9e78,
            payout: 124200,
            zatoshi: 20000,
            payTo: "utest1exampleaddressnotreal",
            memo: "CR1:abababababababababababababababababababababababababababababababab",
            payByHeight: 4771500,
            minConf: 3,
            expiry: 1797913447,
            drip: 500000000000000,
            salt: 0xcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd
        });
    }

    function hmacSha256(bytes32 key, bytes memory message) internal pure returns (bytes32) {
        bytes32 ipad = 0x3636363636363636363636363636363636363636363636363636363636363636;
        bytes32 opad = 0x5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c;
        return sha256(abi.encodePacked(key ^ opad, opad, sha256(abi.encodePacked(key ^ ipad, ipad, message))));
    }

    function payKey(bytes32 kDesk, bytes32 txid, uint8 pool, uint32 index) internal pure returns (bytes32) {
        return hmacSha256(kDesk, abi.encodePacked("cipherramp/pay/v1", txid, pool, index));
    }

    function nullifier(uint256 chainId, address desk, bytes32 txid, uint8 pool, uint32 index, bytes32 payKey_)
        internal
        pure
        returns (bytes32)
    {
        return keccak256(abi.encode(keccak256("cipherramp/nullifier/v1"), chainId, desk, txid, pool, index, payKey_));
    }
}
