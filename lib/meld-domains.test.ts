import { expect, it } from "vitest";
import { domainsOf, extraDomainsOf, screenDomains } from "./meld-domains";

it("takes the exact domain of each https origin or URL, once", () => {
  expect(
    domainsOf([
      "https://sdk.primer.io",
      "https://sandbox-widget.mrcr.io/embed.2.1.js",
      "https://sdk.primer.io/v2",
      "https://in.sumsub.com/websdk/p/abc?token=secret",
    ]),
  ).toEqual(["in.sumsub.com", "sandbox-widget.mrcr.io", "sdk.primer.io"]);
});

it.each(["https://*.stripe.com", "*", "http://plain.example.com", "https://localhost", "'self'"])(
  "asks for nothing from %s",
  (source) => expect(domainsOf([source])).toEqual([]),
);

it("reads the build's extra domains and refuses a wildcard", () => {
  expect(extraDomainsOf(undefined)).toEqual([]);
  expect(extraDomainsOf(" CDN.jsdelivr.net, api.primer.io ,")).toEqual([
    "cdn.jsdelivr.net",
    "api.primer.io",
  ]);
  expect(() => extraDomainsOf("*.primer.io")).toThrow("VITE_MELD_HEADLESS_DOMAINS");
  expect(() => extraDomainsOf("https://api.primer.io")).toThrow("VITE_MELD_HEADLESS_DOMAINS");
});

it("adds the extra domains to the ones a screen names", () => {
  expect(screenDomains(["https://sdk.primer.io"], ["api.primer.io", "sdk.primer.io"])).toEqual([
    "api.primer.io",
    "sdk.primer.io",
  ]);
});
