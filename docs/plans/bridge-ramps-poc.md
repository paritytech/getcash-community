# Bridge ramps POC: Router (Ethereum) + RampPool (Asset Hub)

Goal: prove the on-ramp with fronting and the off-ramp without fronting, as two small contracts
with tests. The off-chain payout service, the getcash relayer and the app are out of scope here.
The interfaces below are fixed so the two contracts can be built in parallel.

## Decisions for the POC

- **Beneficiary is an Asset Hub H160 (`address`).** The user's account must be mapped in
  pallet-revive. Paying unmapped AccountId32 accounts is a P0 question, not part of this POC.
- **One treasury float.** The Pool owns its dotUSD and bridged tokens. "Fronter" is a role that
  can call `front`, not a separate LP balance. Repaying the fronter means the bridged tokens land
  in the Pool.
- **Decimals.** dotUSD, USDC and USDT all use 6 decimals, so 1 token unit = 1 dotUSD unit. ETH
  is bridged raw and is never converted or fronted.
- **XCM built from templates.** The Router never SCALE-encodes anything at runtime:
  `xcm = xcmPrefix ‖ abi.encodeCall(IRampPool.settle, …) ‖ xcmSuffix`. The settle calldata is
  always 4 + 4×32 = 132 bytes, so the compact length prefix of `Revive::call.data` is constant
  and lives in `xcmPrefix`. The prefix and suffix are produced off-chain (polkadot-api) in the P0
  spike and set once by the owner. The Pool's off-ramp works the same way: owner-set templates
  per token, and the only parts inserted at runtime are the SCALE compact amount and the 20-byte
  recipient.
- **Forwarders are EIP-1167 clones** made with `Clones.cloneDeterministic(impl, salt)`, with
  `salt = keccak256(abi.encode(beneficiary, topUpId))`. The Router verifies the caller with
  `Clones.predictDeterministicAddress(impl, salt, factory)`.
- **ETH route falls back automatically.** `routeEth` tries the oracle-bounded swap to USDC. If
  the swap reverts, the ETH is bridged raw (`token = address(0)` in `settle`) and is never fronted.
- **Fees on the on-ramp.** The relayer pays the Snowbridge fee in ETH (`msg.value`). The Router
  takes a flat owner-set `flatFee[token]` out of the deposit, sent to `feeRecipient`, and reverts
  with `FeeTooHigh` if that is more than 5% of the deposit.
- **Fees on the off-ramp.** The user pays `outFee` in dotUSD on top of the amount, and
  `maxFee` protects them against changes. The Pool pays the XCM execution and bridge fee from its
  own native balance.
- **Governance.** `owner` is an OZ `TimelockController` (48 h) and can raise limits, set
  templates, unpause, refund and settle manually. `guardian` can only pause, separately for
  fronting, outbound and routing. `fronter` is the payout service key. Contracts use
  `Ownable2Step` plus simple role checks. No upgradeability.

## Facts the design relies on (research, verified against source)

- **Gateway V2.** `v2_sendMessage(bytes xcm, bytes[] assets, bytes claimer, uint128
executionFee, uint128 relayerFee) payable` returns nothing. Read the nonce with
  `v2_outboundNonce()` after the call. Each asset is `abi.encode(uint8(0), token, amount)`, and
  the token must be registered and approved to the Gateway. ETH is not an asset entry:
  `msg.value − executionFee − relayerFee` crosses as ether. Sending reverts unless
  `operatingMode() == Normal`.
- **Origin on Asset Hub.** The inbound converter prepends `DescendOrigin(AccountKey20(router))`,
  so the user XCM runs as `(2, [GlobalConsensus(Ethereum{chainId}), AccountKey20(router)])`.
  `Transact` uses `OriginKind::SovereignAccount`. The account is
  `blake2_256(b"ethereum-chain" ‖ chainId u64 LE ‖ router)`, and the H160 seen as `msg.sender`
  is `keccak256(account)[12..]`. `routerOrigin` is computed off-chain and passed to the Pool
  constructor.
- **Precompiles.** The XCM precompile is at `0xA0000`, with `execute(bytes, Weight)` and `weighMessage(bytes)`.
  Asset ERC20 precompiles are `[index u32 BE][12×0][0x01200000]` for trust-backed assets and
  `…0x02200000` for foreign assets, where the index is looked up on-chain. The Pool takes these
  addresses as config.
- **Off-ramp XCM.** `WithdrawAsset([erc20, ether fee, local fee]) · PayFees(local) ·
InitiateTransfer{ethereum, remote_fees: ether, assets: [ReserveWithdraw(erc20 amount)],
remote_xcm: [DepositAsset → AccountKey20(recipient)]}`. The amount appears twice and the
  recipient once, so the Pool template is a list of byte segments with typed slots (compact
  amount, or 20-byte recipient). The Pool holds DOT for the local fee and bridged ether for the
  remote fee.
