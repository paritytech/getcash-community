// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.28;

/// @notice The Asset Hub pool entry point that Snowbridge calls through the Router's XCM.
/// @dev The Router appends `abi.encodeCall(IRampPool.settle, ...)` to its XCM template. The
/// calldata is always 4 + 4 * 32 = 132 bytes, so the template's SCALE length prefix is constant.
/// `token` is the Ethereum token address; `address(0)` means raw ETH, which is never fronted.
interface IRampPool {
    function settle(uint64 id, address beneficiary, address token, uint128 amount) external;
}
