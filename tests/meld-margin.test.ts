import { describe, expect, it } from "vitest";
import type { ConversionRoute } from "@getsome/funding";
import { meldSolveMarginPct } from "../app/funding/meld-margin";

describe("meldSolveMarginPct", () => {
  it.each<[string, ConversionRoute, number]>([
    ["the native through the pool", { tier: "pool" }, 0.1],
    ["a stable through the pools", { tier: "pool", external: "USDC" }, 0.1],
    ["a stable through the PSM", { tier: "psm", external: "USDT", feeRate: 0 }, 0.5],
    ["the underlying itself", { tier: "dotusd" }, 0.5],
  ])("searches %s within its own spare", (_name, route, margin) => {
    expect(meldSolveMarginPct(route)).toBe(margin);
  });
});
