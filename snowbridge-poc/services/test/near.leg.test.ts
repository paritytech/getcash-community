import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { getAddress, type Address } from "viem";
import type { QuoteRequest, QuoteResponse, StatusResponse } from "../src/near/api";
import { deriveRefundAccount } from "../src/near/identity";
import { buildQuoteRequest, checkQuote, handoffOf, LegError, type LegRequest } from "../src/near/leg";
import { newQuoteSigner, verifyQuoteSignature } from "../src/near/signature";

// Real 1Click answers, unauthenticated, with a placeholder forwarder as the recipient; their signatures are 1Click's own. The
// dry quotes open nothing. The live quotes opened a deposit address that nobody paid, and carry its status as well.
type Fixture = { request: QuoteRequest; response: QuoteResponse; status?: StatusResponse };
const fixture = (name: string): Fixture => JSON.parse(readFileSync(new URL(`./fixtures/near/${name}.json`, import.meta.url), "utf8")) as Fixture;
const FIXTURES = ["dry-btc-omni-exact-input", "dry-tron-usdt-flex-input", "dry-sol-usdc-exact-output"] as const;
const LIVE = ["live-sol-usdc-exact-input", "live-btc-omni-exact-input"] as const;

function legFor({ request }: Fixture, overrides: Partial<LegRequest> = {}): LegRequest {
  return {
    target: { forwarder: getAddress(request.recipient), destinationAsset: request.destinationAsset, minDelivery: 1_000_000n },
    originAsset: request.originAsset,
    amount: BigInt(request.amount),
    swapType: request.swapType,
    slippageBps: request.slippageTolerance,
    deadline: new Date(request.deadline),
    refund: { type: request.refundType, to: request.refundTo },
    dry: request.dry,
    ...overrides,
  };
}

function withEcho(response: QuoteResponse, echo: Record<string, unknown>, quote: Record<string, unknown> = {}): QuoteResponse {
  return { ...response, quoteRequest: { ...response.quoteRequest, ...echo }, quote: { ...response.quote, ...quote } };
}

const shifted = (iso: string, ms: number) => new Date(Date.parse(iso) + ms).toISOString();

