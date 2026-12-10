import { execFile } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { getAddress } from "viem";
import { getDeposits } from "../src/user";
import { OneClickClient, OneClickError, type StatusResponse } from "../src/near/api";
import { ETHEREUM_USDC } from "../src/near/assets";
import { deriveRefundAccount } from "../src/near/identity";
import { checkIntent, signIntent } from "../src/near/intents";
import { buildQuoteRequest, checkQuote, handoffOf, LegError, type LegRequest } from "../src/near/leg";
import { OneClickSim } from "../src/near/sim/engine";
import { FixedPrices } from "../src/near/sim/prices";
import { startSimServer } from "../src/near/sim/server";
import { OFFLINE_TOKENS } from "../src/near/sim/tokens";
import { trackSwap } from "../src/near/track";
import { startAnvil, type Anvil } from "./helpers/anvil";
import { newDepositor } from "./helpers/depositor";
import { startHarness } from "./helpers/harness";
import { localTreasury, silent } from "./helpers/near";
import { CLAIMER_HEAD, deployStack, EXECUTION_FEE, expectedDepositId, expectedXcm, gatewayCalls, tokenBalance } from "./helpers/stack";

const BTC = "1cs_v1:btc:native:coin";
const TRON_USDT = "nep141:tron-d28a265909efecdcee7c5028585214ea0b96f015.omft.near";
// The trigger service's default MIN_TRIGGER_AMOUNT for a 6-decimal token: one whole token.
const MIN_DELIVERY = 1_000_000n;
const run = promisify(execFile);
const servicesDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");

let anvil: Anvil;
const closers: (() => Promise<void>)[] = [];

beforeAll(async () => {
  anvil = await startAnvil();
});

afterAll(async () => {
  await anvil.stop();
});

afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

// The local chain plays Ethereum: the POC's registry, factory, router and a mock Snowbridge gateway, the trigger service, and a
// 1Click simulator whose treasury holds the router's token (USDC) and pays out from it.
async function setup() {
  const stack = await deployStack(anvil.url);
  const harness = await startHarness(stack);
  closers.push(harness.close);
  const { treasury, payout } = await localTreasury(stack, 100_000_000_000n);
  const sim = new OneClickSim({ tokens: OFFLINE_TOKENS, prices: new FixedPrices(), payout, log: silent });
  const server = await startSimServer(sim, { tickMs: 20, log: silent });
  closers.push(server.close);
  return { stack, harness, treasury, sim, server, client: new OneClickClient({ baseUrl: server.url }) };
}

function legFor(seed: string, forwarder: `0x${string}`, overrides: Partial<LegRequest> = {}): LegRequest {
  return {
    target: { forwarder, destinationAsset: ETHEREUM_USDC, minDelivery: MIN_DELIVERY },
    originAsset: BTC,
    amount: 200_000n,
    swapType: "EXACT_INPUT",
    slippageBps: 100,
    deadline: new Date(Date.now() + 3_600_000),
    refund: { type: "INTENTS", to: deriveRefundAccount(seed).intentsAccount },
    dry: false,
    ...overrides,
  };
}

// What the phone (or backend) does: quote, then the user pays, then follow the status until it ends.
async function swap(context: Awaited<ReturnType<typeof setup>>, leg: LegRequest, pay = (amountIn: bigint) => amountIn) {
  // Checked against the simulator's key, as a real client checks against 1Click's.
  const quote = checkQuote(leg, await context.client.quote(buildQuoteRequest(leg)), context.sim.quoteKey);
  context.sim.deposit(quote.depositAddress!, pay(quote.amountIn));
  const seen: string[] = [];
  const { final } = await trackSwap(context.client, quote.depositAddress!, { intervalMs: 20, timeoutMs: 10_000, onChange: (status: StatusResponse) => seen.push(status.status) });
  return { quote, final, seen };
}

