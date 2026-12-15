import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getAddress, type Address } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { StatusResponse } from "../src/near/api";
import { ETHEREUM_USDC } from "../src/near/assets";
import { deriveRefundAccount } from "../src/near/identity";
import { checkIntent, signIntent } from "../src/near/intents";
import { verifyQuoteSignature } from "../src/near/signature";
import { loadSimConfig } from "../src/near/sim/config";
import { OneClickSim } from "../src/near/sim/engine";
import { EvmPayout, type Payout } from "../src/near/sim/payout";
import { FixedPrices, SimRejection } from "../src/near/sim/prices";
import { OFFLINE_TOKENS } from "../src/near/sim/tokens";
import { startAnvil, type Anvil } from "./helpers/anvil";
import { localTreasury, silent } from "./helpers/near";
import { deployStack, tokenBalance } from "./helpers/stack";

const BTC = "1cs_v1:btc:native:coin";
const TRON_USDT = "nep141:tron-d28a265909efecdcee7c5028585214ea0b96f015.omft.near";
const REFUND_KEY = deriveRefundAccount("sim-test").key;
const REFUND = deriveRefundAccount("sim-test").intentsAccount;
// What a BTC(OMNI) balance is inside Intents.
const OMNI_BTC = "nep141:nbtc.bridge.near";

let anvil: Anvil;

beforeAll(async () => {
  anvil = await startAnvil();
});

afterAll(async () => {
  await anvil.stop();
});

async function setup(options: { fund?: bigint } = {}) {
  const stack = await deployStack(anvil.url);
  const { treasury, payout } = await localTreasury(stack, options.fund ?? 10_000_000_000n);
  const clock = { now: Date.now() };
  const sim = new OneClickSim({ tokens: OFFLINE_TOKENS, prices: new FixedPrices(), payout, now: () => clock.now, log: silent });
  // An address nobody deployed anything to, like a forwarder before its first trigger.
  const recipient = getAddress(privateKeyToAccount(generatePrivateKey()).address);
  const body = (overrides: Record<string, unknown> = {}) => ({
    dry: false,
    swapType: "EXACT_INPUT",
    slippageTolerance: 100,
    originAsset: BTC,
    depositType: "ORIGIN_CHAIN",
    destinationAsset: ETHEREUM_USDC,
    amount: "200000",
    refundTo: REFUND,
    refundType: "INTENTS",
    recipient,
    recipientType: "DESTINATION_CHAIN",
    deadline: new Date(clock.now + 3_600_000).toISOString(),
    ...overrides,
  });
  const balance = (who: Address = recipient) => tokenBalance(stack, stack.token, who);
  return { stack, treasury, sim, clock, recipient, body, balance };
}

// Ticks until the swap leaves PROCESSING: a payout is confirmed on a later tick than the one that sent it.
async function finish(sim: OneClickSim, depositAddress: string): Promise<StatusResponse> {
  for (let tick = 0; tick < 100; tick++) {
    await sim.tick();
    const current = sim.status(depositAddress);
    if (current.status !== "PROCESSING") return current;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`${depositAddress} is still PROCESSING after 100 ticks`);
}

async function rejection(work: Promise<unknown>): Promise<{ status: number; message: string }> {
  const error = await work.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  if (!(error instanceof SimRejection)) throw new Error(`expected a rejection, got ${String(error)}`);
  return { status: error.status, message: error.message };
}

