// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

interface IInboundRouter {
    function isTrigger(address account) external view returns (bool);

    function route(address beneficiary, bytes32 topUpId, address token, uint128 executionFee, uint128 relayerFee)
        external
        payable;

    function routeEth(address beneficiary, bytes32 topUpId, uint128 executionFee, uint128 relayerFee) external payable;
}

/// @notice EIP-1167 clone implementation. Holds a user's deposit until a trigger flushes it to
/// the Router. The clone has no state: the Router verifies (beneficiary, topUpId) against the
/// clone's address.
contract Forwarder {
    using SafeERC20 for IERC20;

    IInboundRouter public immutable router;

    error NotTrigger();
    error NotRouter();
    error RefundFailed();

    constructor(IInboundRouter router_) {
        router = router_;
    }

    receive() external payable {}

    /// @param executionFee Fee amounts are paid by the trigger as `msg.value`.
    function flush(address beneficiary, bytes32 topUpId, address token, uint128 executionFee, uint128 relayerFee)
        external
        payable
    {
        if (!router.isTrigger(msg.sender)) revert NotTrigger();
        IERC20(token).forceApprove(address(router), IERC20(token).balanceOf(address(this)));
        router.route{value: msg.value}(beneficiary, topUpId, token, executionFee, relayerFee);
    }

    /// @dev Bridge fees come out of the deposited ETH.
    function flushEth(address beneficiary, bytes32 topUpId, uint128 executionFee, uint128 relayerFee) external {
        if (!router.isTrigger(msg.sender)) revert NotTrigger();
        router.routeEth{value: address(this).balance}(beneficiary, topUpId, executionFee, relayerFee);
    }

    /// @param token address(0) refunds ETH.
    function refund(address token, address payable to) external {
        if (msg.sender != address(router)) revert NotRouter();
        if (token == address(0)) {
            (bool ok,) = to.call{value: address(this).balance}("");
            if (!ok) revert RefundFailed();
        } else {
            IERC20(token).safeTransfer(to, IERC20(token).balanceOf(address(this)));
        }
    }
}