describe("NEAR leg into the Snowbridge forwarder", () => {
  it("takes BTC through 1Click into the user's forwarder, and the trigger service bridges it to their Asset Hub account", async () => {
    const context = await setup();
    const { stack, harness, treasury } = context;
    const alice = newDepositor(stack, "alice-near");
    await alice.register(harness.baseUrl);
    const leg = legFor("alice-near", alice.deposit);

    const { quote, final, seen } = await swap(context, leg);
    expect(seen.at(-1)).toBe("SUCCESS");
    const handoff = handoffOf(leg.target, final);
    expect(handoff).toMatchObject({ forwarder: alice.deposit, destinationAsset: ETHEREUM_USDC, amountOut: quote.amountOut });

    // 1Click paid an address with no code yet, from its treasury, with a plain transfer.
    expect(await stack.publicClient.getCode({ address: alice.deposit })).toBeUndefined();
    expect(await tokenBalance(stack, stack.token, alice.deposit)).toBe(quote.amountOut);
    const payoutTx = await stack.publicClient.getTransactionReceipt({ hash: handoff.destinationTxHashes[0] as `0x${string}` });
    expect(getAddress(payoutTx.from)).toBe(treasury.account.address);

    // From here it is the Snowbridge POC unchanged: the trigger service sees the balance, deploys and triggers the forwarder.
    await harness.service.tick();
    const depositId = expectedDepositId(alice.deposit, 1n);
    const [call, ...rest] = await gatewayCalls(stack);
    expect(rest).toHaveLength(0);
    expect(call).toMatchObject({ sender: stack.router, token: stack.token, amount: quote.amountOut, executionFee: EXECUTION_FEE, value: EXECUTION_FEE });
    expect(call?.xcm).toBe(expectedXcm(depositId, alice.user.assetHubAccount, stack.token, quote.amountOut));
    expect(call?.claimer).toBe(`${CLAIMER_HEAD}${alice.user.assetHubAccount.slice(2)}`);
    expect(await tokenBalance(stack, stack.token, alice.deposit)).toBe(0n);
    const [record] = (await getDeposits(harness.baseUrl, alice.deposit)).deposits;
    expect(record).toMatchObject({ depositId: depositId.toString(), amount: quote.amountOut.toString(), account: alice.user.assetHubAccount });
  });

  it("refuses the quote before any address is shown when its worst fill is below the trigger minimum", async () => {
    const context = await setup();
    const bob = newDepositor(context.stack, "bob-near");
    // 2,000 sats is about $1.20 of BTC: after the 0.30 USDC payout fee less than one USDC would arrive.
    const leg = legFor("bob-near", bob.deposit, { amount: 2_000n });
    const response = await context.client.quote(buildQuoteRequest(leg));
    expect(() => checkQuote(leg, response, context.sim.quoteKey)).toThrow(LegError);
    expect(() => checkQuote(leg, response, context.sim.quoteKey)).toThrow(/dust/);
    // And a simulated quote never passes as 1Click's.
    expect(() => checkQuote(leg, response)).toThrow(/signature does not verify/);
  });

  it("passes on 1Click's own refusals, such as Tron's $100 minimum", async () => {
    const context = await setup();
    const carol = newDepositor(context.stack, "carol-near");
    const leg = legFor("carol-near", carol.deposit, { originAsset: TRON_USDT, amount: 20_000_000n });
    const error = await context.client.quote(buildQuoteRequest(leg)).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(OneClickError);
    expect(error).toMatchObject({ status: 400, message: "Temporary swap limits: minimum swap amount is $100" });
  });

  it("bridges two NEAR deliveries that land before one trigger as one Snowbridge deposit", async () => {
    const context = await setup();
    const { stack, harness } = context;
    const dave = newDepositor(stack, "dave-near");
    await dave.register(harness.baseUrl);

    const first = await swap(context, legFor("dave-near", dave.deposit));
    const second = await swap(context, legFor("dave-near", dave.deposit, { originAsset: TRON_USDT, amount: 150_000_000n, swapType: "FLEX_INPUT" }));
    const delivered = handoffOf(legFor("dave-near", dave.deposit).target, first.final).amountOut + BigInt(second.final.swapDetails.amountOut!);
    expect(await tokenBalance(stack, stack.token, dave.deposit)).toBe(delivered);

    await harness.service.tick();
    const calls = await gatewayCalls(stack);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.amount).toBe(delivered);
    // So a NEAR swap cannot be matched to a Snowbridge deposit id one to one; the forwarder and the amounts are what tie them.
    expect((await getDeposits(harness.baseUrl, dave.deposit)).deposits.map((record) => record.amount)).toEqual([delivered.toString()]);
  });

  it("leaves nothing for the trigger service when the swap is refunded", async () => {
    const context = await setup();
    const { stack, harness, sim } = context;
    const erin = newDepositor(stack, "erin-near");
    await erin.register(harness.baseUrl);
    sim.setFill(9_800);

    const leg = legFor("erin-near", erin.deposit);
    const { final } = await swap(context, leg);
    expect(final.status).toBe("REFUNDED");
    expect(final.swapDetails.refundReason).toBe("AMOUNT_LESS_THAN_MIN_AMOUNT_OUT");
    expect(() => handoffOf(leg.target, final)).toThrow("swap ended REFUNDED (AMOUNT_LESS_THAN_MIN_AMOUNT_OUT)");

    await harness.service.tick();
    expect(await gatewayCalls(stack)).toHaveLength(0);
    expect(await tokenBalance(stack, stack.token, erin.deposit)).toBe(0n);
  });

  it("finishes a swap refunded into the Intents account: the refund key signs one transfer, the forwarder is paid and bridged", async () => {
    const context = await setup();
    const { stack, harness, sim, client } = context;
    const frank = newDepositor(stack, "frank-near");
    await frank.register(harness.baseUrl);
    sim.setFill(9_800);
    const refunded = await swap(context, legFor("frank-near", frank.deposit));
    expect(refunded.final.status).toBe("REFUNDED");
    expect(await tokenBalance(stack, stack.token, frank.deposit)).toBe(0n);

    // The device moves what came back: a quote paid from its Intents account, then the one transfer 1Click asks for, checked and
    // signed by the refund key.
    sim.setFill(10_000);
    const refund = deriveRefundAccount("frank-near");
    const leg = legFor("frank-near", frank.deposit, { amount: BigInt(refunded.final.swapDetails.refundedAmount!), depositType: "INTENTS" });
    const quote = checkQuote(leg, await client.quote(buildQuoteRequest(leg)), sim.quoteKey);
    const { intent } = await client.generateIntent(quote.depositAddress!, refund.intentsAccount);
    checkIntent(intent.payload, { signer: refund.intentsAccount, depositAddress: quote.depositAddress!, assetId: leg.originAsset, amount: quote.amountIn, closesAt: quote.inactiveAt! });
    await client.submitIntent(await signIntent(intent.payload, refund.key));
    const { final } = await trackSwap(client, quote.depositAddress!, { intervalMs: 20, timeoutMs: 10_000 });
    const handoff = handoffOf(leg.target, final);
    expect(await tokenBalance(stack, stack.token, frank.deposit)).toBe(handoff.amountOut);

    await harness.service.tick();
    const [call, ...rest] = await gatewayCalls(stack);
    expect(rest).toHaveLength(0);
    expect(call).toMatchObject({ sender: stack.router, token: stack.token, amount: handoff.amountOut });
  });

  it("moves a refund on with the near CLI, and refuses one it cannot move before anything is opened or signed", async () => {
    const context = await setup();
    const { stack, harness, sim, server } = context;
    const gina = newDepositor(stack, "gina-near");
    await gina.register(harness.baseUrl);
    sim.setFill(9_800);
    const refunded = await swap(context, legFor("gina-near", gina.deposit));
    expect(refunded.final.status).toBe("REFUNDED");
    sim.setFill(10_000);

    const options = (seed = "gina-near", url = server.url) =>
      ["--url", url, "--seed", seed, "--factory", stack.factory, "--trigger-url", harness.baseUrl, "--to", ETHEREUM_USDC, "--min-delivery", MIN_DELIVERY.toString()];
    const held = async () => JSON.parse((await near("balance", ...options(), "--from", BTC)).out) as { token: string; balance: string };
    expect(await held()).toMatchObject({ token: "nep141:nbtc.bridge.near", balance: "0.002" });

    const opened = sim.list().length;
    const moved = await near("recover", ...options(), "--deposit-address", refunded.quote.depositAddress!);
    expect(moved.code).toBe(0);
    expect(moved.out).toMatch(/balance +0\.002 BTC\(OMNI\)@btc/);
    const recovered = sim.list();
    expect(recovered).toHaveLength(opened + 1);
    expect(recovered.at(-1)!.status).toBe("SUCCESS");
    expect(await tokenBalance(stack, stack.token, gina.deposit)).toBe(BigInt(recovered.at(-1)!.swapDetails.amountOut!));
    expect((await held()).balance).toBe("0");

    // Moved already: refused on the balance, so no quote is opened and nothing is signed.
    const again = await near("recover", ...options(), "--deposit-address", refunded.quote.depositAddress!);
    expect(again.code).toBe(1);
    expect(again.out).toMatch(/holds 0 BTC\(OMNI\)@btc, less than the 0\.002 to move/);
    // Another seed derives another refund account.
    expect((await near("recover", ...options("someone-else"), "--deposit-address", refunded.quote.depositAddress!)).out).toMatch(/not to this device's Intents account/);
    // Only a simulator on this machine is a simulator: anywhere else recover needs --mainnet, and stops before calling it.
    expect((await near("recover", ...options("gina-near", "https://1click.invalid"), "--deposit-address", refunded.quote.depositAddress!)).out).toMatch(/add --mainnet/);
    expect(sim.list()).toHaveLength(opened + 1);
  });
});

// The near CLI as a user runs it; a failure comes back as its exit code and what it printed.
async function near(...args: string[]): Promise<{ code: number; out: string }> {
  try {
    const { stdout } = await run(process.execPath, ["--import", "tsx", "src/near/cli.ts", ...args], { cwd: servicesDir });
    return { code: 0, out: stdout };
  } catch (error) {
    const failed = error as { code?: number; stdout?: string; stderr?: string };
    return { code: failed.code ?? 1, out: `${failed.stdout ?? ""}${failed.stderr ?? ""}` };
  }
}