- **revive.** `block.timestamp` is in seconds. There's no 63/64 gas rule, so don't make untrusted
  calls with open gas. No `extcodecopy`, and avoid assembly.

## Layout

```
contracts/                      Foundry project (soldeer deps: forge-std, OZ 5.x)
  src/interfaces/IRampPool.sol  shared: settle signature + events  (written first, by lead)
  src/interfaces/IGatewayV2.sol Snowbridge subset (from research notes)
  src/ethereum/Forwarder.sol
  src/ethereum/ForwarderFactory.sol
  src/ethereum/InboundRouter.sol
  src/assethub/RampPool.sol
  src/assethub/ScaleCodec.sol   compact u128 encoder for off-ramp templates
  src/interfaces/IXcm.sol       revive XCM precompile subset
  test/ethereum/…               mocks: Gateway, Uniswap router, Chainlink feed, USDT-like token
  test/assethub/…               mocks: ERC20 precompiles, XCM precompile; handler-based invariants
```

The Pool must also compile with `resolc` (pallet-revive). Avoid `extcodecopy`, `selfdestruct`,
assembly, and `transfer`/`send` of native value.

## Router behaviour (Ethereum)

`route(address beneficiary, bytes32 topUpId, address token)` is payable and called by a forwarder:

1. Check `msg.sender` is the predicted clone for `(beneficiary, topUpId)`, otherwise `NotForwarder`.
2. Check the token is on the allowlist, otherwise `TokenNotAllowed`. Check routing isn't paused.
3. Pull the forwarder's full allowance with `safeTransferFrom` and measure the balance difference.
4. Take the fee (`FeeTooHigh` if over 5%) and reject results of 0 or under `minDeposit`.
5. Set `id = ++depositId`, approve the Gateway, then call `v2_sendMessage(xcm, assets, claimer, executionFee, relayerFee){value: msg.value}`.
6. Emit `DepositRouted(id, nonce, forwarder, beneficiary, token, net)`. The Router must end with
   zero token and zero ETH balance. The nonce is read after the send; whether the real Gateway
   increments before or after assigning it is unverified, so off-chain code correlates by `id`.

The trigger picks the bridge fees on both routes. `_bridge` rejects fees under the owner-set
floors `minExecutionFee` and `minRelayerFee` (`FeeTooLow`), so a stolen trigger key can't send a
message no relayer will deliver.

`routeEth(address beneficiary, bytes32 topUpId, uint128 executionFee, uint128 relayerFee)` is
payable. Its value is the forwarder's ETH. The bridge fees come out of the deposit and are capped
by both the 5% rule and `maxEthBridgeFee`. It follows the same steps, but first swaps the rest to
USDC with `minOut` from Chainlink (staleness ≤ 1 h, slippage ≤ `maxSlippageBps`, default 0.5%,
setter capped at 3%). The swap gets a fixed gas stipend, and the call reverts if there's less
gas than that, so a trigger can't force the fallback. If the swap fails, it bridges the ETH raw.
`minEthDeposit` is checked before the swap, so a small deposit can't swap and then fail `minDeposit`. `_bridge` reverts with `NotConfigured` until the XCM template and the
claimer are set.

Admin: `setAllowedToken`, `setFee`, `setXcmTemplate`, `setSlippage` (owner); `pause` (guardian);
`unpause` (owner); `refund(beneficiary, topUpId, token, to)` (owner) → `Forwarder.refund`.

Forwarder (clone; the implementation holds `router` and `factory` as immutables):
`flush(…)` and `flushEth(…)` are callable only by trigger keys, because the trigger chooses the
bridge fees. The fee caps above bound what a stolen trigger key can take. `refund(token, to)` can only be called
by the Router.

## Pool behaviour (Asset Hub)

States per deposit: `None → Fronted → Settled`, and `Parked` when settle can't pay out. States per withdrawal: `Sent → Refunded`.

`front(id, beneficiary, token, amount)`, fronter only. The checks run in this order:
fronting not paused; deposit state is `None`; token is a stablecoin; breaker; `minFront ≤ amount ≤ maxPerDeposit`;
first-front cap (cumulative unsettled ≤ `firstFrontCap` until the first clean settle); per-beneficiary 24 h amount and count; global hourly
fronted; exposure cap on `openExposure + unrecoveredLoss + amount`, plus the large-front rule (exposure under `largeFrontExposureBps` of the cap); dotUSD
balance after paying ≥ `floatReserve`. Then it updates its records (`Fronted`, exposure, `openCount`,
`unsettledFrontedTo`, breaker clock) and pays dotUSD.

`settle(id, beneficiary, token, amount)` is callable only by `routerOrigin`, and also through
`settleManually` by the owner. Bridged tokens have already landed in the Pool.

