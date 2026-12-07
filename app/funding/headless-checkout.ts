// Drives the headless checkout: reads the checklist, runs each step's call, checks the price and
// places the order. `checkoutReducer` decides the screen; this makes the calls a screen needs.
//
// Identity values, the identity check URL and the card checkout stay in memory and are dropped
// when the checkout closes.

import { ref, shallowRef } from "vue";
import {
  checkoutReducer,
  isAdapterOutage,
  orderFailureOf,
  refusalOf,
  startCheckout,
  stepOf,
  type Checkout,
  type CheckoutEvent,
  type CheckoutScreen,
  type CustomerProfile,
  type HeadlessOption,
  type HeadlessOrder,
} from "@getsome/meld";
import { createKycPage } from "./headless-kyc";
import type { CheckoutPorts } from "./headless-ports";
import { asName } from "./top-up-projection";

const QUICK_READ_MS = 1_500;
const SLOW_READ_MS = 4_000;
const MAX_READ_FAILURES = 5;
const ORDER_RETRY_MS = 2_000;
const ORDER_RETRY_MAX_MS = 15_000;
/** A quote this driver asked for less than this ago is not asked for again at the price check. */
const FRESH_QUOTE_MS = 30_000;

const POLLED = new Set<CheckoutScreen["name"]>(["checking", "kyc", "waiting"]);
const NO_MONEY = "No money was taken.";
/** Requirement HOST-12: the Host gave no network permission for a provider's domains. */
const NO_PERMISSION = `This app has no permission to open the provider's page. ${NO_MONEY} (HOST-12)`;

const messageOf = (error: unknown): string =>
  refusalOf(error) !== undefined && error instanceof Error
    ? error.message
    : `The payment service did not answer. ${NO_MONEY}`;

