import { parseArgs } from "node:util";
import { getAddress, isAddress, isAddressEqual, zeroAddress, type Address } from "viem";
import { loadForwarderCreationCode } from "../common/artifacts";
import { describeError } from "../common/errors";
import { deriveUser, getDeposits, predictDepositAddress, registerDeposit, TriggerApiError, type DepositRecord } from "../user";
import { ONE_CLICK_URL, OneClickClient, type RefundType, type StatusResponse, type SwapType, type TokenInfo } from "./api";
import { ETHEREUM_USDC, findAsset, fromBaseUnits, label, toBaseUnits } from "./assets";
import { isLoopback, loadNearEnv } from "./env";
import { deriveRefundAccount } from "./identity";
import { checkIntent, intentsBalance, ledgerTokenId, signIntent } from "./intents";
import { buildQuoteRequest, checkQuote, handoffOf, type LegQuote, type LegRequest } from "./leg";
import { ONE_CLICK_QUOTE_KEY, verifyQuoteSignature } from "./signature";
import { trackSwap } from "./track";

const USAGE = `usage: near <command> [options]

commands:
  tokens    list the 1Click assets (--chain to filter)
  quote     price --amount of --from into the user's forwarder; a dry quote unless --live
  status    print the 1Click status of --deposit-address
  track     poll --deposit-address until the swap ends
  submit    tell 1Click the user sent --tx to --deposit-address, so it looks for the deposit before its indexer sees it
  deposit   simulator only: --amount of the origin asset arrives at --deposit-address
  topup     simulator only: register the forwarder, open a live quote, deposit, track, then wait for the trigger service
  balance   what the device's Intents account holds of --from (where refunds land)
  recover   move a refund out of the device's Intents account into the forwarder: --deposit-address of the swap that refunded
            it, or --from and --amount; the balance is read first, then the transfer intent is checked and signed by the
            refund key (--dry only prices it)

options (env fallback):
  --from SYMBOL@chain|assetId   origin asset, e.g. BTC(OMNI)@btc, USDT@tron, SOL@sol (1Click signs BTC as Omni BTC)
  --amount DECIMAL              in the origin asset (in the destination asset with --swap-type EXACT_OUTPUT)
  --swap-type TYPE              EXACT_INPUT (default), FLEX_INPUT or EXACT_OUTPUT
  --slippage-bps N              default 100
  --deadline-minutes N          refunds of a short deposit start after this; default 60, 180 from BTC
  --refund-type TYPE            INTENTS (default: the device-derived Intents account) or ORIGIN_CHAIN
  --refund-to ADDRESS           required with ORIGIN_CHAIN
  --recipient 0x...             pay this address instead of the seed's forwarder (no registration)
  --live                        open a deposit address; anywhere but a local simulator also needs --mainnet
  --mainnet                     with --live or recover, against anything but a local simulator: real addresses, real funds
  --deposit-address, --tx       for status, track, submit and deposit
  --timeout-minutes N           how long track polls; default 30 (a BTC deposit waits for its confirmations first)
  --url (ONE_CLICK_URL, default ${ONE_CLICK_URL}), --api-key (ONE_CLICK_API_KEY)
  --quote-key ed25519:...       key the quote signature must verify against; default 1Click's, or /sim/key of a local simulator
  --seed (USER_SEED), --factory (FACTORY_ADDRESS), --trigger-url (TRIGGER_URL, default http://127.0.0.1:8787)
  --to (NEAR_DESTINATION_ASSET, default USDC on Ethereum), --min-delivery (NEAR_MIN_DELIVERY, base units; default one whole token)
  --rpc-url (NEAR_RPC_URL)      NEAR RPC for balance and recover on the real network
env file: NEAR_ENV_FILE, default .env.near (then .env.user for the seed, factory and trigger URL)`;

type Values = Record<string, string | boolean | undefined>;

