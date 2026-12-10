import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Address } from "viem";
import { loadForwarderCreationCode } from "../src/common/artifacts";
import { deriveUser, predictDepositAddress } from "../src/user";
import { OneClickClient, OneClickError, type SignedIntent, type TokenInfo } from "../src/near/api";
import { ETHEREUM_USDC, findAsset, fromBaseUnits, label, toBaseUnits } from "../src/near/assets";
import { deriveRefundAccount } from "../src/near/identity";
import { checkIntent, NEAR_RPC_URL, signIntent, VERIFIER } from "../src/near/intents";
import { buildQuoteRequest, checkQuote, handoffOf, type LegRequest } from "../src/near/leg";
import { verifyQuoteSignature } from "../src/near/signature";
import { OneClickSim } from "../src/near/sim/engine";
import { DryRunPrices, FixedPrices, SimRejection } from "../src/near/sim/prices";
import { startAnvil, type Anvil } from "./helpers/anvil";
import { localTreasury, silent } from "./helpers/near";
import { deployStack, tokenBalance } from "./helpers/stack";

// The dry runs: real, unauthenticated 1Click dry quotes, which price and validate a request but open no address and move
// nothing. 1Click has no testnet, so this is as close to the real service as a test gets without money. One test opens live
// quotes paid from the test seed's Intents account, which holds nothing, so their signed transfers cannot move anything.
// Run with NEAR_LIVE=1 pnpm vitest run test/near.live.test.ts
const live = process.env.NEAR_LIVE === "1";
const SEED = "near-live-dry-run";
// No factory is deployed for this: the forwarder only has to be the address the real factory would predict.
const FACTORY: Address = "0x00000000000000000000000000000000000fac70";

const SOURCES: [string, string][] = [
  ["BTC(OMNI)@btc", "0.002"],
  ["USDT@tron", "150"],
  ["TRX@tron", "500"],
  ["SOL@sol", "2"],
  ["USDC@sol", "150"],
  ["USDT@sol", "150"],
  ["BNB@bsc", "0.3"],
  ["USDT@bsc", "150"],
  ["ETH@arb", "0.1"],
  ["USDC@arb", "150"],
  ["USDT0@arb", "150"],
];

const pause = () => new Promise((resolve) => setTimeout(resolve, 300));

