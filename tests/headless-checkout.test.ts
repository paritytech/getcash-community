import { describe, expect, it, vi } from "vitest";
import type { HeadlessOption, HeadlessOrder, Readiness } from "@getsome/meld";
import {
  FAKE_BANK_ORDER,
  FAKE_CARD_ORDER,
  FAKE_READINESS,
  fakeHeadlessClient,
} from "@getsome/testing";
import { AdapterRefusal } from "../packages/meld/src/http";
import { createHeadlessCheckout } from "../app/funding/headless-checkout";
import { KYC_HIDDEN_MS } from "../app/funding/headless-kyc";

const BANXA: HeadlessOption = {
  provider: "BANXA",
  country: "DE",
  fiat: "EUR",
  sourceAmount: "50",
  destinationCurrencyCode: "DOT",
  paymentMethodType: "CREDIT_DEBIT_CARD",
};
type Quote = { option: HeadlessOption; charge: string } | null;
type Script = Parameters<typeof fakeHeadlessClient>[0];

/** A checkout over the fake client. `requoted` is the quote the price check gets. */
function setup(
  script: Script,
  opts: {
    requoted?: Quote;
    cancels?: boolean;
    resumes?: HeadlessOrder | null | Error;
    permits?: boolean;
    /** Ends the time a hidden identity page stays hidden. */
    shown?: Promise<void>;
  } = {},
) {
  const api = fakeHeadlessClient(script);
  let quote: Quote = { option: BANXA, charge: "50" };
  const ports = {
    api,
    quote: () => quote,
    requote: vi.fn(async () => {
      if (opts.requoted !== undefined) quote = opts.requoted;
    }),
    order: vi.fn(async () =>
      api.placeOrder({
        ...quote!.option,
        idempotencyKey: "key-of-burner",
        walletAddress: "burner",
      }),
    ),
    resume: vi.fn(async () => {
      if (opts.resumes instanceof Error) throw opts.resumes;
      return opts.resumes ?? null;
    }),
    permit: vi.fn(async () => opts.permits ?? true),
    exclude: vi.fn(),
    skipBurner: vi.fn(async () => {}),
    cancel: vi.fn(async () => opts.cancels ?? true),
    markPaid: vi.fn(async () => {}),
    left: vi.fn(),
    wait: (ms: number) =>
      (ms === KYC_HIDDEN_MS ? opts.shown : undefined) ??
      new Promise<void>((done) => setTimeout(done, 0)),
  };
  const checkout = createHeadlessCheckout(ports);
  const screen = () => checkout.checkout.value?.screen.name ?? "quote";
  const until = (name: string) => vi.waitFor(() => expect(screen()).toBe(name));
  return { api, ports, checkout, screen, until };
}

const refusal = (status: number, code: string) => new AdapterRefusal("refused", status, code);