async function main(): Promise<void> {
  loadNearEnv();
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      from: { type: "string" },
      amount: { type: "string" },
      "swap-type": { type: "string" },
      "slippage-bps": { type: "string" },
      "deadline-minutes": { type: "string" },
      "refund-type": { type: "string" },
      "refund-to": { type: "string" },
      recipient: { type: "string" },
      live: { type: "boolean" },
      mainnet: { type: "boolean" },
      "deposit-address": { type: "string" },
      tx: { type: "string" },
      "timeout-minutes": { type: "string" },
      chain: { type: "string" },
      url: { type: "string" },
      "api-key": { type: "string" },
      seed: { type: "string" },
      factory: { type: "string" },
      "trigger-url": { type: "string" },
      to: { type: "string" },
      "min-delivery": { type: "string" },
      "quote-key": { type: "string" },
      "rpc-url": { type: "string" },
      dry: { type: "boolean" },
    },
  });
  const command = positionals[0];
  if (!command) return void console.log(USAGE);

  const url = str(values.url) ?? process.env.ONE_CLICK_URL ?? ONE_CLICK_URL;
  const client = new OneClickClient({ baseUrl: url, apiKey: str(values["api-key"]) ?? process.env.ONE_CLICK_API_KEY });
  // Only a simulator on this machine is a simulator. Anything else is the real 1Click or a relay in front of it (such as a
  // backend that holds the partner key): its live quotes open mainnet deposit addresses, and its quotes must verify against
  // 1Click's key, never one the relay hands out.
  const simulator = isLoopback(url);
  const quoteKey = async () => str(values["quote-key"]) ?? (simulator ? await simKey(url) : ONE_CLICK_QUOTE_KEY);

  switch (command) {
    case "tokens": {
      const chain = str(values.chain);
      const tokens = (await client.tokens()).filter((token) => !chain || token.blockchain === chain);
      return print(tokens.map((token) => ({ asset: label(token), assetId: token.assetId, decimals: token.decimals, price: token.price })));
    }
    case "quote": {
      const live = values.live === true;
      if (live && !simulator && values.mainnet !== true) {
        throw new Error(`--live against ${url} opens a mainnet deposit address; add --mainnet if that is what you want`);
      }
      const plan = await planLeg(client, values, !live);
      if (live) await registerForwarder(plan, values);
      const response = await client.quote(buildQuoteRequest(plan.request));
      return print(describeQuote(plan.request, checkQuote(plan.request, response, await quoteKey()), plan));
    }
    case "status":
      return print(await client.status(need(values["deposit-address"], "--deposit-address")));
    case "track": {
      const { final, expired } = await trackSwap(client, need(values["deposit-address"], "--deposit-address"), {
        timeoutMs: integer(str(values["timeout-minutes"]) ?? "30", "--timeout-minutes") * 60_000,
        onChange: (status) => console.log(`${status.updatedAt}  ${status.status}`),
        onError: (message) => console.error(`status failed: ${message}`),
      });
      return print({ status: final.status, expired, swapDetails: final.swapDetails });
    }
    case "submit": {
      const status = await client.submitDeposit(need(values.tx, "--tx"), need(values["deposit-address"], "--deposit-address"));
      return print({ status: status.status, originChainTxHashes: status.swapDetails.originChainTxHashes });
    }
    case "deposit": {
      if (!simulator) throw new Error("deposit only exists on a local simulator; on the real 1Click the user sends the funds themselves");
      const depositAddress = need(values["deposit-address"], "--deposit-address");
      const status = await client.status(depositAddress);
      const origin = findAsset(await client.tokens(), status.quoteResponse.quoteRequest.originAsset);
      const after = await simDeposit(url, depositAddress, toBaseUnits(need(values.amount, "--amount"), origin), str(values.tx));
      return print({ depositAddress, status: after.status, deposited: after.swapDetails.depositedAmountFormatted });
    }
    case "topup":
      if (!simulator) throw new Error("topup runs against a local simulator only; set ONE_CLICK_URL to it");
      return topup(client, url, values, await quoteKey());
    case "balance": {
      const refund = deriveRefundAccount(need(str(values.seed) ?? process.env.USER_SEED, "--seed or USER_SEED"));
      const origin = findAsset(await client.tokens(), need(values.from, "--from"));
      const token = ledgerTokenId(origin.assetId);
      const held = await intentsHeld(url, simulator, values, refund.intentsAccount, token);
      return print({ account: refund.intentsAccount, asset: label(origin), token, balance: fromBaseUnits(held, origin) });
    }
    case "recover": {
      const dry = values.dry === true;
      if (!dry && !simulator && values.mainnet !== true) {
        throw new Error(`recover against ${url} moves a real Intents balance into a mainnet swap; add --mainnet if that is what you want`);
      }
      return recover(client, url, values, dry, simulator, await quoteKey());
    }
    default:
      console.error(USAGE);
      process.exitCode = 1;
  }
}

