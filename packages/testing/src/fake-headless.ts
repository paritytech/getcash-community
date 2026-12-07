// A scripted HeadlessClient for tests: the checklist reads and the order answers come from the
// script, and every call is recorded.

import type {
  HeadlessClient,
  HeadlessOption,
  HeadlessOrder,
  HeadlessOrderRequest,
  KycStart,
  Readiness,
} from "@getsome/meld";

export interface FakeHeadlessScript {
  /** One state for each read. The last one repeats. */
  readiness: readonly Readiness["state"][] | ((option: HeadlessOption) => Readiness);
  /** One answer for each order call: an order, or the error the call throws. The last repeats. */
  orders?: readonly (HeadlessOrder | Error)[];
  kyc?: KycStart;
}

export const FAKE_CARD_ORDER: HeadlessOrder = {
  fundingRequestId: "funding-card",
  surface: "card",
  checkout: { id: "order-card", paymentMethodType: "CREDIT_DEBIT_CARD" },
};

export const FAKE_BANK_ORDER: HeadlessOrder = {
  fundingRequestId: "funding-bank",
  surface: "bank",
  instructions: { iban: "DE00 0000 0000 0000 0000 00", reference: "151431" },
  expiresAt: 1_800_000_000_000,
};

/** One answer for each readiness state. */
export const FAKE_READINESS: Readonly<Record<Readiness["state"], Readiness>> = {
  ready: { state: "ready" },
  kyc: { state: "kyc", purpose: "verification" },
  waiting: { state: "waiting" },
  unavailable: { state: "unavailable" },
  rejected: { state: "rejected" },
  terms: { state: "terms", documents: [{ code: "TERMS_OF_SERVICE", url: "https://terms.test" }] },
  details: { state: "details", fields: ["firstName", "email"] },
};

export interface FakeHeadlessClient extends HeadlessClient {
  /** Each call, as `name` or `name:argument`. */
  readonly calls: string[];
  readonly orderRequests: HeadlessOrderRequest[];
}

export function fakeHeadlessClient(script: FakeHeadlessScript): FakeHeadlessClient {
  const calls: string[] = [];
  const orderRequests: HeadlessOrderRequest[] = [];
  let reads = 0;
  let placed = 0;
  return {
    calls,
    orderRequests,
    async saveCustomer(profile) {
      calls.push(`customer:${Object.keys(profile).join(",")}`);
    },
    async getReadiness(option) {
      calls.push(`readiness:${option.provider}`);
      const { readiness } = script;
      if (typeof readiness === "function") return readiness(option);
      const state = readiness[Math.min(reads, readiness.length - 1)] ?? "unavailable";
      reads += 1;
      return FAKE_READINESS[state];
    },
    async acceptTerms(provider, codes) {
      calls.push(`terms:${provider}:${codes.join(",")}`);
    },
    async startKyc(provider) {
      calls.push(`kyc:${provider}`);
      return script.kyc ?? { outcome: "page", url: "https://kyc.test/one-buyer" };
    },
    async placeOrder(request) {
      calls.push(`order:${request.provider}`);
      orderRequests.push(request);
      const orders = script.orders ?? [FAKE_CARD_ORDER];
      const answer = orders[Math.min(placed, orders.length - 1)] ?? FAKE_CARD_ORDER;
      placed += 1;
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
}
