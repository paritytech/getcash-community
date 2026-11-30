// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.28;

import {ISwapRouter02} from "../../../src/ethereum/IExternal.sol";
import {MockERC20} from "./MockERC20.sol";

contract MockSwapRouter is ISwapRouter02 {
    /// @dev USDC units (6 decimals) paid per 1 ether.
    uint256 public usdcPerEth = 2000e6;
    bool public shouldRevert;

    function setRate(uint256 rate) external {
        usdcPerEth = rate;
    }

    function setShouldRevert(bool v) external {
        shouldRevert = v;
    }

    function exactInputSingle(ExactInputSingleParams calldata p) external payable returns (uint256 out) {
        require(!shouldRevert, "swap");
        require(msg.value == p.amountIn, "value");
        out = p.amountIn * usdcPerEth / 1 ether;
        require(out >= p.amountOutMinimum, "Too little received");
        MockERC20(p.tokenOut).mint(p.recipient, out);
    }
}
