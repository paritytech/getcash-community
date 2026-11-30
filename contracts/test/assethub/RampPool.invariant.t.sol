// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {RampPool} from "../../src/assethub/RampPool.sol";
import {MockERC20} from "./mocks/MockERC20.sol";
import {MockXcm} from "./mocks/MockXcm.sol";

contract PoolHandler is Test {
    RampPool public pool;
    address public fronter = address(0xF0);
    address public router = address(0xB0);
    address public token = address(0xC0FFEE);
    address[3] public actors = [address(0xA1), address(0xA2), address(0xA3)];
    uint64 public constant MAX_ID = 12;

    struct Snap {
        bool seen;
        RampPool.State state;
        address beneficiary;
        address token;
        uint128 amount;
    }

    mapping(uint64 => Snap) public snaps;
    mapping(uint64 => bool) public closed; // left Fronted at some point

    function init(RampPool p) external {
        pool = p;
    }

    function front(uint64 id, uint256 who, uint128 amount) external {
        id = uint64(bound(id, 1, MAX_ID));
        amount = uint128(bound(amount, 1e6, 400e6));
        vm.prank(fronter);
        try pool.front(id, actors[who % 3], token, amount) {} catch {}
        _snap();
    }

    function settle(uint64 id, uint256 who, uint128 amount, bool matching, bool manual) external {
        id = uint64(bound(id, 1, MAX_ID));
        (, address b, address t, uint128 a,) = pool.deposits(id);
        if (matching && b != address(0)) {
            who = 0;
            amount = a;
        } else {
            amount = uint128(bound(amount, 1e6, 400e6));
        }
        address ben = matching && b != address(0) ? b : actors[who % 3];
        if (manual) {
            vm.prank(pool.owner());
            try pool.settleManually(id, ben, token, matching && b != address(0) ? a : amount) {} catch {}
        } else {
            vm.prank(router);
            try pool.settle(
                id, ben, matching && b != address(0) ? t : token, matching && b != address(0) ? a : amount
            ) {}
                catch {}
        }
        _snap();
    }

    function warp(uint256 dt) external {
        vm.warp(block.timestamp + bound(dt, 0, 3 hours));
    }

    function unpause() external {
        vm.prank(pool.owner());
        pool.unpauseFronting();
    }

    function _snap() internal {
        for (uint64 id = 1; id <= MAX_ID; id++) {
            (RampPool.State s, address b, address t, uint128 a,) = pool.deposits(id);
            if (s != RampPool.State.Fronted && s != RampPool.State.None) closed[id] = true;
            Snap storage sn = snaps[id];
            if (s == RampPool.State.Settled && !sn.seen) snaps[id] = Snap(true, s, b, t, a);
        }
    }

    function check() external view returns (uint256 sumFronted, uint256 sumUnsettled, bool settledStable) {
        settledStable = true;
        for (uint64 id = 1; id <= MAX_ID; id++) {
            (RampPool.State s, address b, address t, uint128 a,) = pool.deposits(id);
            if (s == RampPool.State.Fronted) {
                sumFronted += a;
                if (closed[id]) settledStable = false;
            }
            Snap memory sn = snaps[id];
            if (sn.seen && (s != sn.state || b != sn.beneficiary || t != sn.token || a != sn.amount)) {
                settledStable = false;
            }
        }
        for (uint256 i; i < 3; i++) {
            sumUnsettled += pool.unsettledFrontedTo(actors[i]);
        }
    }
}

contract RampPoolInvariantTest is Test {
    RampPool pool;
    PoolHandler h;

    function setUp() public {
        vm.warp(10 days);
        MockERC20 dotUsd = new MockERC20("dotUSD");
        MockERC20 local = new MockERC20("USDC");
        h = new PoolHandler();
        pool = new RampPool(address(this), dotUsd, h.router(), new MockXcm());
        dotUsd.mint(address(pool), 1_000_000e6);
        local.mint(address(pool), 1_000_000e6);
        pool.setFronter(h.fronter());
        pool.setToken(h.token(), address(local), true);
        pool.setLimits(
            RampPool.Limits({
                minFront: 1e6,
                maxPerDeposit: 400e6,
                maxOpenExposure: 1000e6,
                maxPerBeneficiaryDay: 1_000_000e6,
                maxFrontsPerBeneficiaryDay: 1000,
                maxFrontedPerHour: 1_000_000e6,
                firstFrontCap: 400e6,
                largeFront: 200e6,
                largeFrontExposureBps: 8000,
                floatReserve: 0,
                maxSettleSilence: 2 hours
            })
        );
        pool.transferOwnership(address(h));
        vm.prank(address(h));
        pool.acceptOwnership();
        h.init(pool);
        targetContract(address(h));
        bytes4[] memory sels = new bytes4[](4);
        sels[0] = PoolHandler.front.selector;
        sels[1] = PoolHandler.settle.selector;
        sels[2] = PoolHandler.warp.selector;
        sels[3] = PoolHandler.unpause.selector;
        targetSelector(FuzzSelector(address(h), sels));
    }

    function invariant_exposure() public view {
        (uint256 sumFronted, uint256 sumUnsettled, bool stable) = h.check();
        assertEq(pool.openExposure(), sumFronted);
        assertLe(pool.openExposure(), 1000e6);
        assertEq(sumUnsettled, pool.openExposure());
        assertTrue(stable);
    }
}
