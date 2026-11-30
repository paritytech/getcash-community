// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.28;

import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";
import {IGatewayV2} from "../interfaces/IGatewayV2.sol";
import {IRampPool} from "../interfaces/IRampPool.sol";
import {ISwapRouter02, IAggregatorV3} from "./IExternal.sol";
import {Forwarder} from "./Forwarder.sol";
import {ForwarderFactory} from "./ForwarderFactory.sol";

/// @notice Receives deposits from Forwarders and bridges them to the Asset Hub RampPool through
/// the Snowbridge V2 Gateway. Holds nothing between calls and has no function that moves funds
/// out except bridging and `refund` (which only touches Forwarders).
contract InboundRouter is Ownable2Step, ReentrancyGuard, Pausable {
    using SafeERC20 for IERC20;
    using SafeCast for uint256;

    IGatewayV2 public immutable gateway;
    ForwarderFactory public immutable factory;
    address public immutable usdc;
    address public immutable weth;
    ISwapRouter02 public immutable swapRouter;
    IAggregatorV3 public immutable ethUsd;

    address public guardian;
    address public feeRecipient;
    uint64 public depositId;
    uint256 public minDeposit;
    uint256 public constant SWAP_GAS = 300_000;
    uint256 public maxSlippageBps = 50;
    uint256 public maxEthBridgeFee;
    uint256 public minEthDeposit;
    uint128 public minExecutionFee;
    uint128 public minRelayerFee;
    uint256 public maxStaleness = 1 hours;
    uint24 public poolFee = 500;
    bytes public xcmPrefix;
    bytes public xcmSuffix;
    bytes public claimer;

    mapping(address token => bool) public allowedToken;
    mapping(address token => uint256) public flatFee;
    mapping(address account => bool) public isTrigger;

    event DepositRouted(
        uint64 indexed id,
        uint64 nonce,
        address indexed forwarder,
        address indexed beneficiary,
        address token,
        uint128 amount
    );
    event AllowedTokenSet(address indexed token, bool allowed);
    event FlatFeeSet(address indexed token, uint256 fee);
    event FeeRecipientSet(address recipient);
    event MinDepositSet(uint256 minDeposit);
    event MaxSlippageSet(uint256 bps);
    event MaxStalenessSet(uint256 seconds_);
    event MaxEthBridgeFeeSet(uint256 fee);
    event MinEthDepositSet(uint256 minDeposit);
    event MinBridgeFeesSet(uint128 executionFee, uint128 relayerFee);
    event PoolFeeSet(uint24 fee);
    event XcmTemplateSet(bytes prefix, bytes suffix);
    event ClaimerSet(bytes claimer);
    event TriggerSet(address indexed account, bool allowed);
    event GuardianSet(address indexed guardian);
    event Refunded(address indexed forwarder, address indexed token, address indexed to);

    error NotForwarder();
    error TokenNotAllowed();
    error BadValue();
    error FeeTooHigh();
    error FeeTooLow();
    error BelowMinDeposit();
    error BridgeHalted();
    error NotGuardianOrOwner();
    error InvalidParam();
    error InsufficientGas();
    error NotConfigured();

    constructor(
        address owner_,
        IGatewayV2 gateway_,
        ForwarderFactory factory_,
        address usdc_,
        address weth_,
        ISwapRouter02 swapRouter_,
        IAggregatorV3 ethUsd_
    ) Ownable(owner_) {
        if (
            address(gateway_) == address(0) || address(factory_) == address(0) || usdc_ == address(0)
                || weth_ == address(0) || address(swapRouter_) == address(0) || address(ethUsd_) == address(0)
        ) revert InvalidParam();
        gateway = gateway_;
        factory = factory_;
        usdc = usdc_;
        weth = weth_;
        swapRouter = swapRouter_;
        ethUsd = ethUsd_;
    }

    // ---------------------------------------------------------------- routing

    function route(address beneficiary, bytes32 topUpId, address token, uint128 executionFee, uint128 relayerFee)
        external
        payable
        nonReentrant
        whenNotPaused
    {
        _checkForwarder(beneficiary, topUpId);
        if (!allowedToken[token]) revert TokenNotAllowed();
        if (msg.value != uint256(executionFee) + relayerFee) revert BadValue();

        uint256 before = IERC20(token).balanceOf(address(this));
        IERC20(token).safeTransferFrom(msg.sender, address(this), IERC20(token).balanceOf(msg.sender));
        uint256 net = _takeFee(token, IERC20(token).balanceOf(address(this)) - before);

        _bridge(beneficiary, token, net, executionFee, relayerFee, msg.value);
    }

    function routeEth(address beneficiary, bytes32 topUpId, uint128 executionFee, uint128 relayerFee)
        external
        payable
        nonReentrant
        whenNotPaused
    {
        _checkForwarder(beneficiary, topUpId);
        uint256 fees = uint256(executionFee) + relayerFee;
        if (fees * 20 > msg.value || fees > maxEthBridgeFee) revert FeeTooHigh();
        uint256 swapIn = msg.value - fees;
        // Checked before the swap so a small deposit cannot pass the swap and then fail on minDeposit.
        if (swapIn == 0 || swapIn < minEthDeposit) revert BelowMinDeposit();

        uint256 got = _trySwap(swapIn);
        if (got == 0) {
            // Swap skipped or failed: bridge the raw ETH.
            _bridge(beneficiary, address(0), swapIn, executionFee, relayerFee, msg.value);
        } else {
            _bridge(beneficiary, usdc, _takeFee(usdc, got), executionFee, relayerFee, fees);
        }
    }

    /// @dev Returns the USDC received, or 0 if the oracle is unusable or the swap reverts.
    function _trySwap(uint256 amountIn) private returns (uint256) {
        uint256 minOut = _minOut(amountIn);
        if (minOut == 0) return 0;
        // Stops a caller choosing gas so the swap fails and falls back to raw ETH.
        if (gasleft() < SWAP_GAS + 50_000) revert InsufficientGas();
        uint256 before = IERC20(usdc).balanceOf(address(this));
        try swapRouter.exactInputSingle{value: amountIn, gas: SWAP_GAS}(
            ISwapRouter02.ExactInputSingleParams(weth, usdc, poolFee, address(this), amountIn, minOut, 0)
        ) {}
        catch {
            return 0;
        }
        return IERC20(usdc).balanceOf(address(this)) - before;
    }

    /// @dev USDC (6 decimals) floor for `amountIn` wei, or 0 on stale, non-positive or reverting oracle.
    function _minOut(uint256 amountIn) private view returns (uint256) {
        try ethUsd.latestRoundData() returns (uint80, int256 answer, uint256, uint256 updatedAt, uint80) {
            if (answer <= 0 || updatedAt > block.timestamp || block.timestamp - updatedAt > maxStaleness) return 0;
            try ethUsd.decimals() returns (uint8 dec) {
                if (dec > 30) return 0;
                uint256 usd = amountIn * uint256(answer) / 10 ** (12 + dec);
                return usd * (10_000 - maxSlippageBps) / 10_000;
            } catch {
                return 0;
            }
        } catch {
            return 0;
        }
    }

    function _takeFee(address token, uint256 received) private returns (uint256 net) {
        uint256 fee = flatFee[token];
        if (fee * 20 > received) revert FeeTooHigh();
        net = received - fee;
        if (net == 0 || net < minDeposit) revert BelowMinDeposit();
        if (fee != 0) IERC20(token).safeTransfer(feeRecipient, fee);
    }

    /// @param token address(0) bridges raw ETH.
    function _bridge(
        address beneficiary,
        address token,
        uint256 amount,
        uint128 executionFee,
        uint128 relayerFee,
        uint256 value
    ) private {
        if (xcmPrefix.length == 0 || claimer.length == 0) revert NotConfigured();
        // The trigger picks fees; a floor stops it sending a message no relayer will deliver.
        if (executionFee < minExecutionFee || relayerFee < minRelayerFee) revert FeeTooLow();
        if (gateway.operatingMode() != IGatewayV2.OperatingMode.Normal) revert BridgeHalted();
        uint128 amt = amount.toUint128();
        uint64 id = ++depositId;

        bytes[] memory assets;
        if (token == address(0)) {
            assets = new bytes[](0);
        } else {
            IERC20(token).forceApprove(address(gateway), amt);
            assets = new bytes[](1);
            assets[0] = abi.encode(uint8(0), token, amt);
        }
        bytes memory xcm =
            bytes.concat(xcmPrefix, abi.encodeCall(IRampPool.settle, (id, beneficiary, token, amt)), xcmSuffix);

        gateway.v2_sendMessage{value: value}(xcm, assets, claimer, executionFee, relayerFee);
        emit DepositRouted(id, gateway.v2_outboundNonce(), msg.sender, beneficiary, token, amt);
    }

    function _checkForwarder(address beneficiary, bytes32 topUpId) private view {
        if (msg.sender != factory.predict(beneficiary, topUpId)) revert NotForwarder();
    }

    // ------------------------------------------------------------------ admin

    function pause() external {
        if (msg.sender != guardian && msg.sender != owner()) revert NotGuardianOrOwner();
        _pause();
    }

    function unpause() external onlyOwner {
        _unpause();
    }

    /// @notice Recovers whatever a Forwarder holds to `to`. token address(0) means ETH.
    function refund(address beneficiary, bytes32 topUpId, address token, address payable to) external onlyOwner {
        if (to == address(0)) revert InvalidParam();
        address forwarder = factory.predict(beneficiary, topUpId);
        Forwarder(payable(forwarder)).refund(token, to);
        emit Refunded(forwarder, token, to);
    }

    function setGuardian(address guardian_) external onlyOwner {
        guardian = guardian_;
        emit GuardianSet(guardian_);
    }

    function setTrigger(address account, bool allowed) external onlyOwner {
        isTrigger[account] = allowed;
        emit TriggerSet(account, allowed);
    }

    /// @dev Only tokens that transfer exact amounts (USDT is fine while its fee is 0).
    function setAllowedToken(address token, bool allowed) external onlyOwner {
        allowedToken[token] = allowed;
        emit AllowedTokenSet(token, allowed);
    }

    function setFlatFee(address token, uint256 fee) external onlyOwner {
        if (fee != 0 && feeRecipient == address(0)) revert InvalidParam();
        flatFee[token] = fee;
        emit FlatFeeSet(token, fee);
    }

    function setFeeRecipient(address recipient) external onlyOwner {
        if (recipient == address(0)) revert InvalidParam();
        feeRecipient = recipient;
        emit FeeRecipientSet(recipient);
    }

    function setMinDeposit(uint256 value) external onlyOwner {
        minDeposit = value;
        emit MinDepositSet(value);
    }

    function setMaxSlippageBps(uint256 bps) external onlyOwner {
        if (bps > 300) revert InvalidParam();
        maxSlippageBps = bps;
        emit MaxSlippageSet(bps);
    }

    function setMaxEthBridgeFee(uint256 fee) external onlyOwner {
        maxEthBridgeFee = fee;
        emit MaxEthBridgeFeeSet(fee);
    }

    function setMinEthDeposit(uint256 value) external onlyOwner {
        minEthDeposit = value;
        emit MinEthDepositSet(value);
    }

    function setMinBridgeFees(uint128 executionFee, uint128 relayerFee) external onlyOwner {
        minExecutionFee = executionFee;
        minRelayerFee = relayerFee;
        emit MinBridgeFeesSet(executionFee, relayerFee);
    }

    function renounceOwnership() public pure override {
        revert InvalidParam();
    }

    function setMaxStaleness(uint256 seconds_) external onlyOwner {
        maxStaleness = seconds_;
        emit MaxStalenessSet(seconds_);
    }

    function setPoolFee(uint24 fee) external onlyOwner {
        poolFee = fee;
        emit PoolFeeSet(fee);
    }

    function setXcmTemplate(bytes calldata prefix, bytes calldata suffix) external onlyOwner {
        xcmPrefix = prefix;
        xcmSuffix = suffix;
        emit XcmTemplateSet(prefix, suffix);
    }

    function setClaimer(bytes calldata claimer_) external onlyOwner {
        claimer = claimer_;
        emit ClaimerSet(claimer_);
    }
}
