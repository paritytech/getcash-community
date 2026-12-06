// The adapter's headless buy routes. Each call needs the customer token, so `fetchImpl` is a
// `customerAdapterFetch`.

import { createAdapterHttp } from "../http";
import {
  readKycStart,
  readOrder,
  readReadiness,
  type CustomerProfile,
  type HeadlessOption,
  type HeadlessOrder,
  type HeadlessOrderRequest,
  type KycStart,
  type Readiness,
} from "./types";

export interface HeadlessClient {
  /** Makes sure the customer exists, and sends the fields given. */
  saveCustomer(profile: CustomerProfile): Promise<void>;
  getReadiness(option: HeadlessOption): Promise<Readiness>;
  /** `codes` are the documents the buyer was shown and accepted. */
  acceptTerms(provider: string, codes: readonly string[]): Promise<void>;
  startKyc(provider: string): Promise<KycStart>;
  placeOrder(request: HeadlessOrderRequest): Promise<HeadlessOrder>;
}

const READINESS_TIMEOUT_MS = 15_000;

const optionOf = (o: HeadlessOption): Record<keyof HeadlessOption, string> => ({
  provider: o.provider,
  country: o.country,
  fiat: o.fiat,
  sourceAmount: o.sourceAmount,
  destinationCurrencyCode: o.destinationCurrencyCode,
  paymentMethodType: o.paymentMethodType,
});

export function createHeadlessClient(config: {
  baseUrl: string;
  fetchImpl: typeof fetch;
}): HeadlessClient {
  const { get, post } = createAdapterHttp(config.baseUrl, config.fetchImpl);
  return {
    async saveCustomer(profile) {
      await post("/customer", profile, "Saving your details");
    },

    async getReadiness(option) {
      const query = new URLSearchParams(optionOf(option));
      return readReadiness(
        await get(`/readiness?${query.toString()}`, "The checkout steps", READINESS_TIMEOUT_MS),
      );
    },

    async acceptTerms(provider, codes) {
      await post("/readiness/terms", { provider, codes }, "Accepting the terms");
    },

    async startKyc(provider) {
      return readKycStart(
        await post("/readiness/kyc", { provider }, "Starting the identity check"),
      );
    },

    async placeOrder(request) {
      const { idempotencyKey, walletAddress } = request;
      return readOrder(
        await post(
          "/order",
          { idempotencyKey, walletAddress, ...optionOf(request) },
          "Starting the payment",
          request.country,
        ),
      );
    },
  };
}
