# NEAR leg: other chains into the forwarder through 1Click

The leg before the Snowbridge POC. A user with BTC, SOL, TRX, USDT on Tron and the like sends it to a 1Click (NEAR Intents)
deposit address; 1Click swaps it and pays USDC on Ethereum to the user's forwarder. From there nothing changes: the trigger
service sees the balance and bridges it.

```
user (BTC, Tron, Solana, ...) --> 1Click deposit address --> swap on NEAR Intents --> USDC transfer from 1Click's treasury
    --> forwarder (may not be deployed yet) --> trigger service --> Snowbridge --> pool on Asset Hub
```

1Click has no testnet. What runs here instead:

- **Dry runs against the real 1Click.** A quote with `dry: true` is priced, validated and signed by the live API but opens no
  address and moves nothing. Used for prices, fees, minimums, request validation and signature checks.
- **A local 1Click simulator** with the same endpoints, request checks (the live API's messages) and status lifecycle. It signs
  quotes the way 1Click does, with a key of its own, and pays out with a real ERC-20 transfer on the local chain, the way 1Click's
  treasury pays; a swap stays PROCESSING until that transfer is in a block. By default every simulated quote is priced by a
  real dry quote.

## Run

| What | Command |
|---|---|
| All tests, offline (anvil) | `pnpm test` |
| Dry runs against the real 1Click | `NEAR_LIVE=1 pnpm vitest run test/near.live.test.ts --silent=false` |
| The whole path locally, one command | `pnpm near:demo` (`--from 'BTC(OMNI)@btc' --amount 0.002`, `--fixed` offline) |
| The same services kept up for the CLI | `pnpm near:demo --stay`, then the printed `export ...` in another terminal |
| A simulated top-up against them | `pnpm near topup --seed <any> --from USDT@tron --amount 150` |
| Against the local Snowbridge stack | `pnpm near:stack` with the Docker demo up (see below) |
| A dry quote into a forwarder | `pnpm near quote --from SOL@sol --amount 2 --seed <seed> --factory <factory>` |
| What the device's Intents account holds | `pnpm near balance --seed <seed> --from USDT@tron` |
| A refund moved on into the forwarder | `pnpm near recover --seed <seed> --deposit-address <refunded swap>` (`--dry` prices it) |
| The simulator as a service | `pnpm near:sim` with `.env.sim` (see `.env.sim.example`) |

`pnpm near` commands: `tokens`, `quote`, `status`, `track`, `submit`, `balance`, `recover`, `deposit` (simulator only),
`topup` (simulator only). Against anything but a local simulator (the real 1Click, or a relay in front of it) `quote` is dry
unless `--live --mainnet`, and `recover` needs `--mainnet`. Quotes are checked against 1Click's key, or a local simulator's
`/sim/key`.

## Code

| File | What |
|---|---|
| `src/near/api.ts` | 1Click types and client (tokens, quote, status, deposit submit, generate and submit intent), `X-API-Key` when given |
| `src/near/intents.ts` | an Intents balance: the check of the transfer intent the refund key signs, ERC-191 signing, the balance over NEAR RPC |
| `src/near/leg.ts` | the handoff contract: builds the quote request, checks the signed answer, `handoffOf` |
| `src/near/signature.ts` | 1Click's quote signature (ed25519 over the signed fields and the timestamp) and 1Click's key |
| `src/near/track.ts` | status polling until SUCCESS, REFUNDED or FAILED; our own expiry for an unpaid address |
| `src/near/identity.ts` | the refund key, derived like the owner key under its own label; its address is an Intents account |
| `src/near/sim/` | the simulator: engine, HTTP server, prices (dry-run or fixed), treasury payout, config |
| `test/near.*.test.ts` | leg and intent checks on recorded 1Click answers, simulator lifecycle, the e2e into the trigger service (a refund moved on included, also through the CLI), live dry runs |

## The handoff contract

| The NEAR leg must | Because |
|---|---|
| verify 1Click's signature on the quote | it covers the deposit address, recipient and refund address, so a relay (the backend holding the partner key) cannot swap them |
| on a live quote, require the signed closing time to be exactly the requested deadline plus 72 hours | a live quote does not sign the echoed request deadline, so a relay could otherwise make refunds start early |
| pay the forwarder, `recipientType: DESTINATION_CHAIN` | the signed echo is what the deposit address executes |
| refuse a quote that sets `virtualChainRecipient`, `virtualChainRefundRecipient`, `customRecipientMsg` or another `referral` | they are signed too, so 1Click executes them; the leg never sends them, so someone else asked for them |
| deliver the router's `TOKEN` only (USDC on Ethereum) | anything else waits in the forwarder for the owner's `withdraw` |
| quote a worst fill (`minAmountOut`) of at least the trigger's `MIN_TRIGGER_AMOUNT` | less stays in the forwarder as dust |
| refund into the device's Intents account (`refundType: INTENTS`) | no fee and no gas on a foreign chain, and one signed transfer moves it on (below); `ORIGIN_CHAIN` costs 1,900 to 2,768 sats on BTC and about 0.78 USDT on Tron, and moves day to day |

What the Snowbridge leg gets: the forwarder's balance. `SUCCESS`, `amountOut` and the payout transaction only say what to expect
there. Deliveries that land before one trigger become one Snowbridge deposit (`test/near.e2e.test.ts`), so a NEAR swap does not
map one to one onto a deposit id; the forwarder and the amounts tie them.

## Moving a refund on

A refund lands in the device's Intents account as the origin token, held by intents.near (BTC(OMNI) as
`nep141:nbtc.bridge.near`). `pnpm near recover` finishes the top-up from there, with nothing but the refund key's signature:

1. What to move: with `--deposit-address`, what that swap refunded (all of it when `REFUNDED`, the overpayment when
   `SUCCESS`), once its quote verifies against 1Click's key and refunds into this device's account; or `--from` and `--amount`.
2. The account's balance (intents.near's `mt_balance_of` over NEAR RPC, the simulator's ledger locally). Less than the amount
   stops it before anything is opened: 1Click refuses such a transfer without a reason, and the intent signed for it would stay
   valid until its address closes, ready to take the next refund of that token there.
3. A quote paid from that account (`depositType: INTENTS`, refunds back to it) into the forwarder. Its deposit address is an
   Intents account, and `checkQuote` checks it like any other quote, 1Click's signature and the 72 hour close included.
4. `POST /v0/generate-intent` returns the one intent to sign: a `transfer` of the quoted amount to that deposit address, with
   the address's close as its deadline. It takes no deadline of its own (`property deadline should not exist`).
5. `checkIntent` refuses anything else: another receiver, token or amount, a second intent, a message for the receiver, another
   signer or verifier, a deadline after the address closes, and a payload that is not the compact JSON of what it checked (a
   key given twice reads as its last value here, but another parser may take the first). The refund key signs the payload as
   it is (ERC-191, `secp256k1:` and base58 of r || s || v with v as 0 or 1), and `POST /v0/submit-intent` hands it to 1Click,
   which runs it on intents.near.
6. From there it is a swap like a top-up, tracked until the forwarder is paid. A swap that fails refunds into the same account.

The simulator keeps a ledger per Intents account: refunds with `refundType: INTENTS` land there, and generate-intent and
submit-intent build, verify and run the transfer as described, with the live API's answers to a bad one.

Against the real 1Click and intents.near, with the test seed's empty account: the quote, generate-intent and submit-intent all
answer without a partner key (the spec lists partner authentication), and `simulate_intents` on intents.near refuses the signed
transfer for the balance, while a signature by another key fails as an unknown public key, so the signature form holds. The
live suite repeats this for BTC(OMNI) and USDC on Solana. A run with a real balance is still to do.

## Verified on the live network

- **Payouts are plain transfers from an EOA.** The NEAR Intents treasury `0x2CfF890f0378a11913B6129B2E97417a2c302680` (no code)
  sent 241 USDC payouts on Ethereum in a sample of 1,000 blocks; all 40 sampled were `transfer(to, amount)` with a 100,000 gas limit,
  none failed, 8 went to contracts. So an undeployed forwarder receives a payout like any address.
- **BTC quotes are signed as Omni BTC.** A quote for `nep141:btc.omft.near` echoes that id but is signed with `originAsset:
  1cs_v1:btc:native:coin`, so it never verifies as echoed; asked as `1cs_v1:btc:native:coin` it verifies, at the same price, time
  and refund fee. The leg therefore quotes BTC as `BTC(OMNI)@btc`. Every other source verified as echoed.
- **Live quotes pass every check.** Live quotes for USDC on Solana and for BTC opened real deposit addresses (nothing was
  sent). Both verify against 1Click's key, close exactly 72 hours after the requested deadline, and come back from the status
  endpoint with the same signature (without the correlation id, and with unset fields as null). They are recorded in
  `test/fixtures/near/live-*.json`. Every dry quote above verifies as well, except POA BTC.
- **The simulator answers bad requests like 1Click**: `test/near.live.test.ts` compares 11 cases, with the simulator on its own
  offline checks (amount limits included), not passing 1Click's answers through.

## Dry runs (keyless, 1% slippage, into a forwarder)

One run; prices move, so `test/near.live.test.ts` prints the current figures.

| From | In, USD | USDC out | Cost | Time |
|---|---|---|---|---|
| 0.002 BTC (Omni) | 106.11 | 105.10 | 1.04% | 812 s |
| 150 USDT on Tron | 149.77 | 149.25 | 0.43% | 87 s |
| 500 TRX | 143.36 | 142.23 | 0.88% | 87 s |
| 2 SOL | 129.72 | 128.50 | 1.03% | 27 s |
| 150 USDC on Solana | 149.86 | 149.67 | 0.22% | 27 s |
| 150 USDT on Solana | 149.77 | 149.45 | 0.30% | 27 s |
| 0.3 BNB | 153.94 | 152.91 | 0.77% | 42 s |
| 150 USDT on BNB Chain | 149.77 | 149.42 | 0.32% | 42 s |
| 0.1 ETH on Arbitrum | 152.55 | 151.43 | 0.82% | 32 s |
| 150 USDC on Arbitrum | 149.86 | 149.65 | 0.23% | 32 s |
| 150 USDT0 on Arbitrum | 149.72 | 149.45 | 0.27% | 32 s |