- If the deposit is `None`: a stablecoin pays dotUSD 1:1 when the float allows (balance after paying is at or above
  `floatReserve`). Otherwise, and always for ETH, it transfers the bridged local token raw.
- If `Fronted` and all fields match: close the exposure and `settledCount++`.
- If `Fronted` with a mismatch: pay the true beneficiary as in the `None` case, close the exposure,
  add the fronted amount to `unrecoveredLoss` (it keeps counting against the cap until the owner calls
  `clearLoss`), emit `FrontMismatch`, and set `frontingPaused = true`.
- After the auth check, settle never reverts. A reverting `Transact` would leave the bridged funds stuck
  in the XCM trap. An unknown token or a failed payout transfer marks the deposit `Parked`, and
  the owner pays it later with `settleManually`. `Settled` is final. A second router settle emits
  `SettleDuplicate` and pays nothing; a second `settleManually` reverts with `AlreadySettled`.
- The XCM template must put `DepositAsset(→ Pool)` before `Transact(settle)`.

`withdraw(token, amount, recipient, maxFee)`, called by the user:
outbound not paused; `outFee ≤ maxFee`; `minOut ≤ amount ≤ maxPerWithdrawal`; account 24 h amount
and count; global hourly outflow, plus the large-withdrawal rule; amount ≤ dotUSD balance −
`unsettledFrontedTo[msg.sender]` (this lock only adds friction, because dotUSD can be moved to
another account and withdrawn from there; the exposure caps are the real limit); the Pool's bridged token balance ≥ amount. It pulls amount + fee
dotUSD, records the withdrawal as `Sent`, builds the template and calls `xcm.execute`, then
emits `WithdrawalSent`. Everything runs in one call, so any failure reverts it all.

Admin: `setLimits`, `setOutLimits`, `setToken(ethToken, localToken, isStable)`,
`setOutTemplate`, `setOutFee`, `unpauseFronting`, `unpauseOutbound`, `refundWithdrawal`,
`settleManually`, `writeOff`, `withdrawToTreasury` (owner); `advanceQueue` (anyone); `pauseFronting`, `pauseOutbound`
(guardian); `setFronter` (owner).

The breaker reverts `front` with `BridgeStalled` when the oldest open front (kept in a FIFO
queue) is older than `maxSettleSilence`. The age of the oldest open front is used, not the time
since the last settle, because genuine settles alongside a stuck fake front would otherwise keep
the breaker open. Each `settle`, `front` and `writeOff` moves the queue head past at most
`QUEUE_SCAN` (32) closed entries, so a slow oldest settle can't push `settle` over its weight;
the breaker only trips on a head entry that is still `Fronted`. `writeOff(id)` closes a front
whose deposit will never arrive: it frees the exposure, adds the amount to `unrecoveredLoss`, and
parks the id so a late arrival waits for the owner.

`withdraw` calls the XCM precompile with a low-level call (`XcmFailed` on failure), because a
call with no return data gets a code-size check and precompiles may have no code.

Invariants (fuzzed):

- `openExposure` equals the sum of the amounts of `Fronted` deposits and never exceeds `maxOpenExposure`.
- `Settled` and `Parked` deposits never go back to `Fronted`.
- Each deposit id pays its beneficiary at most once.
- `unsettledFrontedTo` sums to `openExposure`.

## Test matrix (minimum)

Router: wrong forwarder reverts; disallowed token reverts; USDT-style token (no return value) works;
fee-on-transfer token routes the received amount; fee over 5% reverts; stale or zero oracle falls
back to raw ETH; swap below min-out falls back to raw ETH; ids increment; XCM bytes equal
prefix ‖ settle calldata ‖ suffix; Router ends with zero balance; paused reverts; refund works only
through the owner; forwarder address prediction matches the deployed clone.

Pool: every state-table row; every limit at the boundary, value and value+1; breaker trips
and recovers; mismatch pauses fronting; settle before front; settle for raw ETH; float short
pays raw; withdraw happy path encodes recipient and amount; withdraw blocked by the
unsettled-front lock, inventory, outflow cap and pause; refundWithdrawal works once; only roles
can call admin functions; invariants above.

## Work split

| Track                                                           | Agent        | Model  |
| --------------------------------------------------------------- | ------------ | ------ |
| Interface research (Snowbridge v2, revive precompiles, origins) | research     | sonnet |
| Scaffold, shared interfaces, plan                               | lead         | —      |
| Forwarder, factory, Router, mocks, tests                        | builder-eth  | sonnet |
| RampPool, ScaleCodec, mocks, tests, invariants                  | builder-ah   | sonnet |
| Slither + Trail of Bits checklists + manual review              | reviewer     | sonnet |
| `resolc` compile check, formatting                              | lead / haiku | haiku  |

## Not in this POC

The payout service, the relayer, the app, the NEAR Intents legs, the P0 template generation script,
deployment scripts, and real testnet runs.
