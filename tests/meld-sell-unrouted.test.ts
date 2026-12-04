// A region whose payout only a lane this build does not sell routes: greyed in the picker, and the
// quote says the payout isn't available there, never a passing failure worth retrying. A region the
// catalog routes is priced on the catalog's own method, and one it cannot be read for is not priced.

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SupportedCorridor } from "../lib/supported";

const corridors = new Map<string, SupportedCorridor>();
const getSellQuote = vi.fn();
const reported = vi.hoisted(() => [] as string[]);
const locale = vi.hoisted(() => ({ country: "DE" }));

vi.mock("~~/lib/telemetry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/telemetry")>()),
  reportFailure: (kind: string, details: { reason: string }) => {
    if (kind === "quote-failed") reported.push(details.reason);
  },
}));

vi.mock("../app/utils/locale", () => ({ localeCountry: () => locale.country }));
vi.mock("../app/withdraw/meld-client", async () => {
  const { TEST_MELD_ASSETS } = await import("./setup-meld-assets");
  return { meldSellClient: () => ({ getSellQuote, getAssets: async () => TEST_MELD_ASSETS }) };
});
vi.mock("../lib/withdraw-live", () => ({
  chooseWithdrawRoute: async () => ({ tier: "psm" }),
  sizeMeldCommitment: async () => ({ planck: 10_000_000n, backCash: 0n }),
}));
vi.mock("../lib/supported", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/supported")>()),
  fetchOfframpCorridors: async () => corridors,
  fetchOfframpCorridor: async (cc: string) => corridors.get(cc) ?? null,
}));

const card = (code: string, chain: string): SupportedCorridor["methods"][number] => ({
  paymentMethodType: "PAYOUT_TO_CARD",
  category: "card",
  min: "10",
  max: "5000",
  currency: "EUR",
  providers: [],
  lanes: [{ code, chain }],
});

async function quoteFor(lanes: string, method: "card" | "bank" = "card") {
  vi.stubEnv("VITE_OFFRAMP_LANES", lanes);
  vi.resetModules();
  const { useMeldSellQuote } = await import("../app/composables/useMeldSellQuote");
  const sale = useMeldSellQuote(method, 1_000_000n, 0n);
  await sale.loadCatalog();
  await sale.refresh();
  return sale;
}

beforeEach(() => {
  vi.unstubAllEnvs();
  corridors.clear();
  getSellQuote.mockReset();
  reported.length = 0;
  locale.country = "DE";
});

describe("a region only a swap routes", () => {
  beforeEach(() => {
    corridors.set("DE", {
      country: "DE",
      fiat: "EUR",
      methods: [card("USDC_ARBITRUM", "arbitrum")],
    });
    corridors.set("FR", {
      country: "FR",
      fiat: "EUR",
      methods: [card("DOT", "assethub")],
    });
  });

  it.each([
    ["names no swap", "usdt@assethub,dot@assethub"],
    ["names the swap lane", "dot@assethub,usdc@arbitrum"],
  ])("reads as not available there when the build %s", async (_what, lanes) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const sale = await quoteFor(lanes);
    warn.mockRestore();
    expect(sale.errorKind.value).toBe("unrouted");
    expect(sale.error.value).toBe("Card payout isn't available in this region");
    expect(sale.corridors.value?.get("DE")?.methods).toEqual([]);
    expect(sale.corridors.value?.get("FR")?.methods).toHaveLength(1);
    expect(getSellQuote).not.toHaveBeenCalled();
    // the region's own situation: reported, and read as expected (catalogue.ts)
    expect(reported).toEqual(["sale-card:unrouted"]);
  });

  it("reads as not available there when the payout's providers are down, without asking Meld", async () => {
    corridors.set("DE", {
      country: "DE",
      fiat: "EUR",
      methods: [{ ...card("DOT", "assethub"), temporarilyUnavailable: true }],
    });
    const sale = await quoteFor("usdt@assethub,dot@assethub");
    expect(sale.errorKind.value).toBe("unrouted");
    expect(getSellQuote).not.toHaveBeenCalled();
  });
});

describe("a sale and the catalog", () => {
  it("is priced on the method and currency the catalog names for the region", async () => {
    locale.country = "US";
    corridors.set("US", {
      country: "US",
      fiat: "USD",
      methods: [
        {
          ...card("USDT_DOT", "assethub"),
          paymentMethodType: "ACH",
          category: "bank",
          currency: "USD",
        },
      ],
    });
    const line = { serviceProvider: "ONRAMPMONEY", sourceAmount: "10", destinationAmount: "9.5" };
    getSellQuote.mockResolvedValue({ quotes: [line] });
    const sale = await quoteFor("usdt@assethub,dot@assethub", "bank");
    expect(getSellQuote).toHaveBeenCalledWith(
      expect.objectContaining({
        country: "US",
        destinationCurrencyCode: "USD",
        paymentMethodType: "ACH",
      }),
    );
    expect(sale.quote.value).toMatchObject({ fiat: "USD", paymentMethodType: "ACH", line });
  });

  it("is not priced when the region cannot be read", async () => {
    const sale = await quoteFor("usdt@assethub,dot@assethub", "bank");
    expect(sale.errorKind.value).toBe("rate");
    expect(sale.error.value).toBe("Bank payouts are not available right now.");
    expect(getSellQuote).not.toHaveBeenCalled();
    expect(reported).toEqual(["sale-bank:catalog-unread"]);
  });
});
