// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.28;

// pallet-xcm precompile on Asset Hub (pallet-revive).
// Source: polkadot-sdk polkadot/xcm/pallet-xcm/precompiles/src/interface/IXcm.sol.
// `message` is a SCALE-encoded VersionedXcm. `execute` runs with the calling contract's account
// as origin.
address constant XCM_PRECOMPILE_ADDRESS = address(0xA0000);

interface IXcm {
    struct Weight {
        uint64 refTime;
        uint64 proofSize;
    }

    function execute(bytes calldata message, Weight calldata weight) external;

    function send(bytes calldata destination, bytes calldata message) external;

    function weighMessage(bytes calldata message) external view returns (Weight memory weight);
}
