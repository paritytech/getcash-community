# Bridge ramp contracts (POC)

On-ramp with fronting and an unfronted off-ramp between Ethereum and Asset Hub over Snowbridge V2.
The design and its limits are in [`docs/plans/bridge-ramps-poc.md`](../docs/plans/bridge-ramps-poc.md).

| Path                                | Chain                     | Role                                                                                          |
| ----------------------------------- | ------------------------- | --------------------------------------------------------------------------------------------- |
| `src/ethereum/Forwarder.sol`        | Ethereum                  | Per-top-up deposit address (EIP-1167 clone); can only route to the Router or refund           |
| `src/ethereum/ForwarderFactory.sol` | Ethereum                  | Deploys and predicts forwarders from `(beneficiary, topUpId)`                                 |
| `src/ethereum/InboundRouter.sol`    | Ethereum                  | Verifies forwarders, swaps ETH to USDC, sends tokens and the `settle` XCM through the Gateway |
| `src/assethub/RampPool.sol`         | Asset Hub (pallet-revive) | `front`, `settle`, `withdraw`, limits, breaker, roles                                         |
| `src/assethub/ScaleCodec.sol`       | Asset Hub                 | SCALE compact encoding for off-ramp XCM templates                                             |

## Build and test

```sh
forge soldeer install   # forge-std and OpenZeppelin into dependencies/
forge build
forge test
```

The Pool must also compile for pallet-revive with [`resolc`](https://github.com/paritytech/revive/releases):

```sh
resolc --solc "$(which solc-0.8.28 || echo path/to/solc-0.8.28)" -O3 --bin --base-path . \
  @openzeppelin/contracts/=dependencies/@openzeppelin-contracts-5.4.0/ src/assethub/RampPool.sol
```

## Not yet real

The XCM templates (`InboundRouter.setXcmTemplate`, `RampPool.setOutTemplate`), the Router's Asset Hub
origin (`routerOrigin`) and the asset precompile addresses come from the P0 spike against a live
testnet. The tests use mocks for the Gateway, the XCM precompile, Uniswap and Chainlink.