type Plan = { request: LegRequest; origin: TokenInfo; destination: TokenInfo; forwarder: Address; seed?: string };

// A swap paid from an Intents balance instead of the origin chain: the token, the amount and the account that holds them.
type Funded = { origin: TokenInfo; amount: bigint; account: string };

// The deadline has to leave time for the deposit to confirm on the origin chain, or a deposit that is still unconfirmed gets
// refunded; a BTC transaction can wait an hour or more for its block.
const DEADLINE_MINUTES: Record<string, number> = { btc: 180 };

async function planLeg(client: OneClickClient, values: Values, dry: boolean, funded?: Funded): Promise<Plan> {
  const tokens = await client.tokens();
  const origin = funded?.origin ?? findAsset(tokens, need(values.from, "--from"));
  const destination = findAsset(tokens, str(values.to) ?? process.env.NEAR_DESTINATION_ASSET ?? ETHEREUM_USDC);
  // A balance moves by one transfer of exactly the quoted amount, so a funded swap is EXACT_INPUT.
  const swapType = (funded ? "EXACT_INPUT" : (str(values["swap-type"]) ?? "EXACT_INPUT")) as SwapType;
  if (!["EXACT_INPUT", "FLEX_INPUT", "EXACT_OUTPUT"].includes(swapType)) throw new Error("--swap-type must be EXACT_INPUT, FLEX_INPUT or EXACT_OUTPUT");

  const seed = str(values.seed) ?? process.env.USER_SEED;
  const recipient = str(values.recipient);
  let forwarder: Address;
  if (recipient) {
    if (!isAddress(recipient)) throw new Error("--recipient is not an address");
    forwarder = getAddress(recipient);
  } else {
    const user = deriveUser(need(seed, "--seed or USER_SEED (or --recipient)"));
    const factory = need(str(values.factory) ?? process.env.FACTORY_ADDRESS, "--factory or FACTORY_ADDRESS (or --recipient)");
    // A wrong factory still passes every check below, since they all compare against the address predicted from it.
    if (!isAddress(factory) || isAddressEqual(factory, zeroAddress)) throw new Error("FACTORY_ADDRESS is not a factory address");
    forwarder = predictDepositAddress({ factory, account: user.assetHubAccount, owner: user.owner.address, creationCode: loadForwarderCreationCode() });
  }

  const refundType = (funded ? "INTENTS" : (str(values["refund-type"]) ?? "INTENTS")) as RefundType;
  if (refundType !== "INTENTS" && refundType !== "ORIGIN_CHAIN") throw new Error("--refund-type must be INTENTS or ORIGIN_CHAIN");
  // A funded swap that fails goes back to the account it came from.
  const refundTo =
    funded?.account ??
    str(values["refund-to"]) ??
    (refundType === "INTENTS" ? deriveRefundAccount(need(seed, "--seed or USER_SEED for the refund account (or --refund-to)")).intentsAccount : undefined);

  const request: LegRequest = {
    target: { forwarder, destinationAsset: destination.assetId, minDelivery: minDelivery(values, destination) },
    originAsset: origin.assetId,
    amount: funded?.amount ?? toBaseUnits(need(values.amount, "--amount"), swapType === "EXACT_OUTPUT" ? destination : origin),
    swapType,
    slippageBps: integer(str(values["slippage-bps"]) ?? "100", "--slippage-bps"),
    deadline: new Date(Date.now() + integer(str(values["deadline-minutes"]) ?? String(DEADLINE_MINUTES[origin.blockchain] ?? 60), "--deadline-minutes") * 60_000),
    refund: { type: refundType, to: need(refundTo, "--refund-to (ORIGIN_CHAIN refunds go to an address on the origin chain)") },
    dry,
    ...(funded ? { depositType: "INTENTS" as const } : {}),
  };
  return { request, origin, destination, forwarder, seed };
}

