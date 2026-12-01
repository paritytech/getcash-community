# Merging the two Snowbridge on-ramp POCs

- Bhavya: branch `poc/bridge-ramps`, in `contracts/`.
- Robert: branch `snowbridge-relayer-poc`, in `snowbridge-poc/`.

Both are in `paritytech/getcash-community`.

Both POCs build the same thing:
- **On Ethereum:** a deposit address (forwarder) and a router send the tokens plus a `settle` call through the Snowbridge V2 Gateway.
- **On Asset Hub:** a pool pays the user up front and is repaid when `settle` arrives.

The two halves complement each other:

- **Bhavya's** has the production features: limits, a bridge-stall breaker, pause, guardian, a fee floor, several trigger keys, ETH deposits and the off-ramp. It is tested against mocks.
- **Robert's** has proven the live path on a local Snowbridge stack: the XCM template, the router's origin on Asset Hub, a relayer that delivers only our messages, and the trigger and payout services. It has no admin features.

## 1. Decide first

These are product decisions. Most of the code follows from them.

| # | Question | Bhavya | Robert |
|---|---|---|---|
| 1 | Can getcash move a user's deposit? | Yes. The router owner can refund any deposit address to any address and can change the XCM template and the claimer | No. There is no admin: only the user's signature withdraws, and the user is the claimer |
| 2 | Can users trigger their own deposit, so it still arrives if getcash is down? | No, only trigger keys can | Yes, with the user's key or a trigger key |
| 3 | Who funds the fronts? | One treasury float in the pool, with one fronter key | Each payer's own funds in the pool; anyone can front |
| 4 | Fees | A flat fee, taken on Ethereum | A bridge fee plus a front fee (bps, capped), taken on Asset Hub |
| 5 | What does the user receive? | dotUSD, 1:1 | The bridged token |
| 6 | The user's Asset Hub account | An H160, so the user needs a mapped account or an Ethereum-style key | An AccountId32 |

Decision 2 also decides how complex the relayer is:
- **Without self-trigger:** "ours" simply means the message's origin is our router.
- **With self-trigger:** anyone can deploy a deposit address from our factory and trigger it. So the relayer must also check that our trigger key, as valid at that block, signed the transaction. That needs the key history from the Registry's events, which is the most fragile part of Robert's relayer.

## 2. Technical choices

- Deposit id: one per deposit address (`keccak(forwarder, n)`), not a global counter. An Ethereum reorg can swap two ids from a global counter, and in Bhavya's pool that mismatch pauses all fronting.
- A minimum execution fee, enforced on-chain (Bhavya's `minExecutionFee`). Without it, a stolen trigger key can send messages that fail on Asset Hub before the token is minted. The tokens then stay locked on Ethereum for good, and any front paid for them is lost. Robert's contracts lack this.
- Several trigger keys (Bhavya's `isTrigger`). A single key has one nonce queue, so one stuck transaction blocks every trigger after it.
- Check the Gateway's operating mode before sending (Bhavya's).
- Exposure limits and the bridge-stall breaker, on-chain (Bhavya's). Robert's payout service has none of these pause rules.
- One message per transaction. `nonReentrant` is enough if only trigger keys can trigger. With self-trigger, keep Robert's transient lock and share it across all routers.
- What a front is keyed by. The deposit id alone is fine with one fronter key. If anyone can front, key it by `(id, account, token, amount)` (Robert's), so a stranger cannot block a deposit's front.
- One deposit address per user (Robert's), rather than one per top-up (Bhavya's). A fixed address can be saved once in an exchange's withdrawal address book.
- `settle` never reverts once the caller is authorised. Both POCs already do this.

## 3. Bring over from Robert's POC

- **`snowbridge-poc/assethub/FACTS.md`:** the XCM template, the router's origin on Asset Hub and the precompile addresses, measured on a live stack. This is Bhavya's planned "P0 spike", already done.
- **Items 5 to 10 of `snowbridge-poc/FINDINGS.md`,** which Bhavya's plan does not cover yet:
  - put `ExpectTransactStatus(Success)` after the `Transact`;
  - keep the router's Asset Hub account funded, because it pays the storage deposit of every `settle`;
  - make the claimer name the relay network;
  - have the payout service front only messages our relayer will deliver.
- **The local Snowbridge stack in one Docker container,** to run the merged contracts end to end instead of against mocks.
- **The patched relayer and the trigger and payout services.** The relayer filters inbound messages only; neither POC filters off-ramp messages yet.

## 4. Steps

1. Settle section 1.
2. Take the contracts that match the custody decision as the base, and port the other POC's features from section 2.
3. Adapt the payout service to the chosen float and fee model.
4. Build the XCM templates from `FACTS.md` and run the merged contracts through Robert's six live scenarios.
5. Agree on one directory (`contracts/` or `snowbridge-poc/`). The two branches only conflict in `.prettierignore`.
6. Re-check the open findings of Robert's code review against the merged code.
