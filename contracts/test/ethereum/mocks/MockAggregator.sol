// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.28;

import {IAggregatorV3} from "../../../src/ethereum/IExternal.sol";

contract MockAggregator is IAggregatorV3 {
    int256 public answer = 2000e8;
    uint256 public updatedAt;
    bool public shouldRevert;

    constructor() {
        updatedAt = block.timestamp;
    }

    function set(int256 answer_, uint256 updatedAt_) external {
        answer = answer_;
        updatedAt = updatedAt_;
    }

    function setShouldRevert(bool v) external {
        shouldRevert = v;
    }

    function decimals() external pure returns (uint8) {
        return 8;
    }

    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        require(!shouldRevert, "oracle");
        return (1, answer, updatedAt, updatedAt, 1);
    }
}
