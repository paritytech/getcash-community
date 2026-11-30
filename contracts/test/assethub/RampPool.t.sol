// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {RampPool} from "../../src/assethub/RampPool.sol";
import {ScaleCodec} from "../../src/assethub/ScaleCodec.sol";
import {MockERC20} from "./mocks/MockERC20.sol";
import {MockXcm} from "./mocks/MockXcm.sol";

contract RampPoolTest is Test {
    RampPool pool;
    MockERC20 dotUsd;
    MockERC20 localUsdc;
    MockERC20 localEth;
    MockXcm xcm;

    address owner = makeAddr("owner");
    address guardian = makeAddr("guardian");
    address fronterAddr = makeAddr("fronter");
    address router = makeAddr("router");
    address treasury = makeAddr("treasury");
    address alice = makeAddr("alice"); // seasoned: one settled deposit
    address bob = makeAddr("bob"); // fresh
    address usdc = address(0xC0FFEE);

    uint64 nextId = 1000;

    function setUp() public {
        vm.warp(10 days);
        dotUsd = new MockERC20("dotUSD");
        localUsdc = new MockERC20("USDC");
        localEth = new MockERC20("WETH");
        xcm = new MockXcm();
        pool = new RampPool(owner, dotUsd, router, xcm);
        dotUsd.mint(address(pool), 10_000e6);
        localUsdc.mint(address(pool), 10_000e6);
        localEth.mint(address(pool), 10_000e6);

        vm.startPrank(owner);
        pool.setFronter(fronterAddr);
        pool.setGuardian(guardian);
        pool.setTreasury(treasury);
        pool.setToken(usdc, address(localUsdc), true);
        pool.setToken(address(0), address(localEth), false);
        pool.setLimits(_limits());
        pool.setOutLimits(_outLimits());
        pool.setOutFee(1e6);
        bytes[] memory segs = new bytes[](4);
        segs[0] = hex"aa";
        segs[1] = hex"bbbb";
        segs[2] = hex"cc";
        segs[3] = hex"dd";
        uint8[] memory slots = new uint8[](3);
        slots[1] = 1;
        pool.setOutTemplate(usdc, segs, slots);
        vm.stopPrank();

        // season alice, then move to a fresh day so her buckets are empty
        _front(alice, 10e6);
        _settle(nextId - 1, alice, usdc, 10e6);
        vm.warp(block.timestamp + 1 days);
    }

    function _limits() internal pure returns (RampPool.Limits memory l) {
        l = RampPool.Limits({
            minFront: 10e6,
            maxPerDeposit: 500e6,
            maxOpenExposure: 1000e6,
            maxPerBeneficiaryDay: 500e6,
            maxFrontsPerBeneficiaryDay: 3,
            maxFrontedPerHour: 600e6,
            firstFrontCap: 100e6,
            largeFront: 300e6,
            largeFrontExposureBps: 5000,
            floatReserve: 100e6,
            maxSettleSilence: 1 hours
        });
    }

    function _outLimits() internal pure returns (RampPool.OutLimits memory l) {
        l = RampPool.OutLimits({
            minOut: 1e6,
            maxPerWithdrawal: 500e6,
            maxPerAccountDay: 600e6,
            maxWithdrawalsPerAccountDay: 3,
            maxOutflowPerHour: 1000e6,
            largeOut: 300e6,
            largeOutBudgetBps: 5000
        });
    }

    function _setLimits(RampPool.Limits memory l) internal {
        vm.prank(owner);
        pool.setLimits(l);
    }

    function _setOutLimits(RampPool.OutLimits memory l) internal {
        vm.prank(owner);
        pool.setOutLimits(l);
    }

    function _front(address who, uint128 amt) internal returns (uint64 id) {
        id = nextId++;
        vm.prank(fronterAddr);
        pool.front(id, who, usdc, amt);
    }

    function _settle(uint64 id, address who, address token, uint128 amt) internal {
        vm.prank(router);
        pool.settle(id, who, token, amt);
    }

    function _expectFront(bytes4 sel, address who, uint128 amt) internal {
        uint64 id = nextId++;
        vm.prank(fronterAddr);
        vm.expectRevert(sel);
        pool.front(id, who, usdc, amt);
    }

    function _state(uint64 id) internal view returns (RampPool.State s) {
        (s,,,,) = pool.deposits(id);
    }

    // ------------------------------------------------------------ front

    function test_front_happy() public {
        uint64 id = _front(bob, 50e6);
        assertEq(uint8(_state(id)), uint8(RampPool.State.Fronted));
        assertEq(dotUsd.balanceOf(bob), 50e6);
        assertEq(pool.openExposure(), 50e6);
        assertEq(pool.openCount(), 1);
        assertEq(pool.unsettledFrontedTo(bob), 50e6);
    }

    function test_front_roleAndPause() public {
        vm.expectRevert(RampPool.NotFronter.selector);
        pool.front(1, bob, usdc, 10e6);
        vm.prank(guardian);
        pool.pauseFronting();
        _expectFront(RampPool.FrontingIsPaused.selector, bob, 10e6);
        vm.prank(owner);
        pool.unpauseFronting();
        _front(bob, 10e6);
    }

    function test_front_notNoneAndTokens() public {
        uint64 id = _front(bob, 10e6);
        vm.prank(fronterAddr);
        vm.expectRevert(RampPool.AlreadyHandled.selector);
        pool.front(id, bob, usdc, 10e6);
        vm.prank(fronterAddr);
        vm.expectRevert(RampPool.NotStable.selector);
        pool.front(1, bob, address(0), 10e6);
        vm.prank(fronterAddr);
        vm.expectRevert(RampPool.NotStable.selector);
        pool.front(1, bob, address(0xBEEF), 10e6);
    }

    function test_front_minAndMax() public {
        _expectFront(RampPool.BelowMin.selector, alice, 10e6 - 1);
        _front(alice, 10e6);
        RampPool.Limits memory l = _limits();
        l.maxPerDeposit = 200e6;
        _setLimits(l);
        _expectFront(RampPool.AboveMax.selector, alice, 200e6 + 1);
        _front(alice, 200e6);
    }

    function test_front_firstFrontCap() public {
        _expectFront(RampPool.FirstFrontCap.selector, bob, 100e6 + 1);
        _front(bob, 100e6);
        _front(alice, 101e6); // seasoned beneficiary is not capped
    }

    function test_front_beneficiaryDayAmount() public {
        RampPool.Limits memory l = _limits();
        l.maxPerBeneficiaryDay = 100e6;
        l.maxSettleSilence = 30 days;
        _setLimits(l);
        _front(alice, 60e6);
        _expectFront(RampPool.BeneficiaryDayAmount.selector, alice, 40e6 + 1);
        _front(alice, 40e6);
        vm.warp(block.timestamp + 1 days);
        _front(alice, 40e6);
    }

    function test_front_beneficiaryDayCount() public {
        RampPool.Limits memory l = _limits();
        l.maxSettleSilence = 30 days;
        _setLimits(l);
        _front(alice, 10e6);
        _front(alice, 10e6);
        _front(alice, 10e6);
        _expectFront(RampPool.BeneficiaryDayCount.selector, alice, 10e6);
        vm.warp(block.timestamp + 1 days);
        _front(alice, 10e6);
    }

    function test_front_hourly() public {
        RampPool.Limits memory l = _limits();
        l.maxFrontedPerHour = 100e6;
        l.maxSettleSilence = 1 days;
        _setLimits(l);
        _front(alice, 60e6);
        _expectFront(RampPool.HourlyCap.selector, alice, 40e6 + 1);
        _front(alice, 40e6);
        vm.warp(block.timestamp + 1 hours);
        _front(bob, 10e6);
    }

    function test_front_exposureCap() public {
        RampPool.Limits memory l = _limits();
        l.maxOpenExposure = 100e6;
        l.largeFront = 1000e6;
        _setLimits(l);
        _front(alice, 60e6);
        _expectFront(RampPool.ExposureCap.selector, bob, 40e6 + 1);
        _front(bob, 40e6);
    }

    function test_front_largeRule() public {
        // largeFront 300, cap 1000, bps 5000 -> (exposure + amount) <= 500
        RampPool.Limits memory l = _limits();
        l.maxPerBeneficiaryDay = 1000e6;
        _setLimits(l);
        _front(alice, 100e6);
        _expectFront(RampPool.LargeFrontCap.selector, alice, 400e6 + 1);
        _front(alice, 400e6);
        // small fronts are not subject to the rule
        _front(alice, 10e6);
    }

    function test_front_floatReserve() public {
        RampPool.Limits memory l = _limits();
        l.floatReserve = dotUsd.balanceOf(address(pool)) - 50e6;
        _setLimits(l);
        _expectFront(RampPool.FloatReserve.selector, alice, 50e6 + 1);
        _front(alice, 50e6);
    }

    function test_breaker_stuckFrontTripsDespiteLaterSettle() public {
        uint64 id1 = _front(alice, 10e6);
        vm.warp(block.timestamp + 1 hours); // age == limit still passes
        uint64 id2 = _front(bob, 10e6);
        vm.warp(block.timestamp + 1 hours + 1);
        _expectFront(RampPool.BridgeStalled.selector, alice, 10e6);
        _settle(id2, bob, usdc, 10e6); // genuine settle of a later front does not reset the breaker
        _expectFront(RampPool.BridgeStalled.selector, alice, 10e6);
        _settle(id1, alice, usdc, 10e6); // oldest closed, queue empties
        _front(alice, 10e6);
    }

    function test_breaker_emptyQueueNoStall() public {
        vm.warp(block.timestamp + 10 days);
        _front(alice, 10e6);
    }

    function test_fakeFront_lossBlocksUntilCleared() public {
        uint64 id = _front(bob, 50e6); // fake front on a future id
        address carol = makeAddr("carol");
        _settle(id, carol, usdc, 50e6); // real deposit settles to someone else
        assertEq(pool.unrecoveredLoss(), 50e6);
        assertEq(pool.openExposure(), 0);
        RampPool.Limits memory l = _limits();
        l.maxOpenExposure = 59e6;
        _setLimits(l);
        vm.prank(owner);
        pool.unpauseFronting();
        _expectFront(RampPool.ExposureCap.selector, alice, 10e6);
        vm.prank(owner);
        pool.clearLoss();
        assertEq(pool.unrecoveredLoss(), 0);
        _front(alice, 10e6);
    }

    function test_settle_unknownTokenParks() public {
        vm.expectEmit(true, false, false, true);
        emit RampPool.SettleParked(1, bob, address(0xBEEF), 1e6);
        _settle(1, bob, address(0xBEEF), 1e6);
        assertEq(uint8(_state(1)), uint8(RampPool.State.Parked));
        vm.prank(router);
        pool.settle(1, bob, address(0xBEEF), 1e6); // router replay does not revert
        vm.prank(fronterAddr);
        vm.expectRevert(RampPool.AlreadyHandled.selector);
        pool.front(1, bob, usdc, 10e6);
        vm.prank(owner);
        vm.expectRevert(RampPool.PayoutFailed.selector);
        pool.settleManually(1, bob, address(0xBEEF), 1e6);
        vm.prank(owner);
        pool.settleManually(1, bob, usdc, 1e6);
        assertEq(uint8(_state(1)), uint8(RampPool.State.Settled));
        assertEq(dotUsd.balanceOf(bob), 1e6);
        vm.prank(router);
        vm.expectEmit(address(pool));
        emit RampPool.SettleDuplicate(1, bob, usdc, 1e6);
        pool.settle(1, bob, usdc, 1e6); // router redelivery does not revert or pay
        assertEq(dotUsd.balanceOf(bob), 1e6);
        vm.prank(owner);
        vm.expectRevert(RampPool.AlreadySettled.selector);
        pool.settleManually(1, bob, usdc, 1e6);
    }

    function test_queueScanIsBounded() public {
        RampPool.Limits memory l = _limits();
        l.minFront = 1e6;
        l.maxFrontsPerBeneficiaryDay = 1000;
        l.firstFrontCap = 1000e6;
        _setLimits(l);
        address u = makeAddr("u");
        uint64 first = _front(u, 1e6);
        uint256 start = pool.queueHead();
        for (uint256 i; i < 99; ++i) _settle(_front(u, 1e6), u, usdc, 1e6);
        assertEq(pool.queueHead(), start);
        _settle(first, u, usdc, 1e6);
        assertEq(pool.queueHead(), start + pool.QUEUE_SCAN());
        // A head left on a closed entry must not trip the breaker.
        vm.warp(block.timestamp + 2 hours);
        _front(u, 1e6);
        assertEq(pool.queueHead(), start + 2 * pool.QUEUE_SCAN());
        pool.advanceQueue(1000);
        assertEq(pool.queueHead(), start + 100);
    }

    function test_writeOff() public {
        uint64 id = _front(bob, 10e6);
        vm.warp(block.timestamp + 2 hours);
        _expectFront(RampPool.BridgeStalled.selector, alice, 10e6);
        vm.prank(fronterAddr);
        vm.expectRevert();
        pool.writeOff(id);
        vm.prank(owner);
        pool.writeOff(id);
        assertEq(pool.openExposure(), 0);
        assertEq(pool.openCount(), 0);
        assertEq(pool.unsettledFrontedTo(bob), 0);
        assertEq(pool.unrecoveredLoss(), 10e6);
        assertEq(uint8(_state(id)), uint8(RampPool.State.Parked));
        _front(alice, 10e6); // breaker clear
        vm.prank(owner);
        vm.expectRevert(RampPool.NotFronted.selector);
        pool.writeOff(id);
        _settle(id, bob, usdc, 10e6); // late arrival parks, pays nothing
        assertEq(uint8(_state(id)), uint8(RampPool.State.Parked));
    }

    function test_setOutFeeCapped() public {
        vm.prank(owner);
        vm.expectRevert(RampPool.AboveMax.selector);
        pool.setOutFee(uint256(type(uint128).max) + 1);
    }

    function test_settle_payoutFailureParks() public {
        MockERC20 empty = new MockERC20("EMPTY");
        vm.prank(owner);
        pool.setToken(address(0xD00D), address(empty), false);
        _settle(1, bob, address(0xD00D), 5e6);
        assertEq(uint8(_state(1)), uint8(RampPool.State.Parked));
        empty.mint(address(pool), 5e6);
        vm.prank(owner);
        pool.settleManually(1, bob, address(0xD00D), 5e6);
        assertEq(empty.balanceOf(bob), 5e6);
    }

    function test_settle_frontedParksOnMismatchWithBadToken() public {
        uint64 id = _front(bob, 20e6);
        _settle(id, bob, address(0xBEEF), 20e6);
        assertEq(uint8(_state(id)), uint8(RampPool.State.Parked));
        assertEq(pool.openExposure(), 0);
        assertEq(pool.unrecoveredLoss(), 20e6);
        assertTrue(pool.frontingPaused());
    }

    function test_front_firstFrontCapCumulative() public {
        _front(bob, 60e6);
        _front(bob, 40e6);
        _expectFront(RampPool.FirstFrontCap.selector, bob, 10e6);
    }

    function test_constructorZeroChecks() public {
        vm.expectRevert(RampPool.ZeroAddress.selector);
        new RampPool(owner, MockERC20(address(0)), router, xcm);
        vm.expectRevert(RampPool.ZeroAddress.selector);
        new RampPool(owner, dotUsd, address(0), xcm);
        vm.expectRevert(RampPool.ZeroAddress.selector);
        new RampPool(owner, dotUsd, router, MockXcm(address(0)));
    }

    function test_setToken_stableNeedsLocal() public {
        vm.prank(owner);
        vm.expectRevert(RampPool.ZeroAddress.selector);
        pool.setToken(usdc, address(0), true);
    }

    function test_renounceDisabled() public {
        vm.prank(owner);
        vm.expectRevert(RampPool.RenounceDisabled.selector);
        pool.renounceOwnership();
    }

    // ------------------------------------------------------------ settle

    function test_settle_roles() public {
        vm.expectRevert(RampPool.NotRouter.selector);
        pool.settle(1, bob, usdc, 1e6);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, router));
        vm.prank(router);
        pool.settleManually(1, bob, usdc, 1e6);
        vm.prank(owner);
        pool.settleManually(1, bob, usdc, 1e6);
        assertEq(dotUsd.balanceOf(bob), 1e6);
    }

    function test_settle_none_paysDotUsd() public {
        _settle(1, bob, usdc, 40e6);
        assertEq(dotUsd.balanceOf(bob), 40e6);
        assertEq(localUsdc.balanceOf(bob), 0);
        assertEq(uint8(_state(1)), uint8(RampPool.State.Settled));
    }

    function test_settle_beforeFront() public {
        _settle(1, bob, usdc, 40e6);
        vm.prank(fronterAddr);
        vm.expectRevert(RampPool.AlreadyHandled.selector);
        pool.front(1, bob, usdc, 40e6);
        assertEq(pool.openExposure(), 0);
    }

    function test_settle_floatShortPaysRaw() public {
        RampPool.Limits memory l = _limits();
        l.floatReserve = dotUsd.balanceOf(address(pool)) - 50e6;
        _setLimits(l);
        _settle(1, bob, usdc, 50e6); // exactly allowed
        assertEq(dotUsd.balanceOf(bob), 50e6);
        _settle(2, bob, usdc, 1); // 1 unit over
        assertEq(dotUsd.balanceOf(bob), 50e6);
        assertEq(localUsdc.balanceOf(bob), 1);
    }

    function test_settle_rawEth() public {
        _settle(1, bob, address(0), 3e6);
        assertEq(localEth.balanceOf(bob), 3e6);
        assertEq(dotUsd.balanceOf(bob), 0);
    }

    function test_settle_twiceIsNoOp() public {
        _settle(1, bob, usdc, 1e6);
        uint64 id = _front(bob, 10e6);
        _settle(id, bob, usdc, 10e6);
        uint256 bal = dotUsd.balanceOf(bob);
        uint256 exposure = pool.openExposure();
        _settle(1, bob, usdc, 1e6);
        _settle(id, bob, usdc, 10e6);
        assertEq(dotUsd.balanceOf(bob), bal);
        assertEq(pool.openExposure(), exposure);
    }

    function test_settle_frontedMatch() public {
        uint64 id = _front(bob, 50e6);
        uint256 poolBal = dotUsd.balanceOf(address(pool));
        _settle(id, bob, usdc, 50e6);
        assertEq(uint8(_state(id)), uint8(RampPool.State.Settled));
        assertEq(pool.openExposure(), 0);
        assertEq(pool.openCount(), 0);
        assertEq(pool.unsettledFrontedTo(bob), 0);
        assertEq(pool.settledCount(bob), 1);
        assertEq(dotUsd.balanceOf(address(pool)), poolBal); // no second payment
        assertEq(dotUsd.balanceOf(bob), 50e6);
        assertFalse(pool.frontingPaused());
    }

    function test_settle_frontedMismatch() public {
        uint64 id = _front(bob, 50e6);
        address carol = makeAddr("carol");
        _settle(id, carol, usdc, 70e6);
        assertEq(dotUsd.balanceOf(carol), 70e6);
        assertEq(dotUsd.balanceOf(bob), 50e6);
        assertEq(pool.openExposure(), 0);
        assertEq(pool.openCount(), 0);
        assertEq(pool.unsettledFrontedTo(bob), 0);
        assertEq(pool.settledCount(bob), 0);
        assertTrue(pool.frontingPaused());
        _expectFront(RampPool.FrontingIsPaused.selector, alice, 10e6);
    }

    function test_settle_mismatchEmits() public {
        uint64 id = _front(bob, 50e6);
        vm.expectEmit(true, false, false, true);
        emit RampPool.FrontMismatch(id, bob, usdc, 50e6, bob, usdc, 51e6);
        _settle(id, bob, usdc, 51e6);
    }

    // ------------------------------------------------------------ withdraw

    function _fundUser(address u, uint256 amt) internal {
        dotUsd.mint(u, amt);
        vm.prank(u);
        dotUsd.approve(address(pool), type(uint256).max);
    }

    function _withdraw(address u, uint128 amt) internal returns (uint64) {
        vm.prank(u);
        return pool.withdraw(usdc, amt, bytes20(u), 1e6);
    }

    function _expectWithdraw(address u, uint128 amt, bytes4 sel) internal {
        vm.prank(u);
        vm.expectRevert(sel);
        pool.withdraw(usdc, amt, bytes20(u), 1e6);
    }

    function test_withdraw_happy() public {
        address u = makeAddr("user");
        _fundUser(u, 1000e6);
        bytes20 r = bytes20(address(0x1234));
        vm.prank(u);
        uint64 wid = pool.withdraw(usdc, 100e6, r, 1e6);
        assertEq(wid, 1);
        bytes memory c = ScaleCodec.compactU128(100e6);
        assertEq(xcm.lastMessage(), abi.encodePacked(hex"aa", c, hex"bbbb", r, hex"cc", c, hex"dd"));
        (uint64 rt, uint64 ps) = xcm.lastWeight();
        assertEq(rt, 123);
        assertEq(ps, 456);
        assertEq(dotUsd.balanceOf(u), 1000e6 - 101e6);
        (address acc,, uint128 amt, uint128 fee, bytes20 rec, RampPool.WithdrawalState s) = pool.withdrawals(1);
        assertEq(acc, u);
        assertEq(amt, 100e6);
        assertEq(fee, 1e6);
        assertEq(rec, r);
        assertEq(uint8(s), uint8(RampPool.WithdrawalState.Sent));
    }

    function test_withdraw_maxFee() public {
        address u = makeAddr("user");
        _fundUser(u, 1000e6);
        vm.prank(u);
        vm.expectRevert(RampPool.FeeAboveMax.selector);
        pool.withdraw(usdc, 10e6, bytes20(u), 1e6 - 1);
        vm.prank(u);
        pool.withdraw(usdc, 10e6, bytes20(u), 1e6);
    }

    function test_withdraw_paused() public {
        address u = makeAddr("user");
        _fundUser(u, 1000e6);
        vm.prank(guardian);
        pool.pauseOutbound();
        _expectWithdraw(u, 10e6, RampPool.OutboundIsPaused.selector);
        vm.prank(owner);
        pool.unpauseOutbound();
        _withdraw(u, 10e6);
    }

    function test_withdraw_badTokenAndNoTemplate() public {
        address u = makeAddr("user");
        _fundUser(u, 1000e6);
        vm.startPrank(u);
        vm.expectRevert(RampPool.NotStable.selector);
        pool.withdraw(address(0), 10e6, bytes20(u), 1e6);
        vm.stopPrank();
        vm.prank(owner);
        pool.setToken(address(0xBEEF), address(localUsdc), true);
        vm.prank(u);
        vm.expectRevert(RampPool.NoTemplate.selector);
        pool.withdraw(address(0xBEEF), 10e6, bytes20(u), 1e6);
    }

    function test_withdraw_minMax() public {
        address u = makeAddr("user");
        _fundUser(u, 5000e6);
        RampPool.OutLimits memory l = _outLimits();
        l.largeOut = 1000e6;
        _setOutLimits(l);
        _expectWithdraw(u, 1e6 - 1, RampPool.BelowMin.selector);
        _withdraw(u, 1e6);
        _expectWithdraw(u, 500e6 + 1, RampPool.AboveMax.selector);
        _withdraw(u, 500e6);
    }

    function test_withdraw_accountDay() public {
        address u = makeAddr("user");
        _fundUser(u, 5000e6);
        _withdraw(u, 500e6);
        _expectWithdraw(u, 100e6 + 1, RampPool.AccountDayAmount.selector);
        _withdraw(u, 100e6);
        vm.warp(block.timestamp + 1 days);
        _withdraw(u, 1e6);
    }

    function test_withdraw_accountCount() public {
        address u = makeAddr("user");
        _fundUser(u, 5000e6);
        _withdraw(u, 1e6);
        _withdraw(u, 1e6);
        _withdraw(u, 1e6);
        _expectWithdraw(u, 1e6, RampPool.AccountDayCount.selector);
    }

    function test_withdraw_hourlyAndLarge() public {
        RampPool.OutLimits memory l = _outLimits();
        l.maxOutflowPerHour = 100e6;
        l.largeOut = 1000e6;
        _setOutLimits(l);
        address u = makeAddr("user");
        address v = makeAddr("user2");
        _fundUser(u, 5000e6);
        _fundUser(v, 5000e6);
        _withdraw(u, 60e6);
        _expectWithdraw(v, 40e6 + 1, RampPool.HourlyCap.selector);
        _withdraw(v, 40e6);
        vm.warp(block.timestamp + 1 hours);
        _withdraw(v, 40e6);

        // large rule: amount > largeOut needs outflow <= 50% of hourly budget
        l.maxOutflowPerHour = 1000e6;
        l.largeOut = 100e6;
        _setOutLimits(l);
        vm.warp(block.timestamp + 1 hours);
        _withdraw(u, 100e6);
        _withdraw(v, 100e6);
        _expectWithdraw(u, 301e6, RampPool.LargeOutCap.selector);
        _withdraw(u, 300e6);
    }

    function test_withdraw_unsettledLock() public {
        address c = makeAddr("carol");
        uint64 id = _front(c, 100e6);
        vm.prank(c);
        dotUsd.approve(address(pool), type(uint256).max);
        _expectWithdraw(c, 1e6, RampPool.InsufficientBalance.selector);
        dotUsd.mint(c, 50e6); // balance 150, locked 100
        _expectWithdraw(c, 50e6, RampPool.InsufficientBalance.selector); // 50 + fee 1 > 50
        _withdraw(c, 49e6);
        _settle(id, c, usdc, 100e6);
        assertEq(pool.unsettledFrontedTo(c), 0);
        _withdraw(c, 50e6);
    }

    function test_withdraw_inventory() public {
        address u = makeAddr("user");
        _fundUser(u, 5000e6);
        vm.startPrank(owner);
        pool.withdrawToTreasury(address(localUsdc), 10_000e6 - 100e6);
        vm.stopPrank();
        _expectWithdraw(u, 100e6 + 1, RampPool.InsufficientInventory.selector);
        _withdraw(u, 100e6);
    }

    function test_withdraw_xcmRevertRevertsAll() public {
        address u = makeAddr("user");
        _fundUser(u, 1000e6);
        xcm.setRevert(true);
        vm.prank(u);
        vm.expectRevert(RampPool.XcmFailed.selector);
        pool.withdraw(usdc, 10e6, bytes20(u), 1e6);
        assertEq(dotUsd.balanceOf(u), 1000e6);
        assertEq(pool.withdrawalCount(), 0);
        assertEq(pool.outDayAmount(u, block.timestamp / 1 days), 0);
        assertEq(pool.outHour(block.timestamp / 1 hours), 0);
    }

    function test_refund_once() public {
        address u = makeAddr("user");
        _fundUser(u, 1000e6);
        uint64 wid = _withdraw(u, 100e6);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, u));
        vm.prank(u);
        pool.refundWithdrawal(wid);
        vm.startPrank(owner);
        pool.refundWithdrawal(wid);
        assertEq(dotUsd.balanceOf(u), 1000e6);
        vm.expectRevert(RampPool.NotSent.selector);
        pool.refundWithdrawal(wid);
        vm.expectRevert(RampPool.NotSent.selector);
        pool.refundWithdrawal(99);
        vm.stopPrank();
    }

    // ------------------------------------------------------------ admin

    function test_template_validation() public {
        bytes[] memory segs = new bytes[](2);
        uint8[] memory slots = new uint8[](2);
        vm.startPrank(owner);
        vm.expectRevert(RampPool.BadTemplate.selector);
        pool.setOutTemplate(usdc, segs, slots);
        segs = new bytes[](3);
        slots[0] = 2;
        vm.expectRevert(RampPool.BadTemplate.selector);
        pool.setOutTemplate(usdc, segs, slots);
        vm.stopPrank();
    }

    function test_withdrawToTreasury() public {
        vm.prank(owner);
        pool.withdrawToTreasury(address(dotUsd), 5e6);
        assertEq(dotUsd.balanceOf(treasury), 5e6);
        vm.prank(owner);
        pool.setTreasury(address(0));
        vm.prank(owner);
        vm.expectRevert(RampPool.NoTreasury.selector);
        pool.withdrawToTreasury(address(dotUsd), 1);
    }

    function test_roles_ownerOnly() public {
        address x = makeAddr("x");
        bytes memory unauth = abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, x);
        bytes[] memory segs = new bytes[](1);
        uint8[] memory slots = new uint8[](0);
        vm.startPrank(x);
        vm.expectRevert(unauth);
        pool.setLimits(_limits());
        vm.expectRevert(unauth);
        pool.setOutLimits(_outLimits());
        vm.expectRevert(unauth);
        pool.setOutFee(1);
        vm.expectRevert(unauth);
        pool.setToken(usdc, address(localUsdc), true);
        vm.expectRevert(unauth);
        pool.setOutTemplate(usdc, segs, slots);
        vm.expectRevert(unauth);
        pool.setFronter(x);
        vm.expectRevert(unauth);
        pool.setGuardian(x);
        vm.expectRevert(unauth);
        pool.setTreasury(x);
        vm.expectRevert(unauth);
        pool.unpauseFronting();
        vm.expectRevert(unauth);
        pool.unpauseOutbound();
        vm.expectRevert(unauth);
        pool.withdrawToTreasury(address(dotUsd), 1);
        vm.expectRevert(unauth);
        pool.refundWithdrawal(1);
        vm.expectRevert(unauth);
        pool.settleManually(1, bob, usdc, 1);
        vm.expectRevert(unauth);
        pool.clearLoss();
        vm.stopPrank();
    }

    function test_roles_guardianOnly() public {
        vm.startPrank(owner);
        vm.expectRevert(RampPool.NotGuardian.selector);
        pool.pauseFronting();
        vm.expectRevert(RampPool.NotGuardian.selector);
        pool.pauseOutbound();
        vm.stopPrank();
    }
}
