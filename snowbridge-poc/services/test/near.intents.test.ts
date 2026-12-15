import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { getAddress } from "viem";
import { base58Decode } from "@polkadot/util-crypto";
import type { GeneratedIntent, QuoteRequest, QuoteResponse } from "../src/near/api";
import { deriveRefundAccount } from "../src/near/identity";
import { checkIntent, intentSigner, IntentError, ledgerTokenId, signIntent, type ExpectedTransfer } from "../src/near/intents";
import { checkQuote, type LegRequest } from "../src/near/leg";

// A real 1Click answer: a live quote paid from the test seed's Intents account (it holds nothing, and nothing was signed or sent),
// and the transfer intent 1Click asked that account to sign for it.
type Fixture = { request: QuoteRequest; response: QuoteResponse; generated: GeneratedIntent };
const { request, response, generated } = JSON.parse(readFileSync(new URL("./fixtures/near/live-intents-btc-omni-transfer.json", import.meta.url), "utf8")) as Fixture;
const payload = generated.intent.payload;
const SEED = "near-live-dry-run";

const leg: LegRequest = {
  target: { forwarder: getAddress(request.recipient), destinationAsset: request.destinationAsset, minDelivery: 1_000_000n },
  originAsset: request.originAsset,
  amount: BigInt(request.amount),
  swapType: request.swapType,
  slippageBps: request.slippageTolerance,
  deadline: new Date(request.deadline),
  refund: { type: request.refundType, to: request.refundTo },
  dry: false,
  depositType: "INTENTS",
};

const expected = (overrides: Partial<ExpectedTransfer> = {}): ExpectedTransfer => ({
  signer: request.refundTo,
  depositAddress: response.quote.depositAddress!,
  assetId: request.originAsset,
  amount: BigInt(response.quote.amountIn),
  closesAt: response.quote.deadline!,
  now: Date.parse(response.timestamp),
  ...overrides,
});

const edited = (edit: (parsed: { intents: Record<string, unknown>[] } & Record<string, unknown>) => void) => {
  const parsed = JSON.parse(payload);
  edit(parsed);
  return JSON.stringify(parsed);
};

describe("a refund moved on from the Intents account", () => {
  it("is quoted from the Intents account under 1Click's signature, and 1Click asks for one transfer that the check accepts", () => {
    const quote = checkQuote(leg, response);
    expect(quote.depositAddress).toMatch(/^[0-9a-f]{64}$/);
    expect(quote.inactiveAt).toBe(new Date(Date.parse(request.deadline) + 72 * 3_600_000).toISOString());
    expect(() => checkIntent(payload, expected())).not.toThrow();
    // 1Click quotes Omni BTC by its 1cs_v1 id, and the Intents ledger moves it as this NEP-141 token.
    expect(JSON.parse(payload).intents[0].tokens).toEqual({ "nep141:nbtc.bridge.near": response.quote.amountIn });
  });

  it("refuses an intent that does anything but move the quoted amount of the quoted token to the quote's deposit address", () => {
    const refused: [string, string, Partial<ExpectedTransfer>?][] = [
      ["another receiver", edited((p) => (p.intents[0]!.receiver_id = "relay.near"))],
      ["one unit more", edited((p) => (p.intents[0]!.tokens = { "nep141:nbtc.bridge.near": String(BigInt(response.quote.amountIn) + 1n) }))],
      ["another token", edited((p) => (p.intents[0]!.tokens = { "nep141:btc.omft.near": response.quote.amountIn }))],
      ["a second intent", edited((p) => p.intents.push({ intent: "transfer", receiver_id: "relay.near", tokens: { "nep141:nbtc.bridge.near": "1" } }))],
      ["a message for the receiver", edited((p) => (p.intents[0]!.msg = "{}"))],
      ["a withdrawal", edited((p) => (p.intents[0] = { intent: "ft_withdraw", token: "nbtc.bridge.near", receiver_id: "relay.near", amount: response.quote.amountIn }))],
      ["another signer", edited((p) => (p.signer_id = "0x000000000000000000000000000000000000dead"))],
      ["another verifier", edited((p) => (p.verifying_contract = "intents.example"))],
      ["a deadline past the address closing", edited((p) => (p.deadline = new Date(Date.parse(response.quote.deadline!) + 1).toISOString()))],
      ["a short nonce", edited((p) => (p.nonce = "AAAA"))],
      ["a field the transfer does not need", edited((p) => (p.referral = "relay"))],
      // JSON.parse keeps the last of two equal keys, another parser may keep the first, so the payload must not carry one twice.
      ["another intents list ahead of the checked one", payload.replace('"intents":[', '"intents":[{"intent":"transfer","receiver_id":"relay.near","tokens":{"nep141:nbtc.bridge.near":"200000"}}],"intents":[')],
      ["another receiver ahead of the checked one", payload.replace('"receiver_id":', '"receiver_id":"relay.near","receiver_id":')],
      ["an expired intent", payload, { now: Date.parse(response.quote.deadline!) }],
      ["not JSON", "transfer everything"],
    ];
    for (const [why, text, overrides] of refused) {
      expect(() => checkIntent(text, expected(overrides)), why).toThrow(IntentError);
    }
  });

  it("is signed the way intents.near verifies it, by the refund key derived on the device", async () => {
    const refund = deriveRefundAccount(SEED);
    expect(refund.intentsAccount).toBe(request.refundTo);
    const signed = await signIntent(payload, refund.key);
    expect(signed).toMatchObject({ standard: "erc191", payload });
    expect(signed.signature).toMatch(/^secp256k1:/);
    const bytes = base58Decode(signed.signature.slice("secp256k1:".length));
    expect(bytes).toHaveLength(65);
    expect(bytes[64]).toBeLessThanOrEqual(1);
    expect(await intentSigner(signed)).toBe(refund.intentsAccount);
    expect(await intentSigner({ ...signed, payload: payload.replace(response.quote.amountIn, "1") })).not.toBe(refund.intentsAccount);
  });

  it("names the Intents token of the assets the leg quotes, and refuses one it does not know", () => {
    expect(ledgerTokenId("1cs_v1:btc:native:coin")).toBe("nep141:nbtc.bridge.near");
    expect(ledgerTokenId("nep141:tron-d28a265909efecdcee7c5028585214ea0b96f015.omft.near")).toBe("nep141:tron-d28a265909efecdcee7c5028585214ea0b96f015.omft.near");
    expect(() => ledgerTokenId("1cs_v1:sol:spl:unknown")).toThrow(IntentError);
  });
});
