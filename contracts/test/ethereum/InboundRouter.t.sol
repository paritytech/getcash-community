// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.28;

import {Test, Vm} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {IGatewayV2} from "../../src/interfaces/IGatewayV2.sol";
import {IRampPool} from "../../src/interfaces/IRampPool.sol";
import {ISwapRouter02, IAggregatorV3} from "../../src/ethereum/IExternal.sol";
import {Forwarder, IInboundRouter} from "../../src/ethereum/Forwarder.sol";
import {ForwarderFactory} from "../../src/ethereum/ForwarderFactory.sol";
import {InboundRouter} from "../../src/ethereum/InboundRouter.sol";
import {MockERC20, FeeOnTransferToken, USDTLike} from "./mocks/MockERC20.sol";
import {MockGatewayV2} from "./mocks/MockGatewayV2.sol";
import {MockSwapRouter} from "./mocks/MockSwapRouter.sol";
import {MockAggregator} from "./mocks/MockAggregator.sol";

contract InboundRouterTest is Test {
    address owner = makeAddr("owner");
    address guardian = makeAddr("guardian");
    address trigger = makeAddr("trigger");
    address beneficiary = makeAddr("beneficiary");
    address feeRecipient = makeAddr("feeRecipient");
    address weth = makeAddr("weth");
    bytes32 topUpId = keccak256("topup");

    MockERC20 usdc;
    MockGatewayV2 gateway;
    MockSwapRouter swapRouter;
    MockAggregator oracle;
    ForwarderFactory factory;
    InboundRouter router;
    Forwarder forwarder;

    bytes constant PREFIX = hex"0314aabbcc";
    bytes constant SUFFIX = hex"ddee";
    uint128 constant EXEC = 0.001 ether;
    uint128 constant RELAY = 0.002 ether;

    event DepositRouted(
        uint64 indexed id,
        uint64 nonce,
        address indexed forwarder,
        address indexed beneficiary,
        address token,
        uint128 amount
    );

    function setUp() public {
        usdc = new MockERC20("USDC");
        gateway = new MockGatewayV2();
        swapRouter = new MockSwapRouter();
        oracle = new MockAggregator();

        uint64 n = vm.getNonce(address(this));
        address predictedRouter = vm.computeCreateAddress(address(this), n + 2);
        Forwarder impl = new Forwarder(IInboundRouter(predictedRouter));
        factory = new ForwarderFactory(address(impl));
        router = new InboundRouter(
            owner,
            IGatewayV2(address(gateway)),
            factory,
            address(usdc),
            weth,
            ISwapRouter02(address(swapRouter)),
            IAggregatorV3(address(oracle))
        );
        assertEq(address(router), predictedRouter);

        vm.startPrank(owner);
        router.setGuardian(guardian);
        router.setTrigger(trigger, true);
        router.setAllowedToken(address(usdc), true);
        router.setFeeRecipient(feeRecipient);
        router.setXcmTemplate(PREFIX, SUFFIX);
        router.setClaimer(hex"c1a1");
        router.setMaxEthBridgeFee(0.01 ether);
        vm.stopPrank();

        forwarder = Forwarder(payable(factory.deploy(beneficiary, topUpId)));
        vm.deal(trigger, 100 ether);
    }

    // --------------------------------------------------------------- helpers

    function _flush(address token, uint256 amount) internal {
        deal(token, address(forwarder), amount);
        vm.prank(trigger);
        forwarder.flush{value: EXEC + RELAY}(beneficiary, topUpId, token, EXEC, RELAY);
    }

    function _flushEth(uint256 amount) internal {
        vm.deal(address(forwarder), amount);
        vm.prank(trigger);
        forwarder.flushEth(beneficiary, topUpId, EXEC, RELAY);
    }

    function _assertEmpty() internal view {
        assertEq(address(router).balance, 0);
        assertEq(usdc.balanceOf(address(router)), 0);
    }

    function _lastAsset() internal view returns (address token, uint128 amount) {
        bytes[] memory a = gateway.lastAssets();
        assertEq(a.length, 1);
        (, token, amount) = abi.decode(a[0], (uint8, address, uint128));
    }

    // ----------------------------------------------------------------- route

    function test_route_bridgesTokenAndEmits() public {
        vm.expectEmit(true, true, true, true, address(router));
        emit DepositRouted(1, 1, address(forwarder), beneficiary, address(usdc), 100e6);
        _flush(address(usdc), 100e6);

        (address t, uint128 a) = _lastAsset();
        assertEq(t, address(usdc));
        assertEq(a, 100e6);
        assertEq(usdc.balanceOf(address(gateway)), 100e6);
        assertEq(gateway.lastValue(), EXEC + RELAY);
        assertEq(gateway.lastExecutionFee(), EXEC);
        assertEq(gateway.lastRelayerFee(), RELAY);
        assertEq(gateway.lastClaimer(), hex"c1a1");
        _assertEmpty();
    }

    function test_route_xcmBytesExact() public {
        _flush(address(usdc), 100e6);
        bytes memory expected =
            bytes.concat(PREFIX, abi.encodeCall(IRampPool.settle, (1, beneficiary, address(usdc), 100e6)), SUFFIX);
        assertEq(gateway.lastXcm(), expected);
        assertEq(abi.encodeCall(IRampPool.settle, (1, beneficiary, address(usdc), 100e6)).length, 132);
    }

    function test_route_idsIncrement() public {
        _flush(address(usdc), 10e6);
        _flush(address(usdc), 10e6);
        assertEq(router.depositId(), 2);
        assertEq(gateway.nonce(), 2);
        assertEq(
            gateway.lastXcm(),
            bytes.concat(PREFIX, abi.encodeCall(IRampPool.settle, (2, beneficiary, address(usdc), 10e6)), SUFFIX)
        );
    }

    function test_route_wrongForwarderReverts() public {
        vm.expectRevert(InboundRouter.NotForwarder.selector);
        router.route(beneficiary, topUpId, address(usdc), 0, 0);

        // A real forwarder claiming a different (beneficiary, topUpId).
        deal(address(usdc), address(forwarder), 1e6);
        vm.prank(trigger);
        vm.expectRevert(InboundRouter.NotForwarder.selector);
        forwarder.flush(makeAddr("other"), topUpId, address(usdc), 0, 0);
    }

    function test_route_tokenNotAllowedReverts() public {
        MockERC20 other = new MockERC20("X");
        deal(address(other), address(forwarder), 10e6);
        vm.prank(trigger);
        vm.expectRevert(InboundRouter.TokenNotAllowed.selector);
        forwarder.flush{value: EXEC + RELAY}(beneficiary, topUpId, address(other), EXEC, RELAY);
    }

    function test_route_badValueReverts() public {
        deal(address(usdc), address(forwarder), 10e6);
        vm.prank(trigger);
        vm.expectRevert(InboundRouter.BadValue.selector);
        forwarder.flush{value: EXEC}(beneficiary, topUpId, address(usdc), EXEC, RELAY);
    }

    function test_route_usdtLikeToken() public {
        USDTLike usdt = new USDTLike();
        vm.prank(owner);
        router.setAllowedToken(address(usdt), true);

        usdt.mint(address(forwarder), 50e6);
        vm.prank(trigger);
        forwarder.flush{value: EXEC + RELAY}(beneficiary, topUpId, address(usdt), EXEC, RELAY);
        // Second round exercises the approve-to-nonzero quirk (leftover allowance must be zero).
        usdt.mint(address(forwarder), 25e6);
        vm.prank(trigger);
        forwarder.flush{value: EXEC + RELAY}(beneficiary, topUpId, address(usdt), EXEC, RELAY);

        assertEq(usdt.balanceOf(address(gateway)), 75e6);
        assertEq(usdt.balanceOf(address(router)), 0);
    }

    function test_route_feeOnTransferRoutesReceived() public {
        FeeOnTransferToken fot = new FeeOnTransferToken();
        vm.prank(owner);
        router.setAllowedToken(address(fot), true);

        fot.mint(address(forwarder), 100e6);
        vm.recordLogs();
        vm.prank(trigger);
        forwarder.flush{value: EXEC + RELAY}(beneficiary, topUpId, address(fot), EXEC, RELAY);

        // Router received 99, gateway pulls 99 and receives 98.01 but the router only knows what it got.
        (, uint128 a) = _lastAsset();
        assertEq(a, 99e6);
        assertEq(fot.balanceOf(address(router)), 0);
    }

    function test_route_flatFeeSentToRecipient() public {
        vm.prank(owner);
        router.setFlatFee(address(usdc), 1e6);
        _flush(address(usdc), 100e6);
        assertEq(usdc.balanceOf(feeRecipient), 1e6);
        (, uint128 a) = _lastAsset();
        assertEq(a, 99e6);
        _assertEmpty();
    }

    function test_route_feeOver5PercentReverts() public {
        vm.prank(owner);
        router.setFlatFee(address(usdc), 5e6 + 1);
        deal(address(usdc), address(forwarder), 100e6);
        vm.prank(trigger);
        vm.expectRevert(InboundRouter.FeeTooHigh.selector);
        forwarder.flush{value: EXEC + RELAY}(beneficiary, topUpId, address(usdc), EXEC, RELAY);

        // Exactly 5% is allowed.
        vm.prank(owner);
        router.setFlatFee(address(usdc), 5e6);
        vm.prank(trigger);
        forwarder.flush{value: EXEC + RELAY}(beneficiary, topUpId, address(usdc), EXEC, RELAY);
    }

    function test_route_belowMinDepositReverts() public {
        vm.prank(owner);
        router.setMinDeposit(10e6);
        deal(address(usdc), address(forwarder), 10e6 - 1);
        vm.prank(trigger);
        vm.expectRevert(InboundRouter.BelowMinDeposit.selector);
        forwarder.flush{value: EXEC + RELAY}(beneficiary, topUpId, address(usdc), EXEC, RELAY);
    }

    function test_route_pausedReverts() public {
        vm.prank(guardian);
        router.pause();
        deal(address(usdc), address(forwarder), 10e6);
        vm.prank(trigger);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        forwarder.flush{value: EXEC + RELAY}(beneficiary, topUpId, address(usdc), EXEC, RELAY);

        vm.deal(address(forwarder), 1 ether);
        vm.prank(trigger);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        forwarder.flushEth(beneficiary, topUpId, EXEC, RELAY);
    }

    function test_route_bridgeHaltedReverts() public {
        gateway.setOperatingMode(IGatewayV2.OperatingMode.RejectingOutboundMessages);
        deal(address(usdc), address(forwarder), 10e6);
        vm.prank(trigger);
        vm.expectRevert(InboundRouter.BridgeHalted.selector);
        forwarder.flush{value: EXEC + RELAY}(beneficiary, topUpId, address(usdc), EXEC, RELAY);
    }

    // -------------------------------------------------------------- routeEth

    function test_routeEth_swapsToUsdc() public {
        // 1 ETH, fees 0.003 -> swapIn 0.997 ETH * 2000 = 1994 USDC
        _flushEth(1 ether);
        (address t, uint128 a) = _lastAsset();
        assertEq(t, address(usdc));
        assertEq(a, uint256(0.997 ether) * 2000e6 / 1 ether);
        assertEq(gateway.lastValue(), EXEC + RELAY);
        assertEq(
            gateway.lastXcm(),
            bytes.concat(PREFIX, abi.encodeCall(IRampPool.settle, (1, beneficiary, address(usdc), a)), SUFFIX)
        );
        _assertEmpty();
    }

    function test_routeEth_flatFeeOnUsdc() public {
        vm.prank(owner);
        router.setFlatFee(address(usdc), 2e6);
        _flushEth(1 ether);
        (, uint128 a) = _lastAsset();
        assertEq(a, uint256(0.997 ether) * 2000e6 / 1 ether - 2e6);
        assertEq(usdc.balanceOf(feeRecipient), 2e6);
        _assertEmpty();
    }

    function _assertRaw(uint256 amount) internal view {
        assertEq(gateway.lastAssets().length, 0);
        assertEq(gateway.lastValue(), amount + EXEC + RELAY);
        assertEq(
            gateway.lastXcm(),
            bytes.concat(
                PREFIX, abi.encodeCall(IRampPool.settle, (1, beneficiary, address(0), uint128(amount))), SUFFIX
            )
        );
        _assertEmpty();
    }

    function test_routeEth_staleOracleFallsBackRaw() public {
        vm.warp(10 days);
        oracle.set(2000e8, block.timestamp - 1 hours - 1);
        _flushEth(1 ether);
        _assertRaw(1 ether - EXEC - RELAY);
    }

    function test_routeEth_freshAtBoundaryStillSwaps() public {
        vm.warp(10 days);
        oracle.set(2000e8, block.timestamp - 1 hours);
        _flushEth(1 ether);
        assertEq(gateway.lastAssets().length, 1);
    }

    function test_routeEth_zeroOrNegativeOracleFallsBackRaw() public {
        oracle.set(0, block.timestamp);
        _flushEth(1 ether);
        _assertRaw(1 ether - EXEC - RELAY);
    }

    function test_routeEth_negativeOracleFallsBackRaw() public {
        oracle.set(-1, block.timestamp);
        _flushEth(1 ether);
        _assertRaw(1 ether - EXEC - RELAY);
    }

    function test_routeEth_revertingOracleFallsBackRaw() public {
        oracle.setShouldRevert(true);
        _flushEth(1 ether);
        _assertRaw(1 ether - EXEC - RELAY);
    }

    function test_routeEth_swapBelowMinOutFallsBackRaw() public {
        swapRouter.setRate(1900e6); // 5% below oracle, slippage cap is 0.5%
        _flushEth(1 ether);
        _assertRaw(1 ether - EXEC - RELAY);
    }

    function test_routeEth_swapRevertFallsBackRaw() public {
        swapRouter.setShouldRevert(true);
        _flushEth(1 ether);
        _assertRaw(1 ether - EXEC - RELAY);
    }

    function test_routeEth_feeOver5PercentReverts() public {
        vm.deal(address(forwarder), 0.05 ether);
        vm.prank(trigger);
        vm.expectRevert(InboundRouter.FeeTooHigh.selector);
        forwarder.flushEth(beneficiary, topUpId, EXEC, RELAY);
    }

    function test_routeEth_largeTriggerFeeReverts() public {
        vm.deal(address(forwarder), 100 ether);
        vm.prank(trigger);
        vm.expectRevert(InboundRouter.FeeTooHigh.selector);
        forwarder.flushEth(beneficiary, topUpId, EXEC, 1 ether); // under 5% but over maxEthBridgeFee
    }

    function test_routeEth_lowGasRevertsInsteadOfFallback() public {
        vm.deal(address(forwarder), 1 ether);
        vm.prank(trigger);
        (bool ok, bytes memory ret) = address(forwarder).call{gas: 250_000}(
            abi.encodeCall(Forwarder.flushEth, (beneficiary, topUpId, EXEC, RELAY))
        );
        assertFalse(ok);
        assertEq(gateway.nonce(), 0);
        if (ret.length >= 4) assertEq(bytes4(ret), InboundRouter.InsufficientGas.selector);
    }

    function test_route_emptyForwarderReverts() public {
        vm.prank(trigger);
        vm.expectRevert(InboundRouter.BelowMinDeposit.selector);
        forwarder.flush{value: EXEC + RELAY}(beneficiary, topUpId, address(usdc), EXEC, RELAY);
    }

    function test_route_feesBelowFloorRevert() public {
        vm.prank(owner);
        router.setMinBridgeFees(EXEC, RELAY);
        deal(address(usdc), address(forwarder), 100e6);
        vm.prank(trigger);
        vm.expectRevert(InboundRouter.FeeTooLow.selector);
        forwarder.flush{value: EXEC + RELAY - 1}(beneficiary, topUpId, address(usdc), EXEC, RELAY - 1);
        vm.prank(trigger);
        forwarder.flush{value: EXEC + RELAY}(beneficiary, topUpId, address(usdc), EXEC, RELAY);
    }

    function test_routeEth_feesBelowFloorRevert() public {
        vm.prank(owner);
        router.setMinBridgeFees(EXEC, RELAY);
        vm.deal(address(forwarder), 1 ether);
        vm.prank(trigger);
        vm.expectRevert(InboundRouter.FeeTooLow.selector);
        forwarder.flushEth(beneficiary, topUpId, 0, 0);
    }

    function test_routeEth_minEthDepositCheckedBeforeSwap() public {
        vm.prank(owner);
        router.setMinEthDeposit(0.5 ether);
        vm.deal(address(forwarder), 0.5 ether); // swap would succeed, still below floor
        vm.prank(trigger);
        vm.expectRevert(InboundRouter.BelowMinDeposit.selector);
        forwarder.flushEth(beneficiary, topUpId, EXEC, RELAY);
    }

    function test_routeEth_minEthDeposit() public {
        swapRouter.setShouldRevert(true);
        vm.prank(owner);
        router.setMinEthDeposit(0.5 ether);
        vm.deal(address(forwarder), 0.5 ether); // swapIn 0.497
        vm.prank(trigger);
        vm.expectRevert(InboundRouter.BelowMinDeposit.selector);
        forwarder.flushEth(beneficiary, topUpId, EXEC, RELAY);
    }

    function test_route_notConfiguredReverts() public {
        deal(address(usdc), address(forwarder), 10e6);
        vm.prank(owner);
        router.setXcmTemplate("", SUFFIX);
        vm.prank(trigger);
        vm.expectRevert(InboundRouter.NotConfigured.selector);
        forwarder.flush{value: EXEC + RELAY}(beneficiary, topUpId, address(usdc), EXEC, RELAY);

        vm.startPrank(owner);
        router.setXcmTemplate(PREFIX, SUFFIX);
        router.setClaimer("");
        vm.stopPrank();
        vm.prank(trigger);
        vm.expectRevert(InboundRouter.NotConfigured.selector);
        forwarder.flush{value: EXEC + RELAY}(beneficiary, topUpId, address(usdc), EXEC, RELAY);
    }

    function test_renounceOwnershipReverts() public {
        vm.prank(owner);
        vm.expectRevert(InboundRouter.InvalidParam.selector);
        router.renounceOwnership();
    }

    function test_flatFeeNeedsRecipientAndRefundNeedsTo() public {
        InboundRouter r = new InboundRouter(
            owner,
            IGatewayV2(address(gateway)),
            factory,
            address(usdc),
            weth,
            ISwapRouter02(address(swapRouter)),
            IAggregatorV3(address(oracle))
        );
        vm.startPrank(owner);
        vm.expectRevert(InboundRouter.InvalidParam.selector);
        r.setFlatFee(address(usdc), 1);
        r.setFlatFee(address(usdc), 0);
        vm.expectRevert(InboundRouter.InvalidParam.selector);
        router.refund(beneficiary, topUpId, address(usdc), payable(address(0)));
        vm.stopPrank();
    }

    function test_constructorZeroAddressesRevert() public {
        IGatewayV2 g = IGatewayV2(address(gateway));
        ISwapRouter02 s = ISwapRouter02(address(swapRouter));
        IAggregatorV3 o = IAggregatorV3(address(oracle));
        address u = address(usdc);
        vm.expectRevert(InboundRouter.InvalidParam.selector);
        new InboundRouter(owner, IGatewayV2(address(0)), factory, u, weth, s, o);
        vm.expectRevert(InboundRouter.InvalidParam.selector);
        new InboundRouter(owner, g, ForwarderFactory(address(0)), u, weth, s, o);
        vm.expectRevert(InboundRouter.InvalidParam.selector);
        new InboundRouter(owner, g, factory, address(0), weth, s, o);
        vm.expectRevert(InboundRouter.InvalidParam.selector);
        new InboundRouter(owner, g, factory, u, address(0), s, o);
        vm.expectRevert(InboundRouter.InvalidParam.selector);
        new InboundRouter(owner, g, factory, u, weth, ISwapRouter02(address(0)), o);
        vm.expectRevert(InboundRouter.InvalidParam.selector);
        new InboundRouter(owner, g, factory, u, weth, s, IAggregatorV3(address(0)));
        vm.expectRevert(ForwarderFactory.ImplementationZero.selector);
        new ForwarderFactory(address(0));
    }

    function test_routeEth_wrongForwarderReverts() public {
        vm.expectRevert(InboundRouter.NotForwarder.selector);
        router.routeEth{value: 1 ether}(beneficiary, topUpId, EXEC, RELAY);
    }

    // ----------------------------------------------------------- roles/admin

    function test_flush_onlyTrigger() public {
        vm.expectRevert(Forwarder.NotTrigger.selector);
        forwarder.flush(beneficiary, topUpId, address(usdc), 0, 0);
        vm.expectRevert(Forwarder.NotTrigger.selector);
        forwarder.flushEth(beneficiary, topUpId, 0, 0);
    }

    function test_refund_onlyOwnerThroughRouter() public {
        deal(address(usdc), address(forwarder), 7e6);
        vm.deal(address(forwarder), 3 ether);

        vm.expectRevert(Forwarder.NotRouter.selector);
        forwarder.refund(address(usdc), payable(beneficiary));

        vm.prank(guardian);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, guardian));
        router.refund(beneficiary, topUpId, address(usdc), payable(beneficiary));

        vm.startPrank(owner);
        router.refund(beneficiary, topUpId, address(usdc), payable(beneficiary));
        router.refund(beneficiary, topUpId, address(0), payable(beneficiary));
        vm.stopPrank();
        assertEq(usdc.balanceOf(beneficiary), 7e6);
        assertEq(beneficiary.balance, 3 ether);
    }

    function test_pause_guardianPausesOnlyOwnerUnpauses() public {
        vm.prank(trigger);
        vm.expectRevert(InboundRouter.NotGuardianOrOwner.selector);
        router.pause();

        vm.prank(guardian);
        router.pause();

        vm.prank(guardian);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, guardian));
        router.unpause();

        vm.prank(owner);
        router.unpause();
        _flush(address(usdc), 1e6);
    }

    function test_setters_onlyOwnerAndBounds() public {
        vm.startPrank(guardian);
        vm.expectRevert();
        router.setAllowedToken(address(1), true);
        vm.expectRevert();
        router.setFlatFee(address(1), 1);
        vm.expectRevert();
        router.setTrigger(guardian, true);
        vm.expectRevert();
        router.setXcmTemplate("", "");
        vm.stopPrank();

        vm.startPrank(owner);
        router.setMaxSlippageBps(300);
        vm.expectRevert(InboundRouter.InvalidParam.selector);
        router.setMaxSlippageBps(301);
        vm.expectRevert(InboundRouter.InvalidParam.selector);
        router.setFeeRecipient(address(0));
        vm.stopPrank();
    }

    function test_factory_predictMatchesDeployedAndIdempotent() public {
        address predicted = factory.predict(beneficiary, topUpId);
        assertEq(address(forwarder), predicted);
        assertGt(predicted.code.length, 0);
        assertEq(factory.deploy(beneficiary, topUpId), predicted);

        address other = factory.predict(beneficiary, keccak256("other"));
        assertTrue(other != predicted);
        assertEq(factory.deploy(beneficiary, keccak256("other")), other);
        assertEq(address(forwarder.router()), address(router));
    }

    // ------------------------------------------------------------------ fuzz

    function testFuzz_route_routerEndsEmptyAndEmitsGatewayAmount(uint96 amount, uint8 feeSeed, uint64 ef, uint64 rf)
        public
    {
        uint256 received = bound(amount, 1, 1e15);
        uint256 fee = bound(feeSeed, 0, 50) * received / 1000; // up to 5%
        uint128 execFee = uint128(bound(ef, 0, 1 ether));
        uint128 relayFee = uint128(bound(rf, 0, 1 ether));
        vm.prank(owner);
        router.setFlatFee(address(usdc), fee);

        deal(address(usdc), address(forwarder), received);
        vm.deal(trigger, uint256(execFee) + relayFee);
        vm.recordLogs();
        vm.prank(trigger);
        forwarder.flush{value: uint256(execFee) + relayFee}(beneficiary, topUpId, address(usdc), execFee, relayFee);

        Vm.Log[] memory logs = vm.getRecordedLogs();
        uint128 emitted;
        for (uint256 i; i < logs.length; i++) {
            if (logs[i].emitter == address(router) && logs[i].topics[0] == DepositRouted.selector) {
                (,, emitted) = abi.decode(logs[i].data, (uint64, address, uint128));
            }
        }
        assertEq(emitted, usdc.balanceOf(address(gateway)));
        assertEq(emitted, received - fee);
        assertEq(address(router).balance, 0);
        assertEq(usdc.balanceOf(address(router)), 0);
    }

    function testFuzz_routeEth_routerEndsEmpty(uint96 amount, bool swapFails) public {
        uint256 value = bound(amount, 1 ether / 10, 1000 ether);
        swapRouter.setShouldRevert(swapFails);
        _flushEth(value);
        assertEq(address(router).balance, 0);
        assertEq(usdc.balanceOf(address(router)), 0);
        assertEq(address(forwarder).balance, 0);
        if (swapFails) {
            assertEq(address(gateway).balance, value);
        } else {
            (, uint128 a) = _lastAsset();
            assertEq(usdc.balanceOf(address(gateway)), a);
        }
    }
}

