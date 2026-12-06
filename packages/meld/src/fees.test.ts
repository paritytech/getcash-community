import { describe, expect, it } from "vitest";
import { feesOf } from "./fees";

const item = (type: string, amount: string, settlement = "DEDUCTED") => ({
  type,
  amount,
  settlement,
});

describe("feesOf", () => {
  it("reads the flat fields, and leaves out the ones Meld did not send", () => {
    expect(
      feesOf({ totalFee: "1.50", transactionFee: "1.00", partnerFee: "0.50", networkFee: null }),
    ).toEqual({
      totalFee: "1.50",
      transactionFee: "1.00",
      partnerFee: "0.50",
    });
    expect(feesOf({})).toEqual({});
  });

  it("reads the fees object by item type", () => {
    const fees = {
      items: [item("PROVIDER", "0.98"), item("NETWORK", "0.00"), item("PARTNER", "0.5")],
      totalDeducted: "1.48",
      totalInvoiced: "0.00",
    };
    expect(feesOf({ fees, totalFee: "9" })).toEqual({
      totalFee: "1.48",
      transactionFee: "0.98",
      networkFee: "0.00",
      partnerFee: "0.5",
    });
  });

  it.each([
    [
      "adds items of one type exactly",
      [item("PROVIDER", "0.1"), item("PROVIDER", "0.25")],
      { transactionFee: "0.35" },
    ],
    [
      "carries into the whole part",
      [item("NETWORK", "0.95"), item("NETWORK", "1.05")],
      { networkFee: "2.00" },
    ],
    ["adds whole amounts", [item("PARTNER", "2"), item("PARTNER", "3")], { partnerFee: "5" }],
    ["leaves out a fee the provider adds on top", [item("PROVIDER", "1.00", "INVOICED")], {}],
    ["leaves out a type it does not know", [item("TAX", "1.00")], {}],
    ["leaves out an amount that is not a decimal", [item("PROVIDER", "-1")], {}],
  ])("%s", (_case, items, expected) => {
    expect(feesOf({ fees: { items } })).toEqual(expected);
  });
});
