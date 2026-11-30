// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.28;

/// @notice SCALE compact encoding of unsigned integers.
library ScaleCodec {
    function compactU128(uint128 v) internal pure returns (bytes memory) {
        if (v < 1 << 6) return abi.encodePacked(uint8(v << 2));
        if (v < 1 << 14) return _le((uint256(v) << 2) | 1, 2);
        if (v < 1 << 30) return _le((uint256(v) << 2) | 2, 4);
        uint256 n = 4;
        while (n < 16 && v >> (8 * n) != 0) n++;
        return abi.encodePacked(uint8(((n - 4) << 2) | 3), _le(v, n));
    }

    function _le(uint256 v, uint256 n) private pure returns (bytes memory out) {
        out = new bytes(n);
        for (uint256 i; i < n; i++) {
            out[i] = bytes1(uint8(v >> (8 * i)));
        }
    }
}
