// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.28;

/// @notice Subset of the Snowbridge V2 Gateway used by the Router.
/// @dev Source: Snowfork/snowbridge contracts/src/v2/IGateway.sol and Gateway.sol.
/// - `assets[i] = abi.encode(uint8 kind, address token, uint128 amount)`; only kind 0 (native
///   ERC20) is accepted as input. The token must be registered and approved to the Gateway.
/// - Ether has no asset kind: `msg.value - executionFee - relayerFee` is carried as ether and
///   lands in the XCM holding register on Asset Hub. `msg.value >= executionFee + relayerFee`.
/// - The nonce is not returned; it is emitted in `OutboundMessageAccepted` and readable through
///   `v2_outboundNonce()` right after the call.
interface IGatewayV2 {
    enum OperatingMode {
        Normal,
        RejectingOutboundMessages
    }

    function v2_sendMessage(
        bytes calldata xcm,
        bytes[] calldata assets,
        bytes calldata claimer,
        uint128 executionFee,
        uint128 relayerFee
    ) external payable;

    function v2_outboundNonce() external view returns (uint64);

    function operatingMode() external view returns (OperatingMode);

    function isTokenRegistered(address token) external view returns (bool);
}
