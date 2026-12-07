import { describe, expect, it } from "vitest";
import {
  checkoutReducer,
  isBelowLine,
  orderFailureOf,
  startCheckout,
  takesReadiness,
  type CheckoutEvent,
  type CheckoutScreen,
} from "./checkout";
import { createHeadlessClient } from "./client";
import type { Readiness } from "./types";

const TERMS: Readiness = { state: "terms", documents: [{ code: "TOS" }] };
const DETAILS: Readiness = { state: "details", fields: ["email"] };
const KYC: Readiness = { state: "kyc", purpose: "verification" };
const KYC_DATA: Readiness = { state: "kyc", purpose: "provider-data" };

const once = (r: Readiness | "ready" | "waiting" | "unavailable"): CheckoutEvent => ({
  type: "readiness",
  read: typeof r === "string" ? { state: r } : r,
});
/** Two equal reads: the rule for a readiness state to count. */
const read = (r: Parameters<typeof once>[0]): CheckoutEvent[] => [once(r), once(r)];
const e = (
  type: Exclude<
    CheckoutEvent["type"],
    "readiness" | "price" | "ordered" | "order-failed" | "funding"
  >,
) => ({ type }) as CheckoutEvent;
const priced: CheckoutEvent = { type: "price", moved: false };
const ordered = (surface: "card" | "bank"): CheckoutEvent => ({ type: "ordered", surface });
const failed = (failure: "refused" | "not-ready" | "unknown" | "exists"): CheckoutEvent => ({
  type: "order-failed",
  failure,
});
const funding = (status: string): CheckoutEvent => ({ type: "funding", status });

const run = (events: readonly CheckoutEvent[]) => events.reduce(checkoutReducer, startCheckout());
const toCard = [...read("ready"), priced, ordered("card")];
const toBank = [...read("ready"), priced, ordered("bank")];

type Line = "above" | "below";
const ROUTES: [string, CheckoutEvent[], CheckoutScreen, Line][] = [
  [
    "known customer, card: form ready",
    [...toCard, e("card-ready")],
    { name: "card", ready: true },
    "below",
  ],
  ["known customer, bank: details shown", toBank, { name: "bank" }, "below"],
  [
    "new customer: identity, terms, identity check, then the price check",
    [
      ...read(DETAILS),
      e("submitted"),
      ...read(TERMS),
      e("submitted"),
      ...read(KYC),
      e("submitted"),
      ...read("waiting"),
      ...read("ready"),
    ],
    { name: "price" },
    "above",
  ],
  ["identity check in review: wait", read("waiting"), { name: "waiting" }, "above"],
  [
    "identity check asked again",
    [...read("waiting"), ...read(KYC)],
    { name: "kyc", purpose: "verification" },
    "above",
  ],
  [
    "identity check done with no review seen: the page for the provider's data",
    [...read(KYC), once(KYC_DATA), once(KYC), ...read(KYC_DATA)],
    { name: "kyc", purpose: "provider-data" },
    "above",
  ],
  [
    "identity check rejected for good",
    read({ state: "rejected", reason: "Expired" }),
    { name: "blocked", reason: "Expired" },
    "above",
  ],
  [
    "a blocked customer stays blocked",
    [...read({ state: "rejected" }), ...read("ready")],
    { name: "blocked" },
    "above",
  ],
  [
    "a step the app cannot serve: another option",
    read("unavailable"),
    { name: "unusable" },
    "above",
  ],
  [
    "a step that shows for one read only",
    [...read("waiting"), once(KYC), once("waiting"), once(KYC)],
    { name: "waiting" },
    "above",
  ],
  [
    "price moved: the buyer confirms",
    [...read("ready"), { type: "price", moved: true }, e("confirmed")],
    { name: "ordering" },
    "above",
  ],
  [
    "price moved: the buyer stops",
    [...read("ready"), { type: "price", moved: true }, e("stopped")],
    { name: "stopped" },
    "above",
  ],
  [
    "order refused: another option",
    [...read("ready"), priced, failed("refused")],
    { name: "unusable" },
    "above",
  ],
  [
    "order refused for an open step: the checklist again",
    [...read("ready"), priced, failed("not-ready")],
    { name: "checking" },
    "above",
  ],
  [
    "order outcome unknown: the same call again",
    [...read("ready"), priced, failed("unknown"), e("stopped")],
    { name: "ordering" },
    "above",
  ],
  [
    "order key has a request: tracking",
    [...read("ready"), priced, failed("exists")],
    { name: "tracking" },
    "below",
  ],
  [
    "card form fails before it is ready: another option",
    [...toCard, e("card-error")],
    { name: "unusable" },
    "above",
  ],
  [
    "card form fails after it is ready: tracking only",
    [...toCard, e("card-ready"), e("card-error")],
    { name: "tracking" },
    "below",
  ],
  ["card paid", [...toCard, e("card-ready"), e("card-submitted")], { name: "tracking" }, "below"],
  [
    "the buyer leaves the card form: the request stays",
    [...toCard, e("card-ready"), e("left")],
    { name: "paused" },
    "below",
  ],
  [
    "a resumed card form that fails is tracked, not replaced",
    [...toCard, e("card-ready"), e("left"), e("resumed"), ordered("card"), e("card-error")],
    { name: "tracking" },
    "below",
  ],
  [
    "a resumed order that is refused is tracked, not replaced",
    [...toBank, e("left"), e("resumed"), failed("refused")],
    { name: "tracking" },
    "below",
  ],
  [
    "bank order ends unpaid",
    [...toBank, funding("session_opened"), funding("expired")],
    { name: "closed", outcome: "unpaid" },
    "below",
  ],
  [
    "the buyer says the transfer is sent",
    [...toBank, e("bank-paid"), e("stopped")],
    { name: "tracking" },
    "below",
  ],
  [
    "a payment is seen while the buyer is away",
    [...toBank, e("left"), funding("transaction_seen")],
    { name: "tracking" },
    "below",
  ],
  [
    "the provider fails or refunds after payment",
    [...toCard, e("card-ready"), e("card-submitted"), funding("failed")],
    { name: "closed", outcome: "failed" },
    "below",
  ],
  [
    "the request ends with no answer about payment",
    [...toBank, funding("unobserved")],
    { name: "closed", outcome: "unknown" },
    "below",
  ],
];

