// Which rail a direct deposit runs on in the live world: the manual rail for the route's token.
// And the headroom its ask is sized with: the route's own, where a card payment takes the pool
// tier's.

import { afterEach, describe, expect, it, vi } from "vitest";
import type { SourceId } from "@getsome/core";
import type { ConversionRoute } from "@getsome/funding";

const sizing = vi.hoisted(() => ({
  estimateFundingSizing: vi.fn(),
  estimateStableFundingSizing: vi.fn(),
  sizeNativeBudget: vi.fn(),
}));
vi.mock("../lib/funding-fees", () => ({
  estimateFundingSizing: sizing.estimateFundingSizing,
  estimatePsmFundingSizing: vi.fn(),
  estimateStableFundingSizing: sizing.estimateStableFundingSizing,
  estimateDotUsdFundingSizing: vi.fn(),
}));
vi.mock("../lib/host-chain", () => ({
  ASSET_HUB: "asset-hub",
  PEOPLE: "people",
  connectChain: async () => ({}),
  evictChains: () => {},
}));
vi.mock("@getsome/funding", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@getsome/funding")>()),
  sizeNativeBudget: sizing.sizeNativeBudget,
}));

import { createCoinageSession, railFor } from "../lib/coinage";

const POOL: ConversionRoute = { tier: "pool" };
const USDC_POOL: ConversionRoute = { tier: "pool", external: "USDC" };
const PSM: ConversionRoute = { tier: "psm", external: "USDT", feeRate: 0 };

describe("railFor", () => {
  it("runs on the manual rail for the route's token", () => {
    expect(railFor(PSM).sources()[0]?.sourceId).toBe("usdt-assethub");
    expect(railFor(POOL).sources()[0]?.sourceId).toBe("dot-assethub");
  });
});

describe("createCoinageSession", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each<[string, SourceId, ConversionRoute, number]>([
    ["a direct stable through the pools", "usdc-assethub", USDC_POOL, 0.5],
    ["the direct native", "dot-assethub", POOL, 1],
    ["a card's stable through the pools", "meld-card", USDC_POOL, 1],
  ])("sizes %s with its headroom", async (_name, sourceId, route, slippagePct) => {
    // The session is stopped at its sizing: only the headroom it sizes with is read.
    const ask = route === POOL ? sizing.sizeNativeBudget : sizing.estimateStableFundingSizing;
    ask.mockReset().mockRejectedValue(new Error("sized"));
    sizing.estimateFundingSizing.mockResolvedValue(null);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(
      createCoinageSession({
        amount: 10_000_000n,
        sourceId,
        route,
        tradeN: 1,
        hostLocalStorage: {},
        deriveEntropy: async () => ({ ok: true, value: new Uint8Array(32).fill(7) }),
        worker: { isAvailable: () => true, call: async () => ({}) as never },
      }),
    ).rejects.toThrow("sized");
    expect(ask).toHaveBeenCalledWith(expect.objectContaining({ slippagePct }));
  });
});
