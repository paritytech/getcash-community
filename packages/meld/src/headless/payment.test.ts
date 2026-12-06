import { describe, expect, it } from "vitest";
import { bankLines, chargeOf } from "./payment";

describe("chargeOf", () => {
  it.each([
    ["no total", { sourceAmount: "50" }, "50"],
    ["a total equal to the amount", { sourceAmount: "50", sourceTotalAmount: "50.00" }, "50"],
    ["fees on top", { sourceAmount: "50", sourceTotalAmount: "51.25" }, "51.25"],
    ["a total below the amount", { sourceAmount: "50", sourceTotalAmount: "49.99" }, "50"],
    [
      "a difference past 15 digits",
      { sourceAmount: "9007199254740992.01", sourceTotalAmount: "9007199254740992.02" },
      "9007199254740992.02",
    ],
    ["a total that is not a number", { sourceAmount: "50", sourceTotalAmount: "n/a" }, "50"],
  ])("with %s", (_case, line, charge) => {
    expect(chargeOf(line)).toBe(charge);
  });
});

describe("bankLines", () => {
  it("puts known lines in transfer sequence and keeps every other line", () => {
    const lines = bankLines({
      sortCode: "04-13-07",
      reference: "90071992547409931",
      bankName: "Clear Bank",
      iban: "GB22CLJU04130729901797",
      accountHolderName: "Banxa",
    });
    expect(lines.map((line) => [line.label, line.value])).toEqual([
      ["Account holder", "Banxa"],
      ["IBAN", "GB22CLJU04130729901797"],
      ["Reference", "90071992547409931"],
      ["Bank", "Clear Bank"],
      ["Sort code", "04-13-07"],
    ]);
  });
});
