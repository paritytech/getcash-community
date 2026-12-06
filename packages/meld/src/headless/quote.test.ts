import { describe, expect, it } from "vitest";
import { TOKENS } from "@getsome/core";
import { createMeldClient, type MeldClientLike, type MeldQuoteEntry } from "../client";
import {
  computeMeldQuote,
  MeldProvidersRefusedError,
  rankQuotes,
  type MeldQuoteContext,
  type MeldQuoteRaw,
} from "../quote";

const REQUEST = {
  country: "DE",
  sourceCurrencyCode: "EUR",
  destinationCurrencyCode: "DOT",
  sourceAmount: "50.00",
  paymentMethodType: "CREDIT_DEBIT_CARD",
};

/** A headless line as the adapter forwards it from Meld-Version 2026-11-01. */
const HEADLESS_LINE = {
  serviceProvider: "BANXA",
  sourceAmount: "50.00",
  sourceTotalAmount: "50.00",
  destinationAmount: "53.08",
  fees: {
    items: [
      { type: "PROVIDER", amount: "0.98", settlement: "DEDUCTED" },
      { type: "NETWORK", amount: "0.00", settlement: "DEDUCTED" },
    ],
    totalDeducted: "0.98",
    totalInvoiced: "0.00",
  },
  integrationMode: "HEADLESS",
};

function quoting(integration?: "headless") {
  const bodies: Record<string, unknown>[] = [];
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ quotes: [HEADLESS_LINE] }), { status: 200 });
  }) as typeof fetch;
  const client = createMeldClient({
    baseUrl: "https://adapter.test",
    fetchImpl,
    ...(integration === undefined ? {} : { integration }),
  });
  return { client, bodies };
}

describe("a headless quote", () => {
  it("is asked for by name, and read with its fees", async () => {
    const { client, bodies } = quoting("headless");

    expect((await client.getQuote(REQUEST)).quotes).toEqual([
      {
        serviceProvider: "BANXA",
        sourceAmount: "50.00",
        sourceTotalAmount: "50.00",
        destinationAmount: "53.08",
        totalFee: "0.98",
        transactionFee: "0.98",
        networkFee: "0.00",
      },
    ]);
    expect(bodies[0]).toMatchObject({ integration: "headless", fiat: "EUR" });
  });

  it("is not asked for by a client that names no integration", async () => {
    const { client, bodies } = quoting();
    await client.getQuote(REQUEST);
    expect(bodies[0]).not.toHaveProperty("integration");
  });
});

describe("the next option", () => {
  const line = (serviceProvider: string, destinationAmount: string, customerScore?: number) => ({
    serviceProvider,
    sourceAmount: "50.00",
    destinationAmount,
    ...(customerScore === undefined ? {} : { customerScore }),
  });
  const LINES: MeldQuoteEntry[] = [
    line("SLOW", "10.0"),
    line("BEST", "10.4"),
    line("TIE_LOW", "10.2", 1),
    line("TIE_HIGH", "10.2", 9),
  ];
  const ORDER = ["BEST", "TIE_HIGH", "TIE_LOW", "SLOW"];
  const CTX: MeldQuoteContext = { country: "DE", fiat: "EUR", token: TOKENS.PAS, method: "SEPA" };
  const client = { getQuote: async () => ({ quotes: LINES }) } as unknown as MeldClientLike;
  const chosen = async (excludedProviders: readonly string[]) => {
    const quote = await computeMeldQuote(
      client,
      { ...CTX, excludedProviders },
      { sourceId: "meld-bank", target: { amount: 100_000_000_000n, decimals: 10 } },
    );
    return (quote.raw as MeldQuoteRaw).provider.serviceProvider;
  };

  it("ranks by crypto delivered, then by score", () => {
    expect(rankQuotes(LINES).map((q) => q.serviceProvider)).toEqual(ORDER);
  });

  it("is the best line among the providers that did not refuse", async () => {
    const refused: string[] = [];
    for (const next of ORDER) {
      expect(await chosen(refused)).toBe(next);
      refused.push(next);
    }
    await expect(chosen(refused)).rejects.toBeInstanceOf(MeldProvidersRefusedError);
  });
});
