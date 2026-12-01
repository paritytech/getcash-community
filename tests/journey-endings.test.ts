// The ending rules the journey reads: whether a top-up expired, and the amount its header shows.

import { describe, expect, it } from "vitest";
import { claimRevision, headerAmount, isExpiredEnding } from "../app/funding/journey-endings";
import { DEPOSIT_EXPIRED_REASON } from "../app/funding/requests/model";

describe("journey endings", () => {
  it("names an expired top-up from its own failure", () => {
    expect(isExpiredEnding("expired", null)).toBe(true);
    expect(isExpiredEnding("stale", null)).toBe(true);
    expect(isExpiredEnding(undefined, DEPOSIT_EXPIRED_REASON)).toBe(true);
    // A named ending is not an expiry: it keeps its quote rows, which an expiry drops.
    expect(isExpiredEnding("deposit-rejected", "Top-up didn't go through.")).toBe(false);
    expect(isExpiredEnding(undefined, null)).toBe(false);
  });
});

describe("journey header amount", () => {
  it("shows the asked amount until the end, then what the Host credited", () => {
    const amounts = { asked: "50", credited: "50.12" };
    const cases: [string, Parameters<typeof headerAmount>, ReturnType<typeof headerAmount>][] = [
      ["before the end", [null, amounts], { sign: "", amount: "50" }],
      [
        "bank claim off the quote",
        [null, { ...amounts, revised: "48.2" }],
        { sign: "", amount: "48.2" },
      ],
      ["success", ["success", amounts], { sign: "+", amount: "50.12" }],
      ["success with no claim", ["success", { asked: "50" }], { sign: "+", amount: "50" }],
      [
        "bank success",
        ["success", { asked: "50", revised: "48.2", credited: "48.2" }],
        { sign: "+", amount: "48.2" },
      ],
      ["partial claim", ["failure", { asked: "50", credited: "30" }], { sign: "", amount: "30" }],
      ["failure with no credit", ["failure", { asked: "50" }], { sign: "", amount: "50" }],
    ];
    for (const [name, args, shown] of cases) expect(headerAmount(...args), name).toEqual(shown);
  });
});

describe("journey claim revision", () => {
  it("revises a bank claim off the ask, and a crypto claim above it", () => {
    const cases: [string, Parameters<typeof claimRevision>, ReturnType<typeof claimRevision>][] = [
      [
        "bank moved up",
        ["bank", "50", 51_300_000n],
        {
          amount: "51.3",
          notice:
            "Rates changed while your money was on its way. You'll get $51.3 CASH instead of $50 CASH",
        },
      ],
      [
        "bank moved down",
        ["bank", "50", 48_200_000n],
        {
          amount: "48.2",
          notice:
            "Rates changed while your money was on its way. You'll get $48.2 CASH instead of $50 CASH",
        },
      ],
      [
        "crypto above",
        ["crypto", "25", 25_300_000n],
        { amount: "25.30", notice: "Better price than quoted. You'll get $25.30 CASH." },
      ],
      ["crypto equal", ["crypto", "25", 25_000_000n], null],
      ["crypto below", ["crypto", "25", 24_990_000n], null],
      ["card above", ["card", "25", 25_260_000n], null],
      ["nothing claimed yet", ["bank", "50", null], null],
    ];
    for (const [name, args, revision] of cases) {
      expect(claimRevision(...args), name).toEqual(revision);
    }
  });
});