describe("the headless checkout", () => {
  it.each(ROUTES)("%s", (_route, events, screen, line) => {
    const checkout = run(events);
    expect(checkout.screen).toEqual(screen);
    expect(isBelowLine(checkout)).toBe(line === "below");
  });

  it("changes the terms shown only after two equal reads", () => {
    const more: Readiness = { state: "terms", documents: [{ code: "TOS" }, { code: "PRIVACY" }] };
    const shown = run(read(TERMS));
    const flicker = checkoutReducer(shown, { type: "readiness", read: more });
    expect(flicker.screen).toEqual(shown.screen);
    expect(checkoutReducer(flicker, { type: "readiness", read: more }).screen).toEqual({
      name: "terms",
      documents: more.documents,
      fields: [],
    });
  });

  it.each([
    ["an event for another screen", toBank, e("card-ready")],
    ["a readiness read after the order", toBank, once(KYC)],
    ["a funding status before the form is ready", toCard, funding("expired")],
    ["a second order answer", toBank, ordered("card")],
  ])("ignores %s", (_case, events, event) => {
    const before = run(events);
    expect(checkoutReducer(checkoutReducer(before, event), event)).toEqual(before);
  });

  it("takes readiness reads only before the order", () => {
    expect(takesReadiness(startCheckout())).toBe(true);
    expect(takesReadiness(run(toBank))).toBe(false);
  });
});

describe("orderFailureOf", () => {
  /** The error the client throws for one adapter answer. */
  const thrown = async (status: number, code?: string) => {
    const fetchImpl = (async () =>
      new Response(
        JSON.stringify(code === undefined ? {} : { error: { tag: "Other", value: { code } } }),
        { status },
      )) as typeof fetch;
    const api = createHeadlessClient({ baseUrl: "https://adapter.test", fetchImpl });
    return api
      .placeOrder({
        provider: "BANXA",
        country: "DE",
        fiat: "EUR",
        sourceAmount: "50",
        destinationCurrencyCode: "DOT",
        paymentMethodType: "SEPA",
        idempotencyKey: "key-0001",
        walletAddress: "15oF",
      })
      .catch((error: unknown) => error);
  };

  it.each([
    [400, "PROVIDER_REJECTED", "refused"],
    [400, "BelowMinimum", "refused"],
    [400, "CUSTOMER_NOT_READY", "not-ready"],
    [409, "REQUEST_IN_FLIGHT", "unknown"],
    [503, undefined, "unknown"],
    [429, undefined, "unknown"],
    [409, "REQUEST_SURFACE_EXPIRED", "exists"],
    [409, "IDEMPOTENCY_KEY_REUSED", "exists"],
    [409, "REQUEST_ALREADY_SETTLED", "exists"],
  ])("reads %i %s as %s", async (status, code, failure) => {
    expect(orderFailureOf(await thrown(status, code))).toBe(failure);
  });

  it("reads an answer that is not an order, or no answer, as unknown", async () => {
    expect(orderFailureOf(await thrown(200))).toBe("unknown");
    expect(orderFailureOf(new TypeError("Failed to fetch"))).toBe("unknown");
  });
});
