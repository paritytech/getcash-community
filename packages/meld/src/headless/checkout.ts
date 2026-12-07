// The headless checkout as a state machine: which screen shows, and what each event does to it.
// Pure: it makes no call and keeps no payment data. The caller holds the card checkout and the
// bank details.
//
// The line: before the card form is ready or the bank details show, a failure costs nothing and
// another option can be offered. After it, nothing is repeated: the request is only tracked.

import { isAdapterOutage, refusalOf } from "../http";
import { sameReadiness, screenOf, type ReadinessScreen } from "./readiness";
import type { Readiness } from "./types";

/** `resumed`: the screen is for a request the buyer could already pay. */
export type CheckoutScreen =
  /** Reading the checklist. */
  | { readonly name: "checking" }
  | ReadinessScreen
  /** The price moved since the quote. The buyer confirms the new amount or stops. */
  | { readonly name: "confirm" }
  /** The order call is in progress, or its outcome is not known yet. */
  | { readonly name: "ordering"; readonly resumed?: true }
  | { readonly name: "card"; readonly ready: boolean; readonly resumed?: true }
  | { readonly name: "bank" }
  /** A payment can be on its way. Only the funding request's status moves this. */
  | { readonly name: "tracking" }
  /** The buyer left an open request. It can be resumed. */
  | { readonly name: "paused" }
  /** The buyer stopped before an order. */
  | { readonly name: "stopped" }
  | { readonly name: "closed"; readonly outcome: "unpaid" | "failed" | "unknown" };

export interface Checkout {
  readonly screen: CheckoutScreen;
  /** A readiness read that asks for another screen, until an equal read confirms it. */
  readonly unconfirmed?: Readiness;
}

/** How an order call failed. */
export type OrderFailure =
  /** Free. Another option can be offered. */
  | "refused"
  /** A checklist step is open again. */
  | "not-ready"
  /** No answer, or one that says nothing. The same key is sent again, never a new one. */
  | "unknown"
  /** A request exists under the key and cannot be opened here again. It is tracked. */
  | "exists";

export type CheckoutEvent =
  | { readonly type: "readiness"; readonly read: Readiness }
  /** The buyer sent details, accepted the terms, or finished the identity check page. */
  | { readonly type: "submitted" }
  | { readonly type: "price"; readonly moved: boolean }
  | { readonly type: "confirmed" }
  | { readonly type: "stopped" }
  | { readonly type: "ordered"; readonly surface: "card" | "bank" }
  | { readonly type: "order-failed"; readonly failure: OrderFailure }
  | { readonly type: "card-ready" }
  | { readonly type: "card-error" }
  | { readonly type: "card-submitted" }
  | { readonly type: "bank-paid" }
  | { readonly type: "left" }
  | { readonly type: "resumed" }
  /** The funding request's status, as `GET /funding/:id` gives it. */
  | { readonly type: "funding"; readonly status: string };

export const startCheckout = (): Checkout => ({ screen: { name: "checking" } });

const READS = new Set(["checking", "identity", "terms", "kyc", "waiting"]);
/** Screens with content: a read for the screen that shows can ask for other content. */
const WITH_CONTENT = new Set(["identity", "terms", "kyc"]);
const BEFORE_ORDER = new Set([...READS, "blocked", "unusable", "price", "confirm"]);
const OPEN_REQUEST = new Set(["card", "bank", "tracking", "paused"]);

/** A step has its own call. The identity page is one step for each purpose. */
export const stepOf = (screen: CheckoutScreen): string =>
  screen.name === "kyc" ? `kyc:${screen.purpose}` : screen.name;

/** True while a readiness read can change the screen. */
export const takesReadiness = (checkout: Checkout): boolean => READS.has(checkout.screen.name);

/** True once the buyer could pay: nothing is repeated or offered again from here. */
export function isBelowLine({ screen }: Checkout): boolean {
  if (screen.name === "card") return screen.ready || screen.resumed === true;
  if (screen.name === "ordering") return screen.resumed === true;
  return ["bank", "tracking", "paused", "closed"].includes(screen.name);
}

const EXISTS = new Set([
  "IDEMPOTENCY_KEY_REUSED",
  "REQUEST_SURFACE_EXPIRED",
  "REQUEST_OUTCOME_UNKNOWN",
  "REQUEST_ALREADY_SETTLED",
  "REQUEST_CONCLUDED",
  "REQUEST_CANCELLED",
]);