// One whole token by default, like the trigger service's MIN_TRIGGER_AMOUNT.
function minDelivery(values: Values, destination: TokenInfo): bigint {
  const raw = str(values["min-delivery"]) ?? process.env.NEAR_MIN_DELIVERY;
  if (raw === undefined || raw === "") return 10n ** BigInt(destination.decimals);
  if (!/^\d+$/.test(raw)) throw new Error("--min-delivery must be an integer in the destination asset's base units");
  return BigInt(raw);
}

// A live quote pays the forwarder for real, and CREATE2 means a forwarder predicted from the wrong factory or bytecode is an
// address nobody can ever deploy. So the address goes to the trigger service first, which accepts it only when it equals
// `factory.predict` on the chain. With --recipient the caller names the address and owns that check.
async function registerForwarder(plan: Plan, values: Values): Promise<string | undefined> {
  if (str(values.recipient)) return undefined;
  const triggerUrl = str(values["trigger-url"]) ?? process.env.TRIGGER_URL ?? "http://127.0.0.1:8787";
  const user = deriveUser(plan.seed!);
  try {
    const { created } = await registerDeposit(triggerUrl, { account: user.assetHubAccount, owner: user.owner.address, address: plan.forwarder });
    return `${plan.forwarder} ${created ? "registered with" : "already known to"} the trigger service (Asset Hub ${user.assetHubAddress})`;
  } catch (error) {
    throw new Error(`the trigger service at ${triggerUrl} did not accept ${plan.forwarder} (${describeError(error)}); no live quote was opened`);
  }
}

