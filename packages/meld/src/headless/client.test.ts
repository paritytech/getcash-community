import { describe, expect, it } from "vitest";
import { refusalOf } from "../http";
import { createHeadlessClient } from "./client";

const BASE = "https://adapter.test";
const OPTION = {
  provider: "BANXA",
  country: "DE",
  fiat: "EUR",
  sourceAmount: "50.00",
  destinationCurrencyCode: "DOT",
  paymentMethodType: "SEPA",
};
const ORDER = { ...OPTION, idempotencyKey: "key-0001", walletAddress: "15oF4uVJwmo4" };

/** A client over one scripted answer, and the request it sent. */
function client(status: number, body?: unknown) {
  const sent: { method: string; url: URL; body: unknown }[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    sent.push({
      method: init?.method ?? "GET",
      url: new URL(String(input)),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    });
    return new Response(body === undefined ? null : JSON.stringify(body), { status });
  }) as typeof fetch;
  return { api: createHeadlessClient({ baseUrl: BASE, fetchImpl }), sent };
}

describe("the headless client's requests", () => {
  it("saves the customer's details", async () => {
    const { api, sent } = client(204);
    await api.saveCustomer({ firstName: "Ada", email: "ada@example.test" });
    expect(sent[0]).toMatchObject({
      method: "POST",
      body: { firstName: "Ada", email: "ada@example.test" },
    });
    expect(sent[0]?.url.pathname).toBe("/customer");
  });

  it("asks for the readiness of one option", async () => {
    const { api, sent } = client(200, { readiness: { state: "ready" } });
    expect(await api.getReadiness({ ...OPTION, ...{ extra: "x" } })).toEqual({ state: "ready" });
    expect(sent[0]?.url.pathname).toBe("/readiness");
    expect(Object.fromEntries(sent[0]!.url.searchParams)).toEqual(OPTION);
  });

  it("accepts the terms the buyer was shown", async () => {
    const { api, sent } = client(204);
    await api.acceptTerms("BANXA", ["TERMS_OF_SERVICE"]);
    expect(sent[0]?.url.pathname).toBe("/readiness/terms");
    expect(sent[0]?.body).toEqual({ provider: "BANXA", codes: ["TERMS_OF_SERVICE"] });
  });

  it("places an order under the caller's key, with no field of its own", async () => {
    const { api, sent } = client(200, {
      fundingRequestId: "f-1",
      surface: "card",
      checkout: { id: "o" },
    });
    expect(await api.placeOrder({ ...ORDER, ...{ extra: "x" } })).toEqual({
      fundingRequestId: "f-1",
      surface: "card",
      checkout: { id: "o" },
    });
    expect(sent[0]?.url.pathname).toBe("/order");
    expect(sent[0]?.body).toEqual(ORDER);
  });

  it("gives an adapter refusal with its code", async () => {
    const { api } = client(400, { error: { tag: "Other", value: { code: "CUSTOMER_NOT_READY" } } });
    const refusal = await api.placeOrder(ORDER).catch(refusalOf);
    expect(refusal).toMatchObject({ status: 400, code: "CUSTOMER_NOT_READY" });
  });
});

describe("the headless client's answers", () => {
  const terms = { code: "TOS", url: "https://provider.test/terms" };

  it.each([
    [{ state: "waiting" }, { state: "waiting" }],
    [
      { state: "terms", documents: [terms, { code: "PRIVACY", url: "javascript:x" }] },
      { state: "terms", documents: [terms, { code: "PRIVACY" }] },
    ],
    [
      { state: "terms", documents: [terms], fields: ["email"] },
      { state: "terms", documents: [terms], fields: ["email"] },
    ],
    [
      { state: "terms", documents: [terms], fields: [] },
      { state: "terms", documents: [terms] },
    ],
    [
      { state: "details", fields: ["email", "dateOfBirth"] },
      { state: "details", fields: ["email", "dateOfBirth"] },
    ],
    [
      { state: "rejected", reason: "Document expired" },
      { state: "rejected", reason: "Document expired" },
    ],
    [{ state: "rejected" }, { state: "rejected" }],
    [
      { state: "kyc", purpose: "provider-data" },
      { state: "kyc", purpose: "provider-data" },
    ],
    [{ state: "kyc" }, { state: "kyc", purpose: "verification" }],
  ])("reads readiness %j", async (readiness, expected) => {
    expect(await client(200, { readiness }).api.getReadiness(OPTION)).toEqual(expected);
  });

  it.each([
    [{}],
    [{ readiness: { state: "new-state" } }],
    [{ readiness: { state: "terms", documents: [] } }],
    [{ readiness: { state: "terms", documents: [{ url: terms.url }] } }],
    [{ readiness: { state: "terms", documents: [terms], fields: ["phone"] } }],
    [{ readiness: { state: "details", fields: ["email", "phone"] } }],
    [{ readiness: { state: "details", fields: [] } }],
  ])("refuses readiness %j", async (body) => {
    await expect(client(200, body).api.getReadiness(OPTION)).rejects.toThrow(/could not be read/);
  });

  it.each([
    [
      { outcome: "page", url: "https://kyc.test/p", expiresAt: 5 },
      { outcome: "page", url: "https://kyc.test/p", expiresAt: 5 },
    ],
    [{ outcome: "none" }, { outcome: "none" }],
    [
      { outcome: "rejected", reason: "Final" },
      { outcome: "rejected", reason: "Final" },
    ],
  ])("reads an identity check start %j", async (body, expected) => {
    const { api, sent } = client(200, body);
    expect(await api.startKyc("BANXA")).toEqual(expected);
    expect(sent[0]?.body).toEqual({ provider: "BANXA" });
  });

  it.each([[{ outcome: "page", url: "http://kyc.test/p" }], [{ outcome: "page" }], [{}]])(
    "refuses an identity check start %j",
    async (body) => {
      await expect(client(200, body).api.startKyc("BANXA")).rejects.toThrow(/could not be read/);
    },
  );

  it("reads a bank order", async () => {
    const order = {
      fundingRequestId: "f-1",
      surface: "bank",
      instructions: { iban: "DE00", reference: "123" },
      expiresAt: 9,
    };
    expect(await client(200, order).api.placeOrder(ORDER)).toEqual(order);
  });

  it.each([
    [{ surface: "card", checkout: {} }],
    [{ fundingRequestId: "f-1", surface: "card" }],
    [{ fundingRequestId: "f-1", surface: "bank", instructions: {} }],
    [{ fundingRequestId: "f-1", surface: "bank", instructions: { iban: 5 } }],
    [{ fundingRequestId: "f-1", surface: "wallet", checkout: {} }],
  ])("refuses an order %j", async (body) => {
    await expect(client(200, body).api.placeOrder(ORDER)).rejects.toThrow(/could not be read/);
  });
});
