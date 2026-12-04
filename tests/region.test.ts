import { describe, expect, it } from "vitest";
import { countryFiat } from "../lib/region";

describe("countryFiat", () => {
  it("names a known country's fiat, and none for one it does not know", () => {
    expect(countryFiat("GB")).toBe("GBP");
    expect(countryFiat("ZZ")).toBeNull();
  });
});