describe("1Click simulator", () => {
  it("refuses bad requests with the live API's messages", async () => {
    const { sim, body, clock } = await setup({ fund: 0n });
    const { deadline: _omitted, ...noDeadline } = body();
    const { dry: _dry, ...noDry } = body();
    const cases: [Record<string, unknown>, string][] = [
      [noDeadline, "deadline must be a valid ISO 8601 date string"],
      [noDry, "dry should not be empty,dry must be a boolean value"],
      [body({ deadline: new Date(clock.now - 60_000).toISOString() }), "deadline is not valid"],
      [body({ recipient: "0x1234" }), "recipient is not valid"],
      [body({ recipient: "So11111111111111111111111111111111111111112" }), "recipient is not valid"],
      [body({ refundTo: getAddress(REFUND) }), "refundTo is not valid"],
      [body({ originAsset: TRON_USDT, refundType: "ORIGIN_CHAIN", refundTo: REFUND, amount: "150000000" }), "refundTo is not valid"],
      [body({ originAsset: TRON_USDT, amount: "20000000" }), "Temporary swap limits: minimum swap amount is $100"],
      [body({ originAsset: "nep141:nope.near" }), "tokenIn is not valid"],
      [body({ destinationAsset: "nep141:nope.near" }), "tokenOut is not valid"],
      [body({ swapType: "ANY_INPUT" }), "Swap type is not available for unauthorized requests"],
      [body({ swapType: "FOO" }), "swapType must be one of the following values: EXACT_INPUT, EXACT_OUTPUT, FLEX_INPUT, ANY_INPUT"],
      [body({ amount: "0" }), "Amount is too low"],
      [body({ originAsset: TRON_USDT, amount: "0" }), "Temporary swap limits: minimum swap amount is $100"],
    ];
    for (const [request, message] of cases) expect(await rejection(sim.quote(request))).toEqual({ status: 400, message });
    expect((await rejection(sim.quote(body({ amount: "1.5" })))).message).toMatch(/^amount must be specified in base units/);
    expect(await rejection(Promise.resolve().then(() => sim.status("bc1qnobody")))).toEqual({ status: 404, message: "Deposit address bc1qnobody not found" });
  });

  it("opens nothing for a dry quote, and an address valid on no chain for a live one", async () => {
    const { sim, body } = await setup({ fund: 0n });
    const dry = await sim.quote(body({ dry: true }));
    expect(dry.quote.depositAddress).toBeUndefined();
    expect(dry.quote.deadline).toBeUndefined();
    expect(sim.list()).toHaveLength(0);

    const request = body();
    const live = await sim.quote(request);
    expect(live.quote.depositAddress).toMatch(/^sim:btc:[0-9a-f]{24}$/);
    // Live 1Click keeps the address open 72 hours past the requested deadline.
    expect(Date.parse(live.quote.deadline!) - Date.parse(request.deadline)).toBe(72 * 3_600_000);
    expect(live.quote.timeWhenInactive).toBe(live.quote.deadline);
    expect(live.quoteRequest).toMatchObject({ ...request, depositMode: "SIMPLE", insured: false, appFees: [] });
    expect(sim.status(live.quote.depositAddress!).status).toBe("PENDING_DEPOSIT");
  });

  it("signs its quotes like 1Click, with a key of its own that 1Click's never matches", async () => {
    const { sim, body } = await setup({ fund: 0n });
    for (const dry of [true, false]) {
      const response = await sim.quote(body({ dry }));
      expect(verifyQuoteSignature(response, sim.quoteKey)).toBe(true);
      expect(verifyQuoteSignature(response)).toBe(false);
      expect(verifyQuoteSignature({ ...response, quote: { ...response.quote, depositAddress: "sim:btc:000000000000000000000000" } }, sim.quoteKey)).toBe(dry);
    }
  });

  it("pays the recipient with a plain transfer from the treasury once the whole deposit arrived", async () => {
    const { stack, treasury, sim, body, recipient, balance } = await setup();
    const { quote } = await sim.quote(body());
    const address = quote.depositAddress!;

    expect(sim.submitDeposit({ txHash: "btc-tx-1", depositAddress: address }).status).toBe("KNOWN_DEPOSIT_TX");
    expect(sim.deposit(address, BigInt(quote.amountIn), "btc-tx-1").status).toBe("PROCESSING");

    const done = await finish(sim, address);
    expect(done.status).toBe("SUCCESS");
    expect(done.swapDetails).toMatchObject({ amountIn: quote.amountIn, amountOut: quote.amountOut, depositedAmount: quote.amountIn });
    expect(done.swapDetails.originChainTxHashes.map((tx) => tx.hash)).toEqual(["btc-tx-1"]);
    expect(await balance()).toBe(BigInt(quote.amountOut));
    expect(await stack.publicClient.getCode({ address: recipient })).toBeUndefined();
    const receipt = await stack.publicClient.getTransactionReceipt({ hash: done.swapDetails.destinationChainTxHashes[0]!.hash as `0x${string}` });
    expect(getAddress(receipt.from)).toBe(treasury.account.address);
  });

  it("waits on a short deposit and swaps once it is topped up", async () => {
    const { sim, body, balance } = await setup();
    const { quote } = await sim.quote(body());
    const address = quote.depositAddress!;
    const first = BigInt(quote.amountIn) / 2n;

    expect(sim.deposit(address, first).status).toBe("INCOMPLETE_DEPOSIT");
    await sim.tick();
    expect(sim.status(address).status).toBe("INCOMPLETE_DEPOSIT");
    expect(sim.deposit(address, BigInt(quote.amountIn) - first).status).toBe("PROCESSING");
    expect((await finish(sim, address)).status).toBe("SUCCESS");
    expect(await balance()).toBe(BigInt(quote.amountOut));
  });

  it("refunds a short deposit at the requested deadline, less the refund fee, and pays nothing", async () => {
    const { sim, body, clock, balance } = await setup();
    const request = body({ originAsset: TRON_USDT, amount: "150000000", refundType: "ORIGIN_CHAIN", refundTo: "TNPeeaaFB7K9cmo4uQpcU32zGK8G1NYqeL" });
    const { quote } = await sim.quote(request);
    // About 0.80 USDT, as measured for a refund to Tron; a refund into the Intents account would cost nothing.
    const refundFee = BigInt(quote.refundFee!);
    expect(refundFee).toBeGreaterThan(790_000n);
    expect(refundFee).toBeLessThan(810_000n);
    sim.deposit(quote.depositAddress!, 100_000_000n);

    clock.now = Date.parse(request.deadline) - 1;
    await sim.tick();
    expect(sim.status(quote.depositAddress!).status).toBe("INCOMPLETE_DEPOSIT");
    clock.now = Date.parse(request.deadline);
    await sim.tick();

    const refunded = sim.status(quote.depositAddress!);
    expect(refunded.status).toBe("REFUNDED");
    expect(refunded.swapDetails).toMatchObject({ refundReason: "PARTIAL_DEPOSIT", refundedAmount: (100_000_000n - refundFee).toString(), refundFee: quote.refundFee });
    expect(await balance()).toBe(0n);
  });

  it("refunds instead of paying when the fill falls below minAmountOut, and pays the worse fill within it", async () => {
    const { sim, body, balance } = await setup();
    const slipped = await sim.quote(body());
    sim.setFill(9_850);
    sim.deposit(slipped.quote.depositAddress!, BigInt(slipped.quote.amountIn));
    expect((await finish(sim, slipped.quote.depositAddress!)).swapDetails).toMatchObject({ refundReason: "AMOUNT_LESS_THAN_MIN_AMOUNT_OUT", refundedAmount: slipped.quote.amountIn });
    expect(await balance()).toBe(0n);

    const within = await sim.quote(body());
    sim.setFill(9_950);
    sim.deposit(within.quote.depositAddress!, BigInt(within.quote.amountIn));
    const expected = (BigInt(within.quote.amountOut) * 9_950n) / 10_000n;
    expect((await finish(sim, within.quote.depositAddress!)).swapDetails.amountOut).toBe(expected.toString());
    expect(expected).toBeGreaterThanOrEqual(BigInt(within.quote.minAmountOut));
    expect(await balance()).toBe(expected);
  });

  it("leaves an address nobody paid in PENDING_DEPOSIT past its deadline: 1Click has no EXPIRED", async () => {
    const { sim, body, clock } = await setup({ fund: 0n });
    const request = body();
    const { quote } = await sim.quote(request);
    clock.now = Date.parse(request.deadline) + 3_600_000;
    await sim.tick();
    expect(sim.status(quote.depositAddress!).status).toBe("PENDING_DEPOSIT");
  });

  it("swaps whatever arrived from minAmountIn up on FLEX_INPUT, and refunds the excess of EXACT_INPUT", async () => {
    const { sim, body, balance } = await setup();
    const flex = await sim.quote(body({ swapType: "FLEX_INPUT", originAsset: TRON_USDT, amount: "150000000" }));
    expect(flex.quote.minAmountIn).toBe("148500000");
    sim.deposit(flex.quote.depositAddress!, 149_000_000n);
    const flexOut = (BigInt(flex.quote.amountOut) * 149_000_000n) / 150_000_000n;
    expect((await finish(sim, flex.quote.depositAddress!)).swapDetails).toMatchObject({ amountIn: "149000000", amountOut: flexOut.toString() });

    const exact = await sim.quote(body());
    sim.deposit(exact.quote.depositAddress!, BigInt(exact.quote.amountIn) + 5_000n);
    expect((await finish(sim, exact.quote.depositAddress!)).swapDetails).toMatchObject({ amountIn: exact.quote.amountIn, refundedAmount: "5000" });
    expect(await balance()).toBe(flexOut + BigInt(exact.quote.amountOut));
  });

  it("swaps only what was there when processing began; money arriving during processing goes back with the excess", async () => {
    const { sim, body, balance } = await setup();
    const { quote } = await sim.quote(body({ swapType: "FLEX_INPUT", originAsset: TRON_USDT, amount: "150000000" }));
    expect(sim.deposit(quote.depositAddress!, 150_000_000n).status).toBe("PROCESSING");
    expect(sim.deposit(quote.depositAddress!, 50_000_000n).status).toBe("PROCESSING");
    expect((await finish(sim, quote.depositAddress!)).swapDetails).toMatchObject({ amountIn: "150000000", amountOut: quote.amountOut, refundedAmount: "50000000", depositedAmount: "200000000" });
    expect(await balance()).toBe(BigInt(quote.amountOut));
  });

  it("swaps a FLEX_INPUT deposit of exactly minAmountIn at the quoted price, even when rounding leaves it a unit under minAmountOut", async () => {
    const { sim, body, balance } = await setup();
    const { quote } = await sim.quote(body({ swapType: "FLEX_INPUT", originAsset: TRON_USDT, amount: "150000001" }));
    const minAmountIn = BigInt(quote.minAmountIn);
    const atQuote = (BigInt(quote.amountOut) * minAmountIn) / BigInt(quote.amountIn);
    expect(atQuote).toBeLessThan(BigInt(quote.minAmountOut));
    sim.deposit(quote.depositAddress!, minAmountIn);
    expect((await finish(sim, quote.depositAddress!)).status).toBe("SUCCESS");
    expect(await balance()).toBe(atQuote);
  });

  it("stays PROCESSING while the payout waits for a block, however long, and succeeds once it lands", async () => {
    const { stack, sim, body, balance } = await setup();
    const { quote } = await sim.quote(body());
    await stack.testClient.setAutomine(false);
    try {
      sim.deposit(quote.depositAddress!, BigInt(quote.amountIn));
      await sim.tick();
      const waiting = sim.status(quote.depositAddress!);
      expect(waiting.status).toBe("PROCESSING");
      expect(waiting.swapDetails.destinationChainTxHashes).toHaveLength(1);
      for (let tick = 0; tick < 5; tick++) await sim.tick();
      expect(sim.status(quote.depositAddress!).status).toBe("PROCESSING");
      expect(await balance()).toBe(0n);

      await stack.testClient.mine({ blocks: 1 });
      expect((await finish(sim, quote.depositAddress!)).status).toBe("SUCCESS");
      expect(await balance()).toBe(BigInt(quote.amountOut));
    } finally {
      await stack.testClient.setAutomine(true);
    }
  });

  it("pays once and succeeds when the node takes the payout but its answer is lost", async () => {
    const { stack, treasury, body, clock, balance } = await setup();
    // In front of the node: every transaction is passed on, but its answer never comes back.
    const lossy = createServer((request, response) => {
      void (async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk as Buffer);
        const call = Buffer.concat(chunks).toString("utf8");
        const upstream = await fetch(anvil.url, { method: "POST", headers: { "content-type": "application/json" }, body: call });
        const answer = await upstream.text();
        if ((JSON.parse(call) as { method?: string }).method === "eth_sendRawTransaction") response.writeHead(504).end();
        else response.writeHead(upstream.status, { "content-type": "application/json" }).end(answer);
      })();
    });
    await new Promise<void>((resolve) => lossy.listen(0, "127.0.0.1", resolve));
    try {
      const url = `http://127.0.0.1:${(lossy.address() as AddressInfo).port}`;
      const payout = await EvmPayout.create(url, treasury.key, { [ETHEREUM_USDC]: { token: stack.token, decimals: 6 } });
      const sim = new OneClickSim({ tokens: OFFLINE_TOKENS, prices: new FixedPrices(), payout, now: () => clock.now, log: silent });
      const { quote } = await sim.quote(body());
      sim.deposit(quote.depositAddress!, BigInt(quote.amountIn));
      expect((await finish(sim, quote.depositAddress!)).status).toBe("SUCCESS");
      expect(await balance()).toBe(BigInt(quote.amountOut));
    } finally {
      lossy.closeAllConnections();
      await new Promise<void>((resolve) => lossy.close(() => resolve()));
    }
  });

  it("refuses a fill outside 1 to 20000 basis points, which would otherwise stall its swaps", () => {
    const payout: Payout = { send: () => Promise.reject(new Error("no payouts here")), check: async () => "pending" };
    for (const fillBps of [0, Number.NaN, 1.5, 20_001]) {
      expect(() => new OneClickSim({ tokens: OFFLINE_TOKENS, prices: new FixedPrices(), payout, fillBps, log: silent })).toThrow(/fill must be/);
    }
    const env = { SIM_RPC_URL: "http://127.0.0.1:8545", SIM_TREASURY_KEY: `0x${"11".repeat(32)}`, SIM_TOKENS: `${ETHEREUM_USDC}=0x${"22".repeat(20)}` };
    expect(loadSimConfig(env).fillBps).toBe(10_000);
    expect(() => loadSimConfig({ ...env, SIM_FILL_BPS: "0" })).toThrow(/SIM_FILL_BPS/);
  });

  it("fails the swap when the treasury cannot pay", async () => {
    const { sim, body, balance } = await setup({ fund: 0n });
    const { quote } = await sim.quote(body());
    sim.deposit(quote.depositAddress!, BigInt(quote.amountIn));
    expect((await finish(sim, quote.depositAddress!)).status).toBe("FAILED");
    expect(await balance()).toBe(0n);
  });

  it("credits a refund into the Intents account, and moves it on to the recipient with the transfer intent the refund key signs", async () => {
    const { sim, body, clock, balance } = await setup();
    sim.setFill(9_850);
    const { quote } = await sim.quote(body());
    sim.deposit(quote.depositAddress!, BigInt(quote.amountIn));
    expect((await finish(sim, quote.depositAddress!)).status).toBe("REFUNDED");
    // An INTENTS refund costs nothing, so the whole deposit is back, held as the ledger token.
    const held = sim.balance(REFUND, OMNI_BTC);
    expect(held).toBe(BigInt(quote.amountIn));

    sim.setFill(10_000);
    const funded = await sim.quote(body({ depositType: "INTENTS", amount: held.toString() }));
    expect(funded.quote.depositAddress).toMatch(/^[0-9a-f]{64}$/);
    const { intent } = sim.generateIntent({ type: "swap_transfer", standard: "erc191", signerId: REFUND, depositAddress: funded.quote.depositAddress });
    checkIntent(intent.payload, { signer: REFUND, depositAddress: funded.quote.depositAddress!, assetId: BTC, amount: held, closesAt: funded.quote.deadline!, now: clock.now });
    const { intentHash } = await sim.submitIntent({ type: "swap_transfer", signedData: await signIntent(intent.payload, REFUND_KEY) });
    expect(sim.balance(REFUND, OMNI_BTC)).toBe(0n);

    const done = await finish(sim, funded.quote.depositAddress!);
    expect(done.status).toBe("SUCCESS");
    expect(done.swapDetails.intentHashes).toEqual([intentHash]);
    expect(await balance()).toBe(BigInt(funded.quote.amountOut));
  });

  it("refuses a signed intent the way the live API does: unreadable, another signer, more than the balance, or replayed", async () => {
    const { sim, body } = await setup({ fund: 0n });
    sim.credit(REFUND, OMNI_BTC, 100_000n);
    const funded = await sim.quote(body({ depositType: "INTENTS", amount: "200000" }));
    const ask = { type: "swap_transfer", standard: "erc191", signerId: REFUND, depositAddress: funded.quote.depositAddress };
    const { payload } = sim.generateIntent(ask).intent;
    const submit = async (signedData: unknown) => rejection(sim.submitIntent({ type: "swap_transfer", signedData }));

    expect(await submit({ standard: "erc191", payload: "{}", signature: "secp256k1:1" })).toEqual({ status: 400, message: "Cannot parse signed intent" });
    expect(await submit(await signIntent(payload, REFUND_KEY))).toEqual({ status: 400, message: "Signed intent simulation failed" });
    expect(sim.balance(REFUND, OMNI_BTC)).toBe(100_000n);

    // With the balance covering the transfer, only the signature can refuse another key's intent.
    sim.credit(REFUND, OMNI_BTC, 100_000n);
    expect(await submit(await signIntent(payload, deriveRefundAccount("someone-else").key))).toEqual({ status: 400, message: "Signed intent simulation failed" });
    expect(sim.balance(REFUND, OMNI_BTC)).toBe(200_000n);

    const signed = await signIntent(payload, REFUND_KEY);
    await sim.submitIntent({ type: "swap_transfer", signedData: signed });
    sim.credit(REFUND, OMNI_BTC, 200_000n);
    expect(await submit(signed)).toEqual({ status: 400, message: "Signed intent simulation failed" });

    const onChain = await sim.quote(body());
    expect((await rejection(Promise.resolve().then(() => sim.generateIntent({ ...ask, depositAddress: onChain.quote.depositAddress })))).status).toBe(400);
    expect((await rejection(Promise.resolve().then(() => sim.generateIntent({ type: "swap_transfer" })))).message).toMatch(/^Validation failed: standard: standard must be one of/);
  });
});
