// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.28;

import {SafeERC20, IERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IGatewayV2} from "../../../src/interfaces/IGatewayV2.sol";

contract MockGatewayV2 is IGatewayV2 {
    using SafeERC20 for IERC20;

    uint64 public nonce;
    OperatingMode public operatingMode;

    bytes public lastXcm;
    bytes[] internal _lastAssets;
    bytes public lastClaimer;
    uint256 public lastValue;
    uint128 public lastExecutionFee;
    uint128 public lastRelayerFee;

    function setOperatingMode(OperatingMode mode) external {
        operatingMode = mode;
    }

    function lastAssets() external view returns (bytes[] memory) {
        return _lastAssets;
    }

    function v2_sendMessage(
        bytes calldata xcm,
        bytes[] calldata assets,
        bytes calldata claimer,
        uint128 executionFee,
        uint128 relayerFee
    ) external payable {
        require(operatingMode == OperatingMode.Normal, "halted");
        require(msg.value >= uint256(executionFee) + relayerFee, "fee");
        delete _lastAssets;
        for (uint256 i; i < assets.length; i++) {
            (uint8 kind, address token, uint128 amount) = abi.decode(assets[i], (uint8, address, uint128));
            require(kind == 0, "kind");
            IERC20(token).safeTransferFrom(msg.sender, address(this), amount);
            _lastAssets.push(assets[i]);
        }
        nonce++;
        lastXcm = xcm;
        lastClaimer = claimer;
        lastValue = msg.value;
        lastExecutionFee = executionFee;
        lastRelayerFee = relayerFee;
    }

    function v2_outboundNonce() external view returns (uint64) {
        return nonce;
    }

    function isTokenRegistered(address) external pure returns (bool) {
        return true;
    }
}