describe("NEAR leg quote", () => {
  it.each(FIXTURES)("builds the request 1Click accepted, and accepts its signed answer (%s)", (name) => {
    const captured = fixture(name);
    const leg = legFor(captured);
    expect(buildQuoteRequest(leg)).toEqual(captured.request);

    const quote = checkQuote(leg, captured.response);
    expect(quote.dry).toBe(true);
    expect(quote.depositAddress).toBeUndefined();
    expect(quote.minAmountOut).toBe(BigInt(captured.response.quote.minAmountOut));
    expect(quote.withdrawFee).toBe(300_000n);
    expect(quote.refundFee).toBe(0n);
  });

  it("checks 1Click's signature first, so whatever relays the quote cannot change who is paid or how much", () => {
    const captured = fixture("dry-tron-usdt-flex-input");
    const leg = legFor(captured);
    expect(() => checkQuote(leg, withEcho(captured.response, { recipient: "0x000000000000000000000000000000000000dEaD" }))).toThrow(/signature does not verify/);
    expect(() => checkQuote(leg, withEcho(captured.response, {}, { minAmountOut: "149000000" }))).toThrow(/signature does not verify/);
    expect(() => checkQuote(leg, captured.response, "ed25519:11111111111111111111111111111111")).toThrow(/signature does not verify/);
  });

  it.each(LIVE)("accepts a live quote with its deposit address, and the same signed quote from the status endpoint (%s)", (name) => {
    const captured = fixture(name);
    const leg = legFor(captured);
    expect(buildQuoteRequest(leg)).toEqual(captured.request);
    const quote = checkQuote(leg, captured.response);
    expect(quote).toMatchObject({
      dry: false,
      depositAddress: captured.response.quote.depositAddress,
      refundsFrom: captured.request.deadline,
      inactiveAt: shifted(captured.request.deadline, 72 * 3_600_000),
    });

    // The status endpoint echoes the quote without its correlation id and with unset fields as null; the signature still holds.
    const status = captured.status!;
    expect(status.status).toBe("PENDING_DEPOSIT");
    expect(status.quoteResponse.signature).toBe(captured.response.signature);
    expect(checkQuote(leg, status.quoteResponse).depositAddress).toBe(quote.depositAddress);

    expect(verifyQuoteSignature(withEcho(captured.response, {}, { depositAddress: "bc1q0000000000000000000000000000000000000000" }))).toBe(false);
    expect(verifyQuoteSignature(withEcho(captured.response, {}, { deadline: shifted(captured.request.deadline, 73 * 3_600_000) }))).toBe(false);
  });

  it("finds that 1Click signs a POA BTC quote as Omni BTC, so only the Omni id verifies", () => {
    const { response } = fixture("dry-btc-poa-alias");
    expect(response.quoteRequest.originAsset).toBe("nep141:btc.omft.near");
    expect(verifyQuoteSignature(response)).toBe(false);
    expect(verifyQuoteSignature(withEcho(response, { originAsset: "1cs_v1:btc:native:coin" }))).toBe(true);
    expect(() => checkQuote(legFor(fixture("dry-btc-poa-alias")), response)).toThrow(/signs BTC quotes as 1cs_v1:btc:native:coin/);
  });

  it("names the forwarder checksummed and the Intents refund account in lowercase, which is the only form 1Click takes", () => {
    const refund = deriveRefundAccount("fixture-user");
    const forwarder = "0x5b38da6a701c568545dcfcb03fcb875f56beddc4" as Address;
    const request = buildQuoteRequest({ ...legFor(fixture("dry-btc-omni-exact-input")), target: { forwarder, destinationAsset: "x", minDelivery: 1n }, refund: { type: "INTENTS", to: refund.key.address } });
    expect(request.recipient).toBe(getAddress(forwarder));
    expect(request.refundTo).toBe(refund.intentsAccount);
    expect(refund.intentsAccount).toBe("0x5bf8b7a445e539c45ae7b00fe283cc42e4b17730");
    expect(request.recipientType).toBe("DESTINATION_CHAIN");
    expect(request.depositType).toBe("ORIGIN_CHAIN");
  });

  // With the signature check off (null), the echo checks still hold on their own.
  it("refuses an echo that would pay anyone but the forwarder, or in another token", () => {
    const captured = fixture("dry-btc-omni-exact-input");
    const leg = legFor(captured);
    const check = (echo: Record<string, unknown>) => () => checkQuote(leg, withEcho(captured.response, echo), null);
    expect(check({ recipient: "0x000000000000000000000000000000000000dEaD" })).toThrow(/not the forwarder/);
    expect(check({ destinationAsset: "nep141:eth-0xdac17f958d2ee523a2206206994597c13d831ec7.omft.near" })).toThrow(/destinationAsset/);
    expect(check({ refundTo: "0x000000000000000000000000000000000000dead" })).toThrow(/refundTo/);
    expect(check({ amount: "100000" })).toThrow(/amount/);
    expect(check({ deadline: shifted(captured.request.deadline, 1_000) })).toThrow(/deadline/);
  });

  it("refuses a validly signed quote that carries a field the request never sent", () => {
    const captured = fixture("dry-btc-omni-exact-input");
    const leg = legFor(captured);
    const signer = newQuoteSigner();
    const signed = (echo: Record<string, unknown>) => {
      const response = withEcho(captured.response, echo);
      return { ...response, signature: signer.sign(response) };
    };
    for (const [field, value] of [
      ["virtualChainRecipient", "0x000000000000000000000000000000000000dEaD"],
      ["virtualChainRefundRecipient", "0x000000000000000000000000000000000000dEaD"],
      ["customRecipientMsg", '{"receiver_id":"someone.near"}'],
      ["referral", "someone"],
    ] as const) {
      const response = signed({ [field]: value });
      expect(verifyQuoteSignature(response, signer.publicKey)).toBe(true);
      expect(() => checkQuote(leg, response, signer.publicKey)).toThrow(new RegExp(field));
    }
    expect(checkQuote(leg, signed({ customRecipientMsg: "", referral: "" }), signer.publicKey).dry).toBe(true);
  });

  it("refuses a quote whose worst fill would stay in the forwarder as dust", () => {
    const captured = fixture("dry-tron-usdt-flex-input");
    const minAmountOut = BigInt(captured.response.quote.minAmountOut);
    const leg = legFor(captured);
    expect(checkQuote({ ...leg, target: { ...leg.target, minDelivery: minAmountOut } }, captured.response).minAmountOut).toBe(minAmountOut);
    expect(() => checkQuote({ ...leg, target: { ...leg.target, minDelivery: minAmountOut + 1n } }, captured.response)).toThrow(/dust/);
  });

  it("refuses a live quote without a deposit address, with a deposit memo, or whose address does not close 72 hours after the requested deadline", () => {
    const captured = fixture("dry-btc-omni-exact-input");
    const live = legFor(captured, { dry: false });
    const requested = captured.request.deadline;
    const check = (quote: Record<string, unknown>) => checkQuote(live, withEcho(captured.response, { dry: false }, quote), null);
    expect(() => check({})).toThrow(/no deposit address/);
    expect(() => check({ depositAddress: "bc1qexample", depositMemo: "4242", deadline: shifted(requested, 72 * 3_600_000) })).toThrow(/deposit memo/);
    expect(() => check({ depositAddress: "bc1qexample", deadline: shifted(requested, -1_000) })).toThrow(/closes at/);
    expect(() => check({ depositAddress: "bc1qexample", deadline: shifted(requested, 73 * 3_600_000) })).toThrow(/closes at/);
    expect(check({ depositAddress: "bc1qexample", deadline: shifted(requested, 72 * 3_600_000) })).toMatchObject({
      depositAddress: "bc1qexample",
      refundsFrom: requested,
      inactiveAt: shifted(requested, 72 * 3_600_000),
    });
  });

  it("refuses a genuine live quote once a relay moves the unsigned request deadline", () => {
    const captured = fixture("live-sol-usdc-exact-input");
    // The device asked for refunds from 14:52; the relay asked 1Click for 13:54 and wrote 14:52 into the echo. The signature
    // still verifies, because a live quote signs the closing time instead of the request deadline.
    const moved = shifted(captured.request.deadline, 58 * 60_000);
    const rewritten = withEcho(captured.response, { deadline: moved });
    expect(verifyQuoteSignature(rewritten)).toBe(true);
    expect(() => checkQuote(legFor(captured, { deadline: new Date(moved) }), rewritten)).toThrow(/closes at 2026-12-07T13:54:00.000Z, not 2026-12-07T14:52:00.000Z/);
  });

  it("refuses a genuine dry answer to a live request", () => {
    const captured = fixture("dry-btc-omni-exact-input");
    expect(() => checkQuote(legFor(captured, { dry: false }), captured.response)).toThrow(/quote has dry true/);
  });
});

