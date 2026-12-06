import { describe, expect, it } from "vitest";
import { documentLabel, identityFields, readProfile } from "./forms";

const NOW = new Date("2026-06-15T12:00:00Z");

describe("the identity form", () => {
  it("always asks for the email, in a fixed order", () => {
    expect(identityFields([])).toEqual(["email"]);
    expect(identityFields(["dateOfBirth", "firstName"])).toEqual([
      "firstName",
      "dateOfBirth",
      "email",
    ]);
  });

  it("sends trimmed values of the asked fields only", () => {
    const values = { firstName: " Ada ", lastName: "Byron", email: "ada@example.test " };
    expect(readProfile(["firstName", "email"], values, NOW)).toEqual({
      profile: { firstName: "Ada", email: "ada@example.test" },
    });
  });

  it.each([
    ["an empty name", { firstName: "  " }, "firstName"],
    ["a name of more than 100 characters", { lastName: "a".repeat(101) }, "lastName"],
    ["a day that does not exist", { dateOfBirth: "1990-02-30" }, "dateOfBirth"],
    ["a day that is not in the past", { dateOfBirth: "2026-06-15" }, "dateOfBirth"],
    ["a date in another format", { dateOfBirth: "15/01/1990" }, "dateOfBirth"],
    ["an email with no domain", { email: "ada@example" }, "email"],
    ["an email with a space", { email: "ada byron@example.test" }, "email"],
    ["a field with no value", {}, "email"],
  ] as const)("refuses %s", (_case, values, field) => {
    expect(readProfile([field], values, NOW)).toEqual({ invalid: [field] });
  });

  it("accepts the day before today", () => {
    expect(readProfile(["dateOfBirth"], { dateOfBirth: "2026-06-14" }, NOW)).toEqual({
      profile: { dateOfBirth: "2026-06-14" },
    });
  });
});

it.each([
  ["TERMS_OF_SERVICE", "Terms of service"],
  ["privacy-policy", "Privacy policy"],
  ["___", "___"],
])("names the document %s as %s", (code, label) => {
  expect(documentLabel(code)).toBe(label);
});