async function topup(client: OneClickClient, url: string, values: Values, quoteKey: string): Promise<void> {
  const started = Date.now();
  const step = (what: string, text: string) => console.log(`+${((Date.now() - started) / 1000).toFixed(1).padStart(5)}s  ${what.padEnd(10)} ${text}`);
  const plan = await planLeg(client, values, false);
  const { request, origin, destination, forwarder } = plan;
  const triggerUrl = str(values["trigger-url"]) ?? process.env.TRIGGER_URL ?? "http://127.0.0.1:8787";

  const registered = await registerForwarder(plan, values);
  if (registered) step("register", registered);
  const before = await triggerDeposits(triggerUrl, forwarder);

  const quote = checkQuote(request, await client.quote(buildQuoteRequest(request)), quoteKey);
  const depositAddress = quote.depositAddress!;
  step(
    "quote",
    `${fromBaseUnits(quote.amountIn, origin)} ${label(origin)} -> ${fromBaseUnits(quote.amountOut, destination)} ${label(destination)} ` +
      `(at worst ${fromBaseUnits(quote.minAmountOut, destination)}), deposit to ${depositAddress}, refunds from ${quote.refundsFrom}`,
  );

  await simDeposit(url, depositAddress, quote.amountIn);
  step("deposit", `${fromBaseUnits(quote.amountIn, origin)} ${label(origin)} arrived at ${depositAddress} (simulated transfer on ${origin.blockchain})`);

  const { final } = await trackSwap(client, depositAddress, {
    intervalMs: 500,
    timeoutMs: 10 * 60_000,
    refundsFrom: quote.refundsFrom,
    onChange: (status) => step("1click", describeStatus(status, destination)),
  });
  const handoff = handoffOf(request.target, final);
  step("handoff", `${fromBaseUnits(handoff.amountOut, destination)} ${label(destination)} paid to the forwarder in ${handoff.destinationTxHashes.join(", ")}`);

  if (before === undefined) return step("trigger", `not registered at ${triggerUrl}; the Snowbridge leg is not watched from here`);
  const deadline = Date.now() + 120_000;
  for (;;) {
    const records = (await triggerDeposits(triggerUrl, forwarder)) ?? [];
    const fresh = records.filter((record) => !before.some((old) => old.depositId === record.depositId));
    if (fresh.length > 0) {
      for (const record of fresh) step("trigger", `Snowbridge deposit ${record.depositId} of ${record.amount} base units, trigger tx ${record.txHash}`);
      return;
    }
    if (Date.now() > deadline) return step("trigger", "no trigger within 120 s; check the trigger service's /status");
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
}

// A refund into the device's Intents account, moved on to the forwarder: a quote paid from that account (`depositType: INTENTS`),
// checked like any quote, then the one transfer intent 1Click asks for, checked and signed by the refund key on the device. From
// there it is a swap like any top-up, tracked until the forwarder is paid.
async function recover(client: OneClickClient, url: string, values: Values, dry: boolean, simulator: boolean, quoteKey: string): Promise<void> {
  const started = Date.now();
  const step = (what: string, text: string) => console.log(`+${((Date.now() - started) / 1000).toFixed(1).padStart(5)}s  ${what.padEnd(10)} ${text}`);
  const refund = deriveRefundAccount(need(str(values.seed) ?? process.env.USER_SEED, "--seed or USER_SEED (the refund key derives from it)"));
  const tokens = await client.tokens();
  let origin: TokenInfo;
  let amount: bigint;
  const refunded = str(values["deposit-address"]);
  if (refunded) {
    // The swap says what came back and where: all of it when it was refunded, what was paid in beyond the quote when it succeeded.
    // Its quote is checked against 1Click's key, so the asset and the refund account are 1Click's word, and only a refund into
    // this device's account is this key's to move.
    const status = await client.status(refunded);
    if (!verifyQuoteSignature(status.quoteResponse, quoteKey)) throw new Error(`the quote of ${refunded} does not verify against ${quoteKey}`);
    const echo = status.quoteResponse.quoteRequest;
    if (echo.refundType !== "INTENTS" || echo.refundTo.toLowerCase() !== refund.intentsAccount) {
      throw new Error(`${refunded} refunds to ${echo.refundType} ${echo.refundTo}, not to this device's Intents account ${refund.intentsAccount}`);
    }
    amount = BigInt(status.swapDetails.refundedAmount ?? "0");
    if (status.status !== "REFUNDED" && !(status.status === "SUCCESS" && amount > 0n)) throw new Error(`${refunded} is ${status.status} and refunded nothing`);
    origin = findAsset(tokens, echo.originAsset);
  } else {
    origin = findAsset(tokens, need(values.from, "--from (or --deposit-address of the refunded swap)"));
    amount = toBaseUnits(need(values.amount, "--amount"), origin);
  }
  if (amount <= 0n) throw new Error("nothing to move: the refund is empty");

  // The balance before anything is opened: 1Click refuses a transfer the balance does not cover without saying why, and the
  // intent signed for it would stay valid until its address closes, ready to take the next refund of this token there.
  const token = ledgerTokenId(origin.assetId);
  const held = await intentsHeld(url, simulator, values, refund.intentsAccount, token);
  step("balance", `${fromBaseUnits(held, origin)} ${label(origin)} (${token}) in Intents account ${refund.intentsAccount}`);
  if (held < amount && !dry) {
    throw new Error(`the Intents account holds ${fromBaseUnits(held, origin)} ${label(origin)}, less than the ${fromBaseUnits(amount, origin)} to move`);
  }

  const plan = await planLeg(client, values, dry, { origin, amount, account: refund.intentsAccount });
  const { request, destination, forwarder } = plan;
  if (!dry) {
    const registered = await registerForwarder(plan, values);
    if (registered) step("register", registered);
  }
  const quote = checkQuote(request, await client.quote(buildQuoteRequest(request)), quoteKey);
  step(
    "quote",
    `${fromBaseUnits(quote.amountIn, origin)} ${label(origin)} from Intents account ${refund.intentsAccount} -> ${fromBaseUnits(quote.amountOut, destination)} ` +
      `${label(destination)} (at worst ${fromBaseUnits(quote.minAmountOut, destination)}) into ${forwarder}`,
  );
  if (dry) return;

  const depositAddress = quote.depositAddress!;
  const { intent } = await client.generateIntent(depositAddress, refund.intentsAccount);
  checkIntent(intent.payload, { signer: refund.intentsAccount, depositAddress, assetId: origin.assetId, amount: quote.amountIn, closesAt: quote.inactiveAt! });
  const { intentHash } = await client.submitIntent(await signIntent(intent.payload, refund.key));
  step("intent", `one transfer of ${fromBaseUnits(quote.amountIn, origin)} ${label(origin)} to ${depositAddress}, checked and signed on the device (${intentHash})`);

  const { final } = await trackSwap(client, depositAddress, {
    intervalMs: simulator ? 500 : 3_000,
    timeoutMs: integer(str(values["timeout-minutes"]) ?? "30", "--timeout-minutes") * 60_000,
    refundsFrom: quote.refundsFrom,
    onChange: (status) => step("1click", describeStatus(status, destination)),
  });
  const handoff = handoffOf(request.target, final);
  step("handoff", `${fromBaseUnits(handoff.amountOut, destination)} ${label(destination)} paid to the forwarder in ${handoff.destinationTxHashes.join(", ")}`);
}

async function triggerDeposits(triggerUrl: string, forwarder: Address): Promise<DepositRecord[] | undefined> {
  try {
    return (await getDeposits(triggerUrl, forwarder)).deposits;
  } catch (error) {
    if (error instanceof TriggerApiError && error.status === 404) return undefined;
    throw error;
  }
}

async function simKey(url: string): Promise<string> {
  const response = await fetch(new URL("/sim/key", url));
  if (!response.ok) throw new Error(`${url} is neither 1Click nor the simulator (no /sim/key); pass --quote-key`);
  return ((await response.json()) as { publicKey: string }).publicKey;
}

// What an Intents account holds of a ledger token: the simulator's ledger locally, intents.near over NEAR RPC anywhere else.
function intentsHeld(url: string, simulator: boolean, values: Values, account: string, token: string): Promise<bigint> {
  return simulator ? simBalance(url, account, token) : intentsBalance(account, token, str(values["rpc-url"]) ?? process.env.NEAR_RPC_URL);
}

async function simBalance(url: string, account: string, token: string): Promise<bigint> {
  const response = await fetch(new URL(`/sim/balance?${new URLSearchParams({ account, token })}`, url));
  const body = (await response.json()) as { balance?: string; message?: string };
  if (!response.ok || body.balance === undefined) throw new Error(`simulator balance failed: ${body.message ?? response.status}`);
  return BigInt(body.balance);
}

async function simDeposit(url: string, depositAddress: string, amount: bigint, txHash?: string): Promise<StatusResponse> {
  const response = await fetch(new URL("/sim/deposit", url), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ depositAddress, amount: amount.toString(), ...(txHash ? { txHash } : {}) }),
  });
  const body = (await response.json()) as StatusResponse & { message?: string };
  if (!response.ok) throw new Error(`simulated deposit refused: ${body.message ?? response.status}`);
  return body;
}

