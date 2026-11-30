// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.28;

import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";

/// @notice Deploys one deterministic Forwarder clone per (beneficiary, topUpId).
contract ForwarderFactory {
    address public immutable implementation;

    event ForwarderDeployed(address indexed forwarder, address indexed beneficiary, bytes32 topUpId);

    error ImplementationZero();
    error AddressMismatch();

    constructor(address implementation_) {
        if (implementation_ == address(0)) revert ImplementationZero();
        implementation = implementation_;
    }

    /// @notice Idempotent: returns the existing clone if already deployed.
    function deploy(address beneficiary, bytes32 topUpId) external returns (address forwarder) {
        forwarder = predict(beneficiary, topUpId);
        if (forwarder.code.length != 0) return forwarder;
        if (Clones.cloneDeterministic(implementation, _salt(beneficiary, topUpId)) != forwarder) {
            revert AddressMismatch();
        }
        emit ForwarderDeployed(forwarder, beneficiary, topUpId);
    }

    function predict(address beneficiary, bytes32 topUpId) public view returns (address) {
        return Clones.predictDeterministicAddress(implementation, _salt(beneficiary, topUpId), address(this));
    }

    function _salt(address beneficiary, bytes32 topUpId) private pure returns (bytes32) {
        return keccak256(abi.encode(beneficiary, topUpId));
    }
}