export function createHeadlessCheckout(ports: CheckoutPorts) {
  const wait = ports.wait ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));

  /** Null while the quote screen shows. */
  const checkout = shallowRef<Checkout | null>(null);
  const option = shallowRef<HeadlessOption | null>(null);
  const order = shallowRef<HeadlessOrder | null>(null);
  /** The charge now and the one the buyer agreed to, while the buyer confirms a new price. */
  const charges = shallowRef<{ readonly now: string; readonly before: string } | null>(null);
  const busy = ref(false);
  /** Why the step on screen failed. */
  const error = ref<string | null>(null);
  /** Why the checkout went back to the quote screen. */
  const notice = ref<string | null>(null);

  /** Changes when the checkout starts or closes, so a call that returns late changes nothing. */
  let run = 0;
  let pollingRun = -1;
  let agreed = "";
  let quotedAt = 0;

  /** False also when there is no answer: a provider's page is not opened without permission. */
  const permitted = (target: Parameters<CheckoutPorts["permit"]>[0]): Promise<boolean> =>
    ports.permit(target).catch(() => false);
  const kyc = createKycPage({
    start: (provider) => ports.api.startKyc(provider),
    permit: (page) => permitted({ page }),
    wait,
  });

  function close(why: string | null = null): void {
    run += 1;
    checkout.value = null;
    order.value = null;
    kyc.reset();
    charges.value = null;
    error.value = null;
    notice.value = why;
  }

  function dispatch(event: CheckoutEvent): void {
    const before = checkout.value;
    if (before === null) return;
    const after = checkoutReducer(before, event);
    checkout.value = after;
    if (stepOf(after.screen) !== stepOf(before.screen)) enter(after.screen);
  }

  function enter(screen: CheckoutScreen): void {
    error.value = null;
    kyc.reset();
    if (POLLED.has(screen.name)) poll();
    switch (screen.name) {
      case "kyc":
        return void openKyc(run, screen.purpose === "provider-data");
      case "unusable":
        return void nextOption();
      case "price":
        return void checkPrice(run);
      case "ordering":
        return void placeOrder(run, screen.resumed === true);
      case "tracking":
        return void ports.markPaid();
      case "paused":
        return ports.left();
      case "stopped":
        return close();
    }
  }

  function poll(): void {
    if (pollingRun === run) return;
    pollingRun = run;
    void readChecklist(run).finally(() => {
      if (pollingRun === run) pollingRun = -1;
    });
  }

  async function readChecklist(id: number): Promise<void> {
    let failures = 0;
    const polled = () => id === run && checkout.value !== null && option.value !== null;
    while (polled() && POLLED.has(checkout.value!.screen.name)) {
      try {
        const read = await ports.api.getReadiness(option.value!);
        if (!polled()) return;
        failures = 0;
        dispatch({ type: "readiness", read });
      } catch (e) {
        if (!polled()) return;
        failures += 1;
        if (!isAdapterOutage(e) || failures >= MAX_READ_FAILURES) return fail(e);
      }
      await wait(checkout.value?.screen.name === "checking" ? QUICK_READ_MS : SLOW_READ_MS);
    }
  }

  /** A provider this service does not serve gives the next option; any other failure closes. */
  function fail(e: unknown): void {
    if (refusalOf(e)?.code === "PROVIDER_UNAVAILABLE") void nextOption();
    else close(messageOf(e));
  }

  async function openKyc(id: number, hide: boolean): Promise<void> {
    if (option.value === null) return;
    try {
      const opening = await kyc.open(option.value.provider, hide);
      if (id !== run) return;
      if (opening === "none") dispatch({ type: "submitted" });
      else if (opening === "denied") close(NO_PERMISSION);
    } catch (e) {
      if (id === run) fail(e);
    }
  }

  /** The option on screen cannot be used: the next quote leaves its provider out. */
  async function nextOption(): Promise<void> {
    const provider = option.value?.provider;
    if (provider === undefined) return;
    // An order exists. If it cannot be withdrawn, a payment can be on its way: only track it.
    if (order.value !== null && !(await ports.cancel())) return void ports.markPaid();
    ports.exclude(provider);
    close(`${asName(provider)} cannot take this payment. ${NO_MONEY} This is the next option.`);
    await ports.requote();
  }

  async function checkPrice(id: number): Promise<void> {
    if (Date.now() - quotedAt > FRESH_QUOTE_MS) {
      await ports.requote();
      quotedAt = Date.now();
      if (id !== run) return;
    }
    const fresh = ports.quote();
    // No quote now: the quote screen says why.
    if (fresh === null) return close();
    const checked = option.value;
    option.value = fresh.option;
    if (
      fresh.option.provider !== checked?.provider ||
      fresh.option.paymentMethodType !== checked.paymentMethodType
    ) {
      // Another option won the new quote. Its checklist is not read yet.
      checkout.value = startCheckout();
      return poll();
    }
    charges.value = { now: fresh.charge, before: agreed };
    dispatch({ type: "price", moved: fresh.charge !== agreed });
  }

  /** `resumed`: the request is open already. Its order is read again and nothing else is offered. */
  async function placeOrder(id: number, resumed: boolean): Promise<void> {
    // Asked before the order call, so a refusal leaves no order behind.
    const provider = option.value?.provider;
    if (provider === undefined || !(await permitted({ form: provider }))) {
      return id === run ? close(NO_PERMISSION) : undefined;
    }
    for (let attempt = 0; id === run; attempt += 1) {
      try {
        const placed = await (resumed ? ports.resume() : ports.order());
        if (id !== run) return;
        if (placed === null) return dispatch({ type: "order-failed", failure: "exists" });
        order.value = placed;
        return dispatch({ type: "ordered", surface: placed.surface });
      } catch (e) {
        if (id !== run) return;
        const failure = orderFailureOf(e);
        if (failure === "exists" && !resumed) {
          await ports.skipBurner();
          close(`The payment could not start. ${NO_MONEY} Try again.`);
          return ports.requote();
        }
        if (failure !== "unknown") return dispatch({ type: "order-failed", failure });
        // No answer about the order: the same call is sent again.
        await wait(Math.min(ORDER_RETRY_MS * 2 ** attempt, ORDER_RETRY_MAX_MS));
      }
    }
  }

  /** Sends one step's call, then reads the checklist again. */
  async function send(call: () => Promise<void>): Promise<void> {
    if (busy.value) return;
    busy.value = true;
    error.value = null;
    const id = run;
    try {
      await call();
      if (id === run) dispatch({ type: "submitted" });
    } catch (e) {
      if (id === run) error.value = messageOf(e);
    } finally {
      busy.value = false;
    }
  }

  return {
    checkout,
    option,
    order,
    kycUrl: kyc.url,
    kycHidden: kyc.hidden,
    charges,
    busy,
    error,
    notice,

    /** Starts the checkout for the quote on screen. */
    async begin(): Promise<void> {
      const quote = ports.quote();
      if (quote === null || checkout.value !== null) return;
      close();
      const id = run;
      option.value = quote.option;
      agreed = quote.charge;
      quotedAt = 0;
      checkout.value = startCheckout();
      try {
        await ports.api.saveCustomer({});
        if (id === run) poll();
      } catch (e) {
        if (id === run) fail(e);
      }
    },
    submitIdentity: (profile: CustomerProfile) => send(() => ports.api.saveCustomer(profile)),
    /** `profile`: the fields the terms page collected. They go to the customer first. */
    acceptTerms(profile: CustomerProfile = {}): Promise<void> {
      const screen = checkout.value?.screen;
      const provider = option.value?.provider;
      if (screen?.name !== "terms" || provider === undefined) return Promise.resolve();
      const codes = screen.documents.map((document) => document.code);
      return send(async () => {
        if (Object.keys(profile).length > 0) await ports.api.saveCustomer(profile);
        await ports.api.acceptTerms(provider, codes);
      });
    },
    confirm(): void {
      if (charges.value !== null) agreed = charges.value.now;
      dispatch({ type: "confirmed" });
    },
    /** Opens a request the buyer left, to pay it now. */
    resume(open: HeadlessOption): void {
      close();
      option.value = open;
      checkout.value = { screen: { name: "paused" } };
      dispatch({ type: "resumed" });
    },
    dispatch,
    /** Back: an open request stays and can be resumed; before the order, the checkout closes. */
    leave(): void {
      const name = checkout.value?.screen.name;
      if (name === "card" || name === "bank") dispatch({ type: "left" });
      else if (name !== "tracking") close();
    },
    close,
  };
}

export type HeadlessCheckout = ReturnType<typeof createHeadlessCheckout>;