describe.skipIf(!live)("1Click dry runs (live)", () => {
  const client = new OneClickClient({ apiKey: process.env.ONE_CLICK_API_KEY });
  const user = deriveUser(SEED);
  const forwarder = predictDepositAddress({ factory: FACTORY, account: user.assetHubAccount, owner: user.owner.address, creationCode: loadForwarderCreationCode() });
  const refund = deriveRefundAccount(SEED).intentsAccount;
  let tokens: TokenInfo[];
  let anvil: Anvil | undefined;

  beforeAll(async () => {
    tokens = await client.tokens();
  });

  afterAll(async () => {
    await anvil?.stop();
  });

  const legFor = (from: string, amount: string, overrides: Partial<LegRequest> = {}): LegRequest => {
    const origin = findAsset(tokens, from);
    return {
      target: { forwarder, destinationAsset: ETHEREUM_USDC, minDelivery: 1_000_000n },
      originAsset: origin.assetId,
      amount: toBaseUnits(amount, origin),
      swapType: "EXACT_INPUT",
      slippageBps: 100,
      deadline: new Date(Date.now() + 3_600_000),
      refund: { type: "INTENTS", to: refund },
      dry: true,
      ...overrides,
    };
  };

  it("quotes every source into the user's forwarder, and every quote passes the leg's checks", async () => {
    const usdc = findAsset(tokens, ETHEREUM_USDC);
    const rows = [];
    for (const [from, amount] of SOURCES) {
      const leg = legFor(from, amount);
      const response = await client.quote(buildQuoteRequest(leg));
      const quote = checkQuote(leg, response);
      const inUsd = Number(response.quote.amountInUsd);
      const outUsd = Number(response.quote.amountOutUsd);
      rows.push({
        from: `${amount} ${from}`,
        inUsd: inUsd.toFixed(2),
        out: fromBaseUnits(quote.amountOut, usdc),
        worst: fromBaseUnits(quote.minAmountOut, usdc),
        costPct: (((inUsd - outUsd) / inUsd) * 100).toFixed(2),
        payoutFee: fromBaseUnits(quote.withdrawFee, usdc),
        seconds: quote.timeEstimateSec,
      });
      await pause();
    }
    console.log(`dry quotes into ${forwarder} (keyless, 1% slippage, ${new Date().toISOString()})`);
    console.table(rows);
  });

  it("signs a quote for POA BTC as Omni BTC, so only the Omni id verifies as echoed", async () => {
    const poa = legFor("BTC@btc", "0.002");
    const response = await client.quote(buildQuoteRequest(poa));
    expect(response.quoteRequest.originAsset).toBe("nep141:btc.omft.near");
    expect(verifyQuoteSignature(response)).toBe(false);
    expect(verifyQuoteSignature({ ...response, quoteRequest: { ...response.quoteRequest, originAsset: "1cs_v1:btc:native:coin" } })).toBe(true);
    await pause();
  });

  it("charges a fee for refunds to the origin chain, and none into the Intents account", async () => {
    const rows = [];
    for (const [from, amount, refundTo] of [
      ["BTC(OMNI)@btc", "0.002", "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq"],
      ["USDT@tron", "150", "TNPeeaaFB7K9cmo4uQpcU32zGK8G1NYqeL"],
    ] as const) {
      const origin = findAsset(tokens, from);
      // One leg for the request and the check: two would each take their own deadline, a millisecond apart now and then.
      const intentsLeg = legFor(from, amount);
      const intents = checkQuote(intentsLeg, await client.quote(buildQuoteRequest(intentsLeg)));
      await pause();
      const originLeg = legFor(from, amount, { refund: { type: "ORIGIN_CHAIN", to: refundTo } });
      const originChain = checkQuote(originLeg, await client.quote(buildQuoteRequest(originLeg)));
      await pause();
      expect(intents.refundFee).toBe(0n);
      expect(originChain.refundFee).toBeGreaterThan(0n);
      rows.push({ from, intents: fromBaseUnits(intents.refundFee, origin), originChain: `${fromBaseUnits(originChain.refundFee, origin)} ${label(origin)}` });
    }
    console.table(rows);
  });

  it("answers bad requests exactly as the simulator does, with the simulator's own checks", async () => {
    const payout = { send: () => Promise.reject(new Error("no payouts in this test")), check: async () => "pending" as const };
    // Offline prices, so the amount checks (the Tron minimum, a zero amount) are the simulator's copies, not 1Click passed through.
    const sim = new OneClickSim({ tokens, prices: new FixedPrices(), payout, log: silent });
    const good = buildQuoteRequest(legFor("USDT@tron", "150"));
    const { deadline: _omitted, ...noDeadline } = good;
    const cases: Record<string, unknown>[] = [
      noDeadline,
      { ...good, deadline: new Date(Date.now() - 60_000).toISOString() },
      { ...good, recipient: "0x1234" },
      { ...good, refundTo: refund.toUpperCase().replace("0X", "0x") },
      { ...good, amount: "20000000" },
      { ...good, originAsset: "nep141:nope.near" },
      { ...good, destinationAsset: "nep141:nope.near" },
      { ...good, swapType: "ANY_INPUT" },
      { ...good, amount: "0" },
      { ...good, amount: "1.5" },
      { ...good, refundType: "ORIGIN_CHAIN" },
    ];
    for (const body of cases) {
      const real = await client.quote(body as never).then(
        () => undefined,
        (error: unknown) => error,
      );
      const simulated = await sim.quote(body).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(real).toBeInstanceOf(OneClickError);
      expect(simulated).toBeInstanceOf(SimRejection);
      expect({ status: (simulated as SimRejection).status, message: (simulated as SimRejection).message }).toEqual({
        status: (real as OneClickError).status,
        message: (real as OneClickError).message,
      });
      await pause();
    }
  });

  it("quotes a refund out of the Intents account, whose one transfer the device checks and signs in the form intents.near takes", async () => {
    // Omni BTC, which the ledger holds under another id, and a NEP-141 token held as itself.
    for (const [from, amount] of [["BTC(OMNI)@btc", "0.002"], ["USDC@sol", "5"]] as const) {
      const leg = { ...legFor(from, amount), dry: false, depositType: "INTENTS" as const };
      const quote = checkQuote(leg, await client.quote(buildQuoteRequest(leg)));
      const { intent } = await client.generateIntent(quote.depositAddress!, refund);
      checkIntent(intent.payload, { signer: refund, depositAddress: quote.depositAddress!, assetId: leg.originAsset, amount: quote.amountIn, closesAt: quote.inactiveAt! });
      const signed = await signIntent(intent.payload, deriveRefundAccount(SEED).key);
      // intents.near checks the signature before the balance: another key fails as an unknown public key, so failing on the
      // balance of this empty account means it took the signature.
      expect(await simulateOnVerifier(await signIntent(intent.payload, deriveRefundAccount("someone-else").key)), from).toMatch(/public key .* doesn't exist/);
      expect(await simulateOnVerifier(signed), from).toMatch(/insufficient balance/);
      await expect(client.submitIntent(signed)).rejects.toMatchObject({ status: 400, message: "Signed intent simulation failed" });
      await pause();
    }
  });

  it("runs a whole swap in the simulator at the price of a real dry quote", async () => {
    anvil = await startAnvil();
    const stack = await deployStack(anvil.url);
    const { payout } = await localTreasury(stack, 10_000_000_000n);
    const sim = new OneClickSim({ tokens, prices: new DryRunPrices(client), payout, log: silent });

    const leg = { ...legFor("USDT@tron", "150"), dry: false };
    const response = await sim.quote(buildQuoteRequest(leg));
    const quote = checkQuote(leg, response, sim.quoteKey);
    sim.deposit(quote.depositAddress!, quote.amountIn);
    // The payout is confirmed on a later tick than the one that sent it.
    for (let tick = 0; tick < 100 && sim.status(quote.depositAddress!).status === "PROCESSING"; tick++) {
      await sim.tick();
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const handoff = handoffOf(leg.target, sim.status(quote.depositAddress!));
    expect(handoff.amountOut).toBe(quote.amountOut);
    expect(await tokenBalance(stack, stack.token, forwarder)).toBe(quote.amountOut);
    console.log(`150 USDT@tron -> ${fromBaseUnits(quote.amountOut, findAsset(tokens, ETHEREUM_USDC))} USDC in ${forwarder} at the live price`);
  });
});

// intents.near's simulate_intents, a view call over NEAR RPC: what the verifier would do with the signed intents, without running
// them. Answers with the verifier's own error when it would refuse them.
async function simulateOnVerifier(signed: SignedIntent): Promise<string> {
  const response = await fetch(process.env.NEAR_RPC_URL ?? NEAR_RPC_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    signal: AbortSignal.timeout(15_000),
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: "simulate",
      method: "query",
      params: {
        request_type: "call_function",
        finality: "final",
        account_id: VERIFIER,
        method_name: "simulate_intents",
        args_base64: Buffer.from(JSON.stringify({ signed: [signed] })).toString("base64"),
      },
    }),
  });
  const body = (await response.json()) as { result?: { result?: number[]; error?: unknown }; error?: unknown };
  return body.result?.result ? Buffer.from(body.result.result).toString("utf8") : JSON.stringify(body.result?.error ?? body.error);
}