Across four runs over three days, stablecoins stayed at 0.21 to 0.43%; volatile sources moved between 0.49 and 1.04%, BTC
from 0.62 to 1.04% within a day. Every quote carries the Ethereum payout fee of 0.30 USDC, so 1 USDC in leaves about 0.69.
Tron below $100 is refused. Keyed quotes (lower platform fee) are not measured yet. Times are 1Click's estimates after the
origin confirmation, not measured.

## On the local Snowbridge stack

The POC's Docker image run as the [live demo](../README.md#live-demo), with the trigger and payout service ports published as
well; the NEAR code runs on the host against it. From the repository root:

```
docker build -t getcash-sb-e2e snowbridge-poc
docker run -d --name gc-demo --stop-timeout 60 --memory 12g -e GC_EXPOSE_PORTS="9944 11144 12144 8787 8788" \
  -p 8545:8545 -p 9944:9944 -p 11144:11144 -p 12144:12144 -p 8787:8787 -p 8788:8788 \
  -v "$PWD/snowbridge-poc/out:/out" getcash-sb-e2e --demo
docker logs -f gc-demo    # ready once it prints the timeline header
pnpm --dir snowbridge-poc/services near:stack [--seed <new user>] [--from ...] [--amount ...] [--fill ...] [--fixed]
```

`near:stack` reads the demo wallet from `snowbridge-poc/out/wallet.json` (`--wallet` for another path) and stops with a
message when the trigger or payout service does not answer on the host. Prices come from real dry quotes; `--fixed` uses
the offline table.

S1 to S6 of the Snowbridge e2e pass on the same image. Then, with real dry-quote prices and the simulator paying TEST (18
decimals) for USDC, through the demo's own trigger service, patched relayer, Snowbridge and pool:

| Case | What it shows | Result |
|---|---|---|
| Dave, 150 USDT from Tron | under the fronting cap | treasury payout 4.5 s, `Sent` 6.5 s, Dave fronted 149.17 TEST at 17 s, settled and the payer repaid at 178 s |
| Dave, 300 USDT from Tron | over the 150 TEST cap | not fronted (`skipped`), Dave paid 298.98 TEST on delivery at 122 s |
| New user, 0.002 BTC (Omni) | registration against the chain's `factory.predict`, an undeployed forwarder, an Asset Hub account that only just got WND | fronted 101.40 TEST at 10 s, settled at 146 s |
| New user, 120 USDT at a fill 2% under the quote | a swap refunded for slippage | `REFUNDED`, nothing reached the forwarder, no `Sent`, balance unchanged |
| `pnpm near topup` and `quote --live` against the stack's services | the CLI end to end; the registration guard | the top-up reached a Snowbridge deposit; a forwarder predicted from a wrong factory is refused (422) and no quote is opened |

Fees seen: 0.1% to the payer that fronts plus the 0.001 TEST bridge fee; unfronted deposits pay the bridge fee only.

The local stack does not survive the host sleeping: Lodestar wakes up hundreds of slots behind, cannot sync without peers,
and the chain stops at that block for good, so a payout sent after that never lands. Keep the host awake during a run
(`caffeinate -i` on macOS); after a sleep, restart the stack.

## What the simulator cannot show

How the real 1Click behaves where its documentation is silent: a payout to a forwarder that fails, late deposits, deposits after
the requested deadline, the exact refund reasons, keyed fees and limits. Those need answers from NEAR or small mainnet swaps.
Where the documentation is silent the simulator picks a rule and says so: money arriving during processing goes back with the
excess, money after the end is only recorded, a FLEX_INPUT deposit from minAmountIn up swaps at the quoted price, and below the
quoted price minAmountOut is a hard floor.

## Next

- A first `recover` with a real balance (a few USDC from Solana into the Intents account), and the same path back to the
  user's own wallet on the origin chain. The same run can show whether 1Click runs a transfer whose deadline is the requested
  one rather than the close: it simulates such a payload like its own, and if it runs it, a transfer that misses the swap
  expires instead of staying valid for 72 hours. Refunds into the Intents account carry no fee either way.
- Remember in the app which refunded swap each `recover` moved. The old swap's status keeps reporting its refund, so a retry
  could move it again out of a later refund of the same token; the balance check only stops that when nothing else is there.
- Tie each NEAR swap to its Snowbridge deposit in the app (by forwarder and amounts, since deliveries before one trigger merge).
- A partner key on a backend, then a first small mainnet swap per source.