/** An error that is not an adapter refusal says nothing about the order, so it is `unknown`. */
export function orderFailureOf(error: unknown): OrderFailure {
  const refusal = refusalOf(error);
  if (refusal === undefined || isAdapterOutage(error)) return "unknown";
  if (refusal.code === "REQUEST_IN_FLIGHT") return "unknown";
  if (refusal.code === "CUSTOMER_NOT_READY") return "not-ready";
  return refusal.code !== undefined && EXISTS.has(refusal.code) ? "exists" : "refused";
}

const to = (screen: CheckoutScreen): Checkout => ({ screen });

function onReadiness(checkout: Checkout, read: Readiness): Checkout {
  if (!takesReadiness(checkout)) return checkout;
  const asked = screenOf(read);
  if (asked.name === checkout.screen.name && !WITH_CONTENT.has(asked.name)) {
    return to(checkout.screen);
  }
  const confirmed = checkout.unconfirmed !== undefined && sameReadiness(checkout.unconfirmed, read);
  return confirmed ? to(asked) : { screen: checkout.screen, unconfirmed: read };
}

function onFunding(checkout: Checkout, status: string): Checkout {
  if (!OPEN_REQUEST.has(checkout.screen.name) || !isBelowLine(checkout)) return checkout;
  switch (status) {
    case "transaction_seen":
    case "settled":
      return to({ name: "tracking" });
    case "expired":
      return to({ name: "closed", outcome: "unpaid" });
    case "failed":
    case "refused":
      return to({ name: "closed", outcome: "failed" });
    case "unobserved":
      return to({ name: "closed", outcome: "unknown" });
    default:
      return checkout;
  }
}

const ORDER_FAILURE: Readonly<Record<Exclude<OrderFailure, "unknown">, CheckoutScreen>> = {
  refused: { name: "unusable" },
  "not-ready": { name: "checking" },
  exists: { name: "tracking" },
};

function onOrderFailed(checkout: Checkout, failure: OrderFailure): Checkout {
  const { screen } = checkout;
  if (screen.name !== "ordering") return checkout;
  if (failure === "unknown") return checkout;
  // An open request is never answered with another option: the buyer could pay both.
  return to(screen.resumed ? { name: "tracking" } : ORDER_FAILURE[failure]);
}

/** An event that does not fit the screen changes nothing. */
export function checkoutReducer(checkout: Checkout, event: CheckoutEvent): Checkout {
  const { screen } = checkout;
  const on = (...names: CheckoutScreen["name"][]) => names.includes(screen.name);
  switch (event.type) {
    case "readiness":
      return onReadiness(checkout, event.read);
    case "funding":
      return onFunding(checkout, event.status);
    case "submitted":
      return on("identity", "terms", "kyc") ? to({ name: "checking" }) : checkout;
    case "price":
      if (!on("price")) return checkout;
      return to({ name: event.moved ? "confirm" : "ordering" });
    case "confirmed":
      return on("confirm") ? to({ name: "ordering" }) : checkout;
    case "stopped":
      return BEFORE_ORDER.has(screen.name) ? to({ name: "stopped" }) : checkout;
    case "ordered":
      if (screen.name !== "ordering") return checkout;
      if (event.surface === "bank") return to({ name: "bank" });
      return to({ name: "card", ready: false, ...(screen.resumed && { resumed: screen.resumed }) });
    case "order-failed":
      return onOrderFailed(checkout, event.failure);
    case "card-ready":
      return screen.name === "card" ? to({ ...screen, ready: true }) : checkout;
    case "card-error":
      if (screen.name !== "card") return checkout;
      return to(isBelowLine(checkout) ? { name: "tracking" } : { name: "unusable" });
    case "card-submitted":
      return screen.name === "card" && screen.ready ? to({ name: "tracking" }) : checkout;
    case "bank-paid":
      return on("bank") ? to({ name: "tracking" }) : checkout;
    case "left":
      return on("card", "bank") ? to({ name: "paused" }) : checkout;
    case "resumed":
      return on("paused") ? to({ name: "ordering", resumed: true }) : checkout;
  }
}