describe("the headless checkout", () => {
  it("takes a known customer to the card form, then to tracking", async () => {
    const { api, ports, checkout, until } = setup({ readiness: ["ready"] });
    await checkout.begin();
    await until("card");
    expect(api.calls[0]).toBe("customer:");
    expect(checkout.order.value).toBe(FAKE_CARD_ORDER);
    checkout.dispatch({ type: "card-ready" });
    checkout.dispatch({ type: "card-submitted" });
    expect(checkout.checkout.value?.screen.name).toBe("tracking");
    expect(ports.markPaid).toHaveBeenCalledOnce();
  });

  it("takes a known customer to the bank details, and keeps the request when the buyer leaves", async () => {
    const { ports, checkout, until } = setup({ readiness: ["ready"], orders: [FAKE_BANK_ORDER] });
    await checkout.begin();
    await until("bank");
    checkout.leave();
    expect(ports.left).toHaveBeenCalledOnce();
    expect(ports.cancel).not.toHaveBeenCalled();
  });

  it("takes a new customer through details, terms and the identity check", async () => {
    let step: Readiness["state"] = "details";
    const { api, checkout, until } = setup({ readiness: () => FAKE_READINESS[step] });
    await checkout.begin();
    await until("identity");
    step = "terms";
    await checkout.submitIdentity({ firstName: "Ada", email: "ada@example.test" });
    await until("terms");
    step = "kyc";
    await checkout.acceptTerms();
    await until("kyc");
    await vi.waitFor(() => expect(checkout.kycUrl.value).toBe("https://kyc.test/one-buyer"));
    step = "waiting";
    checkout.dispatch({ type: "submitted" });
    await until("waiting");
    expect(checkout.kycUrl.value).toBeNull();
    step = "ready";
    await until("card");
    expect(api.calls).toEqual(
      expect.arrayContaining([
        "customer:firstName,email",
        "terms:BANXA:TERMS_OF_SERVICE",
        "kyc:BANXA",
      ]),
    );
  });

  it("hides the identity page that only adds a provider's data, until its time is over", async () => {
    let read: Readiness = FAKE_READINESS.kyc;
    let show = () => {};
    const shown = new Promise<void>((done) => (show = done));
    const { api, checkout, until } = setup({ readiness: () => read }, { shown });
    await checkout.begin();
    await until("kyc");
    await vi.waitFor(() => expect(checkout.kycUrl.value).not.toBeNull());
    expect(checkout.kycHidden.value).toBe(false);

    read = { state: "kyc", purpose: "provider-data" };
    await vi.waitFor(() => expect(checkout.kycHidden.value).toBe(true));
    await vi.waitFor(() => expect(checkout.kycUrl.value).not.toBeNull());
    expect(api.calls.filter((call) => call === "kyc:BANXA")).toHaveLength(2);

    show();
    await vi.waitFor(() => expect(checkout.kycHidden.value).toBe(false));
    expect(checkout.kycUrl.value).not.toBeNull();
  });

  it("sends the fields of the terms page to the customer before the acceptance", async () => {
    let step: Readiness["state"] = "terms";
    const { api, checkout, until } = setup({ readiness: () => FAKE_READINESS[step] });
    await checkout.begin();
    await until("terms");
    step = "kyc";
    await checkout.acceptTerms({ email: "ada@example.test" });
    await until("kyc");
    expect(api.calls.filter((call) => /^(customer|terms)/.test(call))).toEqual([
      "customer:",
      "customer:email",
      "terms:BANXA:TERMS_OF_SERVICE",
    ]);
  });

  it("asks the buyer to confirm a price that moved", async () => {
    const { ports, checkout, until } = setup(
      { readiness: ["ready"] },
      { requoted: { option: { ...BANXA, sourceAmount: "51" }, charge: "51" } },
    );
    await checkout.begin();
    await until("confirm");
    expect(checkout.charges.value).toEqual({ now: "51", before: "50" });
    expect(ports.order).not.toHaveBeenCalled();
    checkout.confirm();
    await until("card");
  });

  it("reads the checklist of another provider that wins the price check", async () => {
    const mercuryo = { ...BANXA, provider: "MERCURYO" };
    const { api, checkout, until } = setup(
      { readiness: ["ready"] },
      { requoted: { option: mercuryo, charge: "50" } },
    );
    await checkout.begin();
    await until("card");
    expect(api.calls).toContain("readiness:MERCURYO");
    expect(api.orderRequests).toMatchObject([{ provider: "MERCURYO" }]);
  });

  it.each<[string, Script]>([
    ["a step the app cannot serve", { readiness: ["unavailable"] }],
    ["a refused order", { readiness: ["ready"], orders: [refusal(400, "PROVIDER_REJECTED")] }],
  ])("offers the next option after %s", async (_case, script) => {
    const { ports, checkout, screen } = setup(script);
    await checkout.begin();
    await vi.waitFor(() => expect(ports.exclude).toHaveBeenCalledWith("BANXA"));
    await vi.waitFor(() => expect(ports.requote).toHaveBeenCalled());
    expect(screen()).toBe("quote");
    expect(checkout.notice.value).toContain("Banxa cannot take this payment");
    expect(ports.cancel).not.toHaveBeenCalled();
  });

  it("sends the same order call again when the first one got no answer", async () => {
    const { ports, checkout, until } = setup({
      readiness: ["ready"],
      orders: [new TypeError("Failed to fetch"), FAKE_CARD_ORDER],
    });
    await checkout.begin();
    await until("card");
    expect(ports.order).toHaveBeenCalledTimes(2);
    expect(ports.requote).toHaveBeenCalledOnce();
  });

  it("gives up a burner whose key already has a request", async () => {
    const { ports, checkout, screen } = setup({
      readiness: ["ready"],
      orders: [refusal(409, "IDEMPOTENCY_KEY_REUSED")],
    });
    await checkout.begin();
    await vi.waitFor(() => expect(ports.skipBurner).toHaveBeenCalledOnce());
    expect(screen()).toBe("quote");
    expect(ports.exclude).not.toHaveBeenCalled();
  });

  it.each([
    ["withdraws the request and offers the next option", true],
    ["only tracks when the request cannot be withdrawn", false],
  ])("after a card form that fails before it is ready: %s", async (_case, cancels) => {
    const { ports, checkout, until } = setup({ readiness: ["ready"] }, { cancels });
    await checkout.begin();
    await until("card");
    checkout.dispatch({ type: "card-error" });
    await vi.waitFor(() => expect(ports.cancel).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(ports.exclude).toHaveBeenCalledTimes(cancels ? 1 : 0));
    await vi.waitFor(() => expect(ports.markPaid).toHaveBeenCalledTimes(cancels ? 0 : 1));
  });

  it("opens a request the buyer left, and only tracks it when the card form fails", async () => {
    const { ports, checkout, until } = setup({ readiness: [] }, { resumes: FAKE_CARD_ORDER });
    checkout.resume(BANXA);
    await until("card");
    expect(checkout.order.value).toBe(FAKE_CARD_ORDER);
    checkout.dispatch({ type: "card-error" });
    expect(checkout.checkout.value?.screen.name).toBe("tracking");
    expect(ports.order).not.toHaveBeenCalled();
    expect(ports.cancel).not.toHaveBeenCalled();
    expect(ports.exclude).not.toHaveBeenCalled();
  });

  it.each([
    ["has no order to pay", null],
    ["is refused the order again", refusal(409, "REQUEST_SURFACE_EXPIRED")],
  ])("only tracks a request the buyer left that %s", async (_case, resumes) => {
    const { ports, checkout, until } = setup({ readiness: [] }, { resumes });
    checkout.resume(BANXA);
    await until("tracking");
    expect(ports.markPaid).toHaveBeenCalledOnce();
    expect(ports.order).not.toHaveBeenCalled();
    expect(ports.skipBurner).not.toHaveBeenCalled();
    expect(ports.requote).not.toHaveBeenCalled();
  });

  it("places no order when the Host refuses the card form's domains", async () => {
    const { api, ports, checkout, screen } = setup({ readiness: ["ready"] }, { permits: false });
    await checkout.begin();
    await vi.waitFor(() => expect(checkout.notice.value).toContain("HOST-12"));
    expect(ports.permit).toHaveBeenCalledWith({ form: "BANXA" });
    expect(screen()).toBe("quote");
    expect(api.orderRequests).toEqual([]);
  });

  it("does not open the identity check page when the Host refuses its domain", async () => {
    const { ports, checkout, screen } = setup({ readiness: ["kyc"] }, { permits: false });
    await checkout.begin();
    await vi.waitFor(() => expect(checkout.notice.value).toContain("HOST-12"));
    expect(ports.permit).toHaveBeenCalledWith({ page: expect.stringMatching(/^https:/) });
    expect(checkout.kycUrl.value).toBeNull();
    expect(screen()).toBe("quote");
  });

  it("drops the order and the identity check page when it closes", async () => {
    const { checkout, until } = setup({ readiness: ["ready"] });
    await checkout.begin();
    await until("card");
    checkout.close();
    expect(checkout.order.value).toBeNull();
    expect(checkout.checkout.value).toBeNull();
  });
});
