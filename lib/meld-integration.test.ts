import { expect, it } from "vitest";
import { environmentOf, integrationOf } from "./meld-integration";

it("takes the widget unless the build asks for headless", () => {
  expect(integrationOf(undefined)).toBe("widget");
  expect(integrationOf("")).toBe("widget");
  expect(integrationOf("headless")).toBe("headless");
  expect(() => integrationOf("Headless")).toThrow("VITE_MELD_INTEGRATION");
});

it("has no default environment", () => {
  expect(environmentOf("production")).toBe("production");
  expect(() => environmentOf(undefined)).toThrow("VITE_MELD_ENVIRONMENT");
  expect(() => environmentOf("qa")).toThrow("VITE_MELD_ENVIRONMENT");
});
