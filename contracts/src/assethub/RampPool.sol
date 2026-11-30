// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IRampPool} from "../interfaces/IRampPool.sol";
import {IXcm} from "../interfaces/IXcm.sol";
import {ScaleCodec} from "./ScaleCodec.sol";

/// @notice Asset Hub treasury float: fronts on-ramp deposits, settles them when the bridge lands,
/// and sends off-ramp withdrawals through the XCM precompile.
/// @dev Day and hour limits are fixed windows (`block.timestamp / 1 days`, `/ 1 hours`), so a
/// burst across a window edge can reach twice the limit. All amounts are 6-decimal units.
contract RampPool is IRampPool, Ownable2Step, ReentrancyGuard {
    using SafeERC20 for IERC20;

    enum State {
        None,
        Fronted,
        Settled,
        Parked
    }

    enum WithdrawalState {
        Sent,
        Refunded
    }

    struct Deposit {
        State state;
        address beneficiary;
        address token;
        uint128 amount;
        uint64 frontedAt;
    }

    struct Withdrawal {
        address account;
        address token;
        uint128 amount;
        uint128 fee;
        bytes20 recipient;
        WithdrawalState state;
    }

    struct Limits {
        uint256 minFront;
        uint256 maxPerDeposit;
        uint256 maxOpenExposure;
        uint256 maxPerBeneficiaryDay;
        uint256 maxFrontsPerBeneficiaryDay;
        uint256 maxFrontedPerHour;
        uint256 firstFrontCap;
        uint256 largeFront;
        uint256 largeFrontExposureBps;
        uint256 floatReserve;
        uint256 maxSettleSilence;
    }

    struct OutLimits {
        uint256 minOut;
        uint256 maxPerWithdrawal;
        uint256 maxPerAccountDay;
        uint256 maxWithdrawalsPerAccountDay;
        uint256 maxOutflowPerHour;
        uint256 largeOut;
        uint256 largeOutBudgetBps;
    }

    struct TokenConfig {
        address localToken;
        bool stable;
    }

    struct OutTemplate {
        bytes[] segments;
        uint8[] slots;
    }

    IERC20 public immutable dotUsd;
    address public immutable routerOrigin;
    IXcm public immutable xcm;

    address public guardian;
    address public fronter;
    address public treasury;
    bool public frontingPaused;
    bool public outboundPaused;

    Limits public limits;
    OutLimits public outLimits;
    uint256 public outFee;
    mapping(address ethToken => TokenConfig) public tokens;
    mapping(address ethToken => OutTemplate) private _outTemplates;

    mapping(uint64 id => Deposit) public deposits;
    uint256 public openExposure;
    uint256 public openCount;
    uint64[] public openQueue;
    uint256 public queueHead;
    uint128 public unrecoveredLoss;
    /// @dev Bounds the FIFO head scan per call so settle and front stay within a fixed weight.
    uint256 public constant QUEUE_SCAN = 32;
    /// @dev Friction only: transferable dotUSD bypasses this lock; the exposure caps are the real bound.
    mapping(address => uint256) public unsettledFrontedTo;
    mapping(address => uint256) public settledCount;
    mapping(address => mapping(uint256 day => uint256)) public frontedDayAmount;
    mapping(address => mapping(uint256 day => uint256)) public frontedDayCount;
    mapping(uint256 hour => uint256) public frontedHour;

    mapping(uint64 wid => Withdrawal) public withdrawals;
    uint64 public withdrawalCount;
    mapping(address => mapping(uint256 day => uint256)) public outDayAmount;
    mapping(address => mapping(uint256 day => uint256)) public outDayCount;
    mapping(uint256 hour => uint256) public outHour;

    event DepositFronted(uint64 indexed id, address indexed beneficiary, address token, uint128 amount);
    event DepositSettled(uint64 indexed id, address indexed beneficiary, address token, uint128 amount, State from);
    event FrontMismatch(
        uint64 indexed id,
        address frontedBeneficiary,
        address frontedToken,
        uint128 frontedAmount,
        address beneficiary,
        address token,
        uint128 amount
    );
    event WithdrawalSent(uint64 indexed wid, address indexed account, address token, uint128 amount, bytes20 recipient);
    event WithdrawalRefunded(uint64 indexed wid, address indexed account, uint256 total);
    event LimitsSet(Limits limits);
    event OutLimitsSet(OutLimits limits);
    event OutFeeSet(uint256 fee);
    event TokenSet(address indexed ethToken, address localToken, bool stable);
    event OutTemplateSet(address indexed ethToken);
    event FronterSet(address fronter);
    event GuardianSet(address guardian);
    event TreasurySet(address treasury);
    event SettleParked(uint64 indexed id, address beneficiary, address token, uint128 amount);
    event LossCleared(uint128 amount);
    event SettleDuplicate(uint64 indexed id, address beneficiary, address token, uint128 amount);
    event FrontWrittenOff(uint64 indexed id, address beneficiary, uint128 amount);
    event FrontingPaused();
    event FrontingUnpaused();
    event OutboundPaused();
    event OutboundUnpaused();
    event WithdrawnToTreasury(address indexed asset, uint256 amount);

    error NotGuardian();
    error NotFronter();
    error NotRouter();
    error FrontingIsPaused();
    error OutboundIsPaused();
    error AlreadyHandled();
    error ZeroAddress();
    error PayoutFailed();
    error RenounceDisabled();
    error NotStable();
    error BridgeStalled();
    error BelowMin();
    error AboveMax();
    error FirstFrontCap();
    error BeneficiaryDayAmount();
    error BeneficiaryDayCount();
    error HourlyCap();
    error ExposureCap();
    error LargeFrontCap();
    error FloatReserve();
    error AlreadySettled();
    error FeeAboveMax();
    error AccountDayAmount();
    error AccountDayCount();
    error LargeOutCap();
    error InsufficientBalance();
    error InsufficientInventory();
    error NoTemplate();
    error BadTemplate();
    error NotSent();
    error NoTreasury();
    error XcmFailed();
    error NotFronted();

    modifier onlyGuardian() {
        if (msg.sender != guardian) revert NotGuardian();
        _;
    }

    constructor(address owner_, IERC20 dotUsd_, address routerOrigin_, IXcm xcm_) Ownable(owner_) {
        if (address(dotUsd_) == address(0) || routerOrigin_ == address(0) || address(xcm_) == address(0)) {
            revert ZeroAddress();
        }
        dotUsd = dotUsd_;
        routerOrigin = routerOrigin_;
        xcm = xcm_;
    }

    // ---------------------------------------------------------------- fronting

    function front(uint64 id, address beneficiary, address token, uint128 amount) external nonReentrant {
        if (msg.sender != fronter) revert NotFronter();
        if (frontingPaused) revert FrontingIsPaused();
        Deposit storage d = deposits[id];
        if (d.state != State.None) revert AlreadyHandled();
        if (!tokens[token].stable) revert NotStable();

        Limits memory l = limits;
        uint256 head = _advanceQueue(QUEUE_SCAN);
        if (head < openQueue.length) {
            Deposit storage h = deposits[openQueue[head]];
            if (h.state == State.Fronted && block.timestamp - h.frontedAt > l.maxSettleSilence) revert BridgeStalled();
        }
        if (amount < l.minFront) revert BelowMin();
        if (amount > l.maxPerDeposit) revert AboveMax();
        if (settledCount[beneficiary] == 0 && unsettledFrontedTo[beneficiary] + amount > l.firstFrontCap) {
            revert FirstFrontCap();
        }

        uint256 day = block.timestamp / 1 days;
        uint256 hour = block.timestamp / 1 hours;
        if (frontedDayAmount[beneficiary][day] + amount > l.maxPerBeneficiaryDay) revert BeneficiaryDayAmount();
        if (frontedDayCount[beneficiary][day] + 1 > l.maxFrontsPerBeneficiaryDay) revert BeneficiaryDayCount();
        if (frontedHour[hour] + amount > l.maxFrontedPerHour) revert HourlyCap();

        uint256 exposure = openExposure + unrecoveredLoss + amount;
        if (exposure > l.maxOpenExposure) revert ExposureCap();
        if (amount > l.largeFront && exposure * 10_000 > l.maxOpenExposure * l.largeFrontExposureBps) {
            revert LargeFrontCap();
        }
        if (dotUsd.balanceOf(address(this)) < amount + l.floatReserve) revert FloatReserve();

        d.state = State.Fronted;
        d.beneficiary = beneficiary;
        d.token = token;
        d.amount = amount;
        d.frontedAt = uint64(block.timestamp);
        openQueue.push(id);
        openExposure += amount;
        openCount++;
        unsettledFrontedTo[beneficiary] += amount;
        frontedDayAmount[beneficiary][day] += amount;
        frontedDayCount[beneficiary][day]++;
        frontedHour[hour] += amount;

        dotUsd.safeTransfer(beneficiary, amount);
        emit DepositFronted(id, beneficiary, token, amount);
    }

    /// @dev Never reverts after auth (except for a settled id): a reverting Transact strands bridged
    /// funds in an XCM trap, so unpayable settles are parked for `settleManually`.
    function settle(uint64 id, address beneficiary, address token, uint128 amount) external nonReentrant {
        if (msg.sender != routerOrigin) revert NotRouter();
        _settle(id, beneficiary, token, amount, false);
    }

    function settleManually(uint64 id, address beneficiary, address token, uint128 amount)
        external
        onlyOwner
        nonReentrant
    {
        _settle(id, beneficiary, token, amount, true);
    }

    function _settle(uint64 id, address beneficiary, address token, uint128 amount, bool manual) private {
        Deposit storage d = deposits[id];
        State from = d.state;
        if (from == State.Settled) {
            // A router redelivery must not revert after auth; the bridged funds stay here for ops.
            if (manual) revert AlreadySettled();
            emit SettleDuplicate(id, beneficiary, token, amount);
            return;
        }
        if (from == State.Parked && !manual) {
            emit SettleParked(id, beneficiary, token, amount);
            return;
        }

        bool pay = true;
        if (from == State.Fronted) {
            openExposure -= d.amount;
            openCount--;
            unsettledFrontedTo[d.beneficiary] -= d.amount;
            if (d.beneficiary == beneficiary && d.token == token && d.amount == amount) {
                settledCount[beneficiary]++;
                pay = false;
            } else {
                unrecoveredLoss += d.amount;
                emit FrontMismatch(id, d.beneficiary, d.token, d.amount, beneficiary, token, amount);
                frontingPaused = true;
                emit FrontingPaused();
            }
        } else {
            d.beneficiary = beneficiary;
            d.token = token;
            d.amount = amount;
        }

        State to = State.Settled;
        if (pay && !_tryPayOut(beneficiary, token, amount)) {
            if (manual) revert PayoutFailed();
            to = State.Parked;
            emit SettleParked(id, beneficiary, token, amount);
        }
        d.state = to;
        if (to == State.Settled) emit DepositSettled(id, beneficiary, token, amount, from);

        if (from == State.Fronted) _advanceQueue(QUEUE_SCAN);
    }

    /// @notice Moves the FIFO head past closed entries, at most `max` of them. Anyone may call it.
    function advanceQueue(uint256 max) external returns (uint256) {
        return _advanceQueue(max);
    }

    function _advanceQueue(uint256 max) private returns (uint256 head) {
        head = queueHead;
        uint256 end = openQueue.length;
        for (uint256 i; i < max && head < end && deposits[openQueue[head]].state != State.Fronted; ++i) head++;
        queueHead = head;
    }

    /// @notice Closes a front whose deposit will never arrive. Pays nothing; the amount counts as loss.
    /// If the deposit does arrive later it parks, and the owner decides with `settleManually`.
    function writeOff(uint64 id) external onlyOwner nonReentrant {
        Deposit storage d = deposits[id];
        if (d.state != State.Fronted) revert NotFronted();
        openExposure -= d.amount;
        openCount--;
        unsettledFrontedTo[d.beneficiary] -= d.amount;
        unrecoveredLoss += d.amount;
        d.state = State.Parked;
        emit FrontWrittenOff(id, d.beneficiary, d.amount);
        _advanceQueue(QUEUE_SCAN);
    }

    /// @dev Stablecoins pay dotUSD 1:1 while the float allows, otherwise (and always for ETH) the
    /// bridged local token is sent raw. Returns false instead of reverting.
    function _tryPayOut(address beneficiary, address token, uint128 amount) private returns (bool) {
        TokenConfig memory t = tokens[token];
        if (t.localToken == address(0)) return false;
        address asset = t.localToken;
        if (t.stable && dotUsd.balanceOf(address(this)) >= amount + limits.floatReserve) asset = address(dotUsd);
        // No code-size check: revive asset precompiles have no code. They return a bool, so require
        // one; this also rejects a misconfigured EOA, whose call succeeds with empty data.
        (bool ok, bytes memory data) = asset.call(abi.encodeCall(IERC20.transfer, (beneficiary, amount)));
        return ok && data.length == 32 && abi.decode(data, (bool));
    }

    /// @notice Resets the loss recorded by fronts whose settle did not match.
    function clearLoss() external onlyOwner {
        emit LossCleared(unrecoveredLoss);
        unrecoveredLoss = 0;
    }

    // ---------------------------------------------------------------- off-ramp

    /// @dev The Pool must hold native DOT and bridged ether for off-ramp XCM fees; `outFee` should cover them.
    function withdraw(address token, uint128 amount, bytes20 recipient, uint128 maxFee)
        external
        nonReentrant
        returns (uint64 wid)
    {
        if (outboundPaused) revert OutboundIsPaused();
        uint128 fee = uint128(outFee);
        if (fee > maxFee) revert FeeAboveMax();
        TokenConfig memory t = tokens[token];
        if (!t.stable) revert NotStable();
        OutTemplate storage tpl = _outTemplates[token];
        if (tpl.segments.length == 0) revert NoTemplate();

        _checkAndRecordOut(amount);

        uint256 bal = dotUsd.balanceOf(msg.sender);
        uint256 locked = unsettledFrontedTo[msg.sender];
        if (bal < locked || amount + fee > bal - locked) revert InsufficientBalance();
        if (IERC20(t.localToken).balanceOf(address(this)) < amount) revert InsufficientInventory();

        wid = ++withdrawalCount;
        withdrawals[wid] = Withdrawal(msg.sender, token, amount, fee, recipient, WithdrawalState.Sent);

        dotUsd.safeTransferFrom(msg.sender, address(this), uint256(amount) + fee);

        bytes memory message = _buildMessage(tpl, amount, recipient);
        IXcm.Weight memory w = xcm.weighMessage(message);
        // Low-level call: a call with no return data gets a code-size check, and precompiles may have no code.
        (bool ok,) = address(xcm).call(abi.encodeCall(IXcm.execute, (message, w)));
        if (!ok) revert XcmFailed();
        emit WithdrawalSent(wid, msg.sender, token, amount, recipient);
    }

    function _checkAndRecordOut(uint128 amount) private {
        OutLimits memory l = outLimits;
        if (amount < l.minOut) revert BelowMin();
        if (amount > l.maxPerWithdrawal) revert AboveMax();
        uint256 day = block.timestamp / 1 days;
        uint256 hour = block.timestamp / 1 hours;
        if (outDayAmount[msg.sender][day] + amount > l.maxPerAccountDay) revert AccountDayAmount();
        if (outDayCount[msg.sender][day] + 1 > l.maxWithdrawalsPerAccountDay) revert AccountDayCount();
        uint256 outflow = outHour[hour] + amount;
        if (outflow > l.maxOutflowPerHour) revert HourlyCap();
        if (amount > l.largeOut && outflow * 10_000 > l.maxOutflowPerHour * l.largeOutBudgetBps) {
            revert LargeOutCap();
        }
        outDayAmount[msg.sender][day] += amount;
        outDayCount[msg.sender][day]++;
        outHour[hour] = outflow;
    }

    /// @dev message = seg0 || slot0 || seg1 || ... || segN; slot 0 = compact amount, slot 1 = recipient.
    function _buildMessage(OutTemplate storage tpl, uint128 amount, bytes20 recipient)
        private
        view
        returns (bytes memory message)
    {
        bytes memory compactAmount = ScaleCodec.compactU128(amount);
        uint256 n = tpl.slots.length;
        message = tpl.segments[0];
        for (uint256 i; i < n; i++) {
            message = bytes.concat(
                message, tpl.slots[i] == 0 ? compactAmount : abi.encodePacked(recipient), tpl.segments[i + 1]
            );
        }
    }

    /// @dev Only use with proof from Ethereum that the release failed.
    function refundWithdrawal(uint64 wid) external onlyOwner nonReentrant {
        Withdrawal storage w = withdrawals[wid];
        if (w.account == address(0) || w.state != WithdrawalState.Sent) revert NotSent();
        w.state = WithdrawalState.Refunded;
        uint256 total = uint256(w.amount) + w.fee;
        dotUsd.safeTransfer(w.account, total);
        emit WithdrawalRefunded(wid, w.account, total);
    }

    function outTemplate(address ethToken) external view returns (bytes[] memory, uint8[] memory) {
        OutTemplate storage t = _outTemplates[ethToken];
        return (t.segments, t.slots);
    }

    // ---------------------------------------------------------------- admin

    function renounceOwnership() public pure override {
        revert RenounceDisabled();
    }

    function setLimits(Limits calldata l) external onlyOwner {
        limits = l;
        emit LimitsSet(l);
    }

    function setOutLimits(OutLimits calldata l) external onlyOwner {
        outLimits = l;
        emit OutLimitsSet(l);
    }

    function setOutFee(uint256 fee) external onlyOwner {
        if (fee > type(uint128).max) revert AboveMax();
        outFee = fee;
        emit OutFeeSet(fee);
    }

    function setToken(address ethToken, address localToken, bool stable) external onlyOwner {
        if (stable && localToken == address(0)) revert ZeroAddress();
        tokens[ethToken] = TokenConfig(localToken, stable);
        emit TokenSet(ethToken, localToken, stable);
    }

    function setOutTemplate(address ethToken, bytes[] calldata segments, uint8[] calldata slots) external onlyOwner {
        if (segments.length != slots.length + 1) revert BadTemplate();
        for (uint256 i; i < slots.length; i++) {
            if (slots[i] > 1) revert BadTemplate();
        }
        OutTemplate storage t = _outTemplates[ethToken];
        delete t.segments;
        delete t.slots;
        for (uint256 i; i < segments.length; i++) {
            t.segments.push(segments[i]);
        }
        for (uint256 i; i < slots.length; i++) {
            t.slots.push(slots[i]);
        }
        emit OutTemplateSet(ethToken);
    }

    function setFronter(address a) external onlyOwner {
        fronter = a;
        emit FronterSet(a);
    }

    function setGuardian(address a) external onlyOwner {
        guardian = a;
        emit GuardianSet(a);
    }

    function setTreasury(address a) external onlyOwner {
        treasury = a;
        emit TreasurySet(a);
    }

    function pauseFronting() external onlyGuardian {
        frontingPaused = true;
        emit FrontingPaused();
    }

    function pauseOutbound() external onlyGuardian {
        outboundPaused = true;
        emit OutboundPaused();
    }

    function unpauseFronting() external onlyOwner {
        frontingPaused = false;
        emit FrontingUnpaused();
    }

    function unpauseOutbound() external onlyOwner {
        outboundPaused = false;
        emit OutboundUnpaused();
    }

    function withdrawToTreasury(address asset, uint256 amount) external onlyOwner {
        if (treasury == address(0)) revert NoTreasury();
        IERC20(asset).safeTransfer(treasury, amount);
        emit WithdrawnToTreasury(asset, amount);
    }
}