describe("NEAR leg handoff", () => {
  const captured = fixture("dry-btc-omni-exact-input");
  const leg = legFor(captured);
  const status = (overrides: Partial<StatusResponse>, details: Partial<StatusResponse["swapDetails"]> = {}): StatusResponse => ({
    correlationId: "c",
    quoteResponse: withEcho(captured.response, {}, { depositAddress: "bc1qexample" }),
    status: "SUCCESS",
    updatedAt: "2026-12-03T13:00:00.000Z",
    swapDetails: { intentHashes: [], nearTxHashes: [], originChainTxHashes: [], destinationChainTxHashes: [{ hash: "0xabc", explorerUrl: "" }], amountOut: "105000000", ...details },
    ...overrides,
  });

  it("hands over what was paid, where, and in which transaction", () => {
    expect(handoffOf(leg.target, status({}))).toEqual({
      depositAddress: "bc1qexample",
      forwarder: leg.target.forwarder,
      destinationAsset: leg.target.destinationAsset,
      amountOut: 105_000_000n,
      destinationTxHashes: ["0xabc"],
      correlationId: "c",
    });
  });

  it("has nothing to hand over unless the swap succeeded, and says why", () => {
    expect(() => handoffOf(leg.target, status({ status: "REFUNDED" }, { refundReason: "PARTIAL_DEPOSIT" }))).toThrow(new LegError("swap ended REFUNDED (PARTIAL_DEPOSIT)"));
    expect(() => handoffOf(leg.target, status({ status: "FAILED" }))).toThrow(/FAILED/);
    expect(() => handoffOf({ ...leg.target, forwarder: "0x000000000000000000000000000000000000dEaD" }, status({}))).toThrow(/swap paid/);
  });
});
