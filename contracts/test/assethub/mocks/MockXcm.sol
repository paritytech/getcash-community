// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.28;

import {IXcm} from "../../../src/interfaces/IXcm.sol";

contract MockXcm is IXcm {
    bytes public lastMessage;
    Weight public lastWeight;
    uint256 public calls;
    bool public shouldRevert;

    function setRevert(bool v) external {
        shouldRevert = v;
    }

    function weighMessage(bytes calldata) external pure returns (Weight memory) {
        return Weight(123, 456);
    }

    function execute(bytes calldata message, Weight calldata weight) external {
        require(!shouldRevert, "xcm");
        lastMessage = message;
        lastWeight = weight;
        calls++;
    }

    function send(bytes calldata, bytes calldata) external pure {}
}