function describeStatus(status: StatusResponse, destination: TokenInfo): string {
  const details = status.swapDetails;
  switch (status.status) {
    case "SUCCESS":
      return `SUCCESS, ${fromBaseUnits(details.amountOut ?? "0", destination)} ${label(destination)} out`;
    case "REFUNDED":
      return `REFUNDED (${details.refundReason ?? "no reason given"}), ${details.refundedAmountFormatted ?? "?"} back to the refund account`;
    default:
      return status.status;
  }
}

function describeQuote(request: LegRequest, quote: LegQuote, plan: Plan) {
  const { origin, destination } = plan;
  const amount = (value: bigint, token: TokenInfo) => `${fromBaseUnits(value, token)} ${label(token)}`;
  return {
    dry: quote.dry,
    swapType: request.swapType,
    from: label(origin),
    to: label(destination),
    recipient: request.target.forwarder,
    refund: request.refund,
    amountIn: amount(quote.amountIn, origin),
    minAmountIn: amount(quote.minAmountIn, origin),
    amountOut: amount(quote.amountOut, destination),
    minAmountOut: amount(quote.minAmountOut, destination),
    withdrawFee: amount(quote.withdrawFee, destination),
    refundFee: amount(quote.refundFee, origin),
    timeEstimateSec: quote.timeEstimateSec,
    depositAddress: quote.depositAddress,
    refundsFrom: quote.refundsFrom,
    inactiveAt: quote.inactiveAt,
    correlationId: quote.correlationId,
  };
}

function str(value: string | boolean | undefined): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function need(value: string | boolean | undefined, name: string): string {
  const text = str(value);
  if (!text) throw new Error(`missing ${name}`);
  return text;
}

function integer(value: string, name: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) throw new Error(`${name} must be a non-negative integer`);
  return parsed;
}

function print(value: unknown): void {
  console.log(JSON.stringify(value, (_key, item) => (typeof item === "bigint" ? item.toString() : item), 2));
}

main().catch((error: unknown) => {
  console.error(describeError(error));
  process.exitCode = 1;
});
