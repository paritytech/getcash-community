import { vi } from "vitest";
import * as supported from "../../lib/supported";

/** Every country routes card, in USD: the catalog for a test that names no adapter to read one
 *  from. Undone by `vi.restoreAllMocks()`. */
export function routeCardEverywhere(): void {
  vi.spyOn(supported, "fetchCorridor").mockImplementation(async (_destination, country) => ({
    country,
    fiat: "USD",
    methods: [
      {
        paymentMethodType: "CREDIT_DEBIT_CARD",
        category: "card",
        min: "",
        max: "",
        currency: "USD",
        providers: [],
      },
    ],
  }));
}
