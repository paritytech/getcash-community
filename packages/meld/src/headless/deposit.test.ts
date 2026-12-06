import { describe, expect, it, vi } from "vitest";
import type { ReverseQuoteInput } from "@getsome/core";
import type { MeldClientLike, MeldStatusResult } from "../client";
import { createMeldRail } from "../rail";
import { orderRecordOf, resumeHeadlessOrder } from "./deposit";
import type { HeadlessOption, HeadlessOrder, HeadlessOrderRequest } from "./types";

const BURNER = "15oF4uVJwmo4TdGW7VfQxNLavjCXviqxT9S1MgbjMNHr6Sp5";
const TARGET: ReverseQuoteInput = {
  sourceId: "dot-assethub",
  target: { amount: 200_000_000_000n, decimals: 10 },
};
const OPTION: HeadlessOption = {
  provider: "BANXA",
  country: "DE",
  fiat: "EUR",
  sourceAmount: "141.89",
  destinationCurrencyCode: "DOT",
  paymentMethodType: "SEPA",
};

/** A headless rail over one quote line, and the deposit it opens for `order`. */
async function open(order: HeadlessOrder | Error) {
  const createSession = vi.fn();
  const client = {
    getQuote: async () => ({
      quotes: [{ serviceProvider: "BANXA", sourceAmount: "141.89", destinationAmount: "20.63" }],
    }),
    createSession,
  } as unknown as MeldClientLike;
  const requests: HeadlessOrderRequest[] = [];
  const onOrder = vi.fn();
  const rail = createMeldRail({
    client,
    country: "DE",
    fiat: "EUR",
    method: "BANK_TRANSFER",
    paymentMethodType: "SEPA",
    headless: {
      placeOrder: async (request) => {
        requests.push(request);
        if (order instanceof Error) throw order;
        return order;
      },
      onOrder,
    },
  });
  const quote = await rail.getQuote(TARGET);
  const channel = await rail
    .requestDepositAddress({ quote, destAddress: BURNER })
    .catch((error: unknown) => error);
  return { channel, requests, onOrder, createSession };
}

describe("a headless deposit", () => {
  it("places one order for the quoted option, keyed by the burner", async () => {
    const order: HeadlessOrder = {
      fundingRequestId: "funding-1",
      surface: "bank",
      instructions: { iban: "DE00" },
      expiresAt: 1_800_000_000_000,
    };
    const { channel, requests, onOrder, createSession } = await open(order);
    expect(requests).toEqual([
      { ...OPTION, walletAddress: BURNER, idempotencyKey: `getcash-order-${BURNER}` },
    ]);
    expect(onOrder).toHaveBeenCalledWith(order, OPTION);
    expect(channel).toMatchObject({
      depositChannelId: "funding-1",
      deposit: { address: BURNER, expiresAt: 1_800_000_000_000 },
    });
    expect(channel).not.toHaveProperty("deposit.payUrl");
    expect(createSession).not.toHaveBeenCalled();
  });

  it("gives a card order the resume window", async () => {
    const before = Date.now();
    const { channel } = await open({
      fundingRequestId: "funding-2",
      surface: "card",
      checkout: {},
    });
    expect((channel as { deposit: { expiresAt: number } }).deposit.expiresAt).toBeGreaterThan(
      before + 23 * 60 * 60 * 1000,
    );
  });

  it("passes a refusal on and reports no order", async () => {
    const refusal = new Error("refused");
    const { channel, onOrder } = await open(refusal);
    expect(channel).toBe(refusal);
    expect(onOrder).not.toHaveBeenCalled();
  });
});

describe("a resumed headless order", () => {
  const CARD: HeadlessOrder = { fundingRequestId: "funding-1", surface: "card", checkout: {} };
  const DETAILS = { iban: "DE00", reference: "REF-1" };

  async function resume(status: MeldStatusResult) {
    const requests: HeadlessOrderRequest[] = [];
    const order = await resumeHeadlessOrder(
      {
        getStatus: async () => status,
        placeOrder: async (request) => {
          requests.push(request);
          return CARD;
        },
      },
      { fundingRequestId: "funding-1", option: OPTION, walletAddress: BURNER },
    );
    return { order, requests };
  }

  it.each<[string, MeldStatusResult]>([
    ["a card order", { status: "session_opened", surface: "card" }],
    ["an order with no known outcome", { status: "created", surface: "bank" }],
  ])("repeats the order call of %s with the burner's key", async (_, status) => {
    const { order, requests } = await resume(status);
    expect(order).toBe(CARD);
    expect(requests).toEqual([
      { ...OPTION, walletAddress: BURNER, idempotencyKey: `getcash-order-${BURNER}` },
    ]);
  });

  it("reads a bank order's details from the status and sends no order call", async () => {
    const { order, requests } = await resume({
      status: "session_opened",
      surface: "bank",
      paymentInstructions: DETAILS,
      expiresAt: 1_800_000_000_000,
    });
    expect(order).toEqual({
      fundingRequestId: "funding-1",
      surface: "bank",
      instructions: DETAILS,
      expiresAt: 1_800_000_000_000,
    });
    expect(requests).toEqual([]);
  });

  it.each<[string, MeldStatusResult]>([
    ["a bank order past its time", { status: "session_opened", surface: "bank" }],
    ["a card order with a transaction", { status: "transaction_seen", surface: "card" }],
    ["an ended order", { status: "expired", surface: "bank" }],
  ])("gives no order for %s", async (_, status) => {
    expect(await resume(status)).toEqual({ order: null, requests: [] });
  });

  it("keeps the option and a bank transfer's reference for the record", () => {
    const bank: HeadlessOrder = { fundingRequestId: "f", surface: "bank", instructions: DETAILS };
    expect(orderRecordOf(bank, OPTION)).toEqual({ option: OPTION, reference: "REF-1" });
    expect(orderRecordOf(CARD, OPTION)).toEqual({ option: OPTION });
  });
});
