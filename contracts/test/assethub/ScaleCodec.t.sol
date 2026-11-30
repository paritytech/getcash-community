// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {ScaleCodec} from "../../src/assethub/ScaleCodec.sol";

contract ScaleCodecTest is Test {
    function test_vectors() public pure {
        assertEq(ScaleCodec.compactU128(0), hex"00");
        assertEq(ScaleCodec.compactU128(1), hex"04");
        assertEq(ScaleCodec.compactU128(63), hex"fc");
        assertEq(ScaleCodec.compactU128(64), hex"0101");
        assertEq(ScaleCodec.compactU128(16383), hex"fdff");
        assertEq(ScaleCodec.compactU128(16384), hex"02000100");
        assertEq(ScaleCodec.compactU128((1 << 30) - 1), hex"feffffff");
        assertEq(ScaleCodec.compactU128(1 << 30), hex"0300000040");
        assertEq(ScaleCodec.compactU128(type(uint128).max), hex"33ffffffffffffffffffffffffffffffff");
        assertEq(ScaleCodec.compactU128(1_000_000_000_000), hex"070010a5d4e8");
    }
}
