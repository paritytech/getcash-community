import { checkoutReducer, startCheckout, type Checkout, type CheckoutEvent } from "@getsome/meld";
import type { MeldEventHandlers } from "@meldcrypto/sdk";
import { describe, expect, it, vi } from "vitest";
import { cardFormOrigins, openCardForm, type CardFormSdk } from "./meld-sdk";

const ORDER = {
  id: "order-1",
  paymentMethodType: "CREDIT_DEBIT_CARD",
  paymentMethodResponseDetails: {},
};
const HOST = {} as Element;
const READY: CheckoutEvent = { type: "readiness", read: { state: "ready" } };
const TO_CARD: CheckoutEvent[] = [
  READY,
  READY,
  { type: "price", moved: false },
  { type: "ordered", surface: "card" },
];
const error = (code: string, recoverable: boolean) => ({
  orderId: ORDER.id,
  code,
  message: "",
  recoverable,
});

/** A card form over a stub SDK, with the checkout its events drive. */
async function open(
  opts: {
    checkout?: Record<string, unknown>;
    embeddable?: boolean;
    load?: () => Promise<CardFormSdk>;
  } = {},
) {
  let checkout: Checkout = TO_CARD.reduce(checkoutReducer, startCheckout());
  let sdkEvents: MeldEventHandlers = {};
  const unmount = vi.fn();
  const sdk = {
    configure: vi.fn(),
    capabilities: () => ({
      embeddable: opts.embeddable ?? true,
      surface: "embedded",
      requiresUserGesture: false,
    }),
    mount: vi.fn((_order, _host, handlers: MeldEventHandlers = {}) => {
      sdkEvents = handlers;
      return { mode: "embedded", unmount };
    }),
  } satisfies CardFormSdk;
  const close = openCardForm({
    checkout: opts.checkout ?? ORDER,
    host: HOST,
    environment: "sandbox",
    emit: (event) => (checkout = checkoutReducer(checkout, event)),
    load: opts.load ?? (async () => sdk),
  });
  await vi.waitFor(() =>
    expect(checkout.screen.name === "unusable" || sdk.mount.mock.calls.length).toBeTruthy(),
  );
  return { sdk, sdkEvents, unmount, close, screen: () => checkout.screen };
}

describe("the card form", () => {
  it("gives the order to the SDK of the configured environment", async () => {
    const { sdk } = await open();
    expect(sdk.configure).toHaveBeenCalledWith({ environment: "sandbox" });
    expect(sdk.mount).toHaveBeenCalledWith(ORDER, HOST, expect.anything());
  });

  it("maps a payment to tracking", async () => {
    const form = await open();
    form.sdkEvents.onReady?.({ orderId: ORDER.id });
    expect(form.screen()).toEqual({ name: "card", ready: true });
    form.sdkEvents.onPaymentSubmitted?.({ orderId: ORDER.id });
    expect(form.screen()).toEqual({ name: "tracking" });
  });

  it("maps a cancel at the provider to a paused request", async () => {
    const form = await open();
    form.sdkEvents.onReady?.({ orderId: ORDER.id });
    form.sdkEvents.onCancel?.({ orderId: ORDER.id });
    expect(form.screen()).toEqual({ name: "paused" });
  });

  it.each([
    ["an SDK that does not load", { load: () => Promise.reject(new Error("blocked")) }],
    ["a checkout that is not an order", { checkout: { id: "order-1" } }],
    ["an order the SDK cannot embed", { embeddable: false }],
  ])("offers another option for %s", async (_case, opts) => {
    const form = await open(opts);
    expect(form.screen()).toEqual({ name: "unusable" });
    expect(form.sdk.mount).not.toHaveBeenCalled();
  });

  it("offers another option for an error before the form is ready", async () => {
    const form = await open();
    form.sdkEvents.onError?.(error("PROVIDER_LOAD_FAILED", true));
    expect(form.screen()).toEqual({ name: "unusable" });
  });

  it("only tracks after an error on a ready form", async () => {
    const form = await open();
    form.sdkEvents.onReady?.({ orderId: ORDER.id });
    form.sdkEvents.onError?.(error("VALIDATION", true));
    expect(form.screen()).toEqual({ name: "card", ready: true });
    form.sdkEvents.onError?.(error("payment_failure", false));
    expect(form.screen()).toEqual({ name: "tracking" });
  });

  it("removes the form and drops its later events when closed", async () => {
    const form = await open();
    form.close();
    form.sdkEvents.onReady?.({ orderId: ORDER.id });
    expect(form.unmount).toHaveBeenCalledOnce();
    expect(form.screen()).toEqual({ name: "card", ready: false });
  });

  it("does not mount a form that is closed while the SDK loads", async () => {
    let loaded: (sdk: CardFormSdk) => void = () => {};
    const mount = vi.fn();
    const close = openCardForm({
      checkout: ORDER,
      host: HOST,
      environment: "sandbox",
      emit: vi.fn(),
      load: () => new Promise((resolve) => (loaded = resolve)),
    });
    close();
    loaded({ configure: vi.fn(), capabilities: vi.fn(), mount });
    await Promise.resolve();
    expect(mount).not.toHaveBeenCalled();
  });
});

it("lists the origins of a provider's card form for the configured environment", async () => {
  const configure = vi.fn();
  const requiredCsp = vi.fn(() => ({
    frameSrc: ["https://sdk.primer.io"],
    scriptSrc: ["https://cdn.jsdelivr.net"],
    connectSrc: ["https://api.meld.io"],
    imgSrc: [],
    iframeAllow: ["camera"],
  }));
  const origins = await cardFormOrigins("BANXA", "production", async () => ({
    configure,
    requiredCsp,
  }));
  expect(configure).toHaveBeenCalledWith({ environment: "production" });
  expect(requiredCsp).toHaveBeenCalledWith(["BANXA"]);
  expect(origins).toEqual([
    "https://sdk.primer.io",
    "https://cdn.jsdelivr.net",
    "https://api.meld.io",
  ]);
});
