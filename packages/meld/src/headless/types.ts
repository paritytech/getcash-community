// The adapter's headless buy contract, and the checks that turn an answer into these types. An
// answer that does not fit is an error: nothing here guesses a missing part.

import { httpsUrl } from "../client";

/** One quote option, with the values the quote was asked with. */
export interface HeadlessOption {
  readonly provider: string;
  readonly country: string;
  readonly fiat: string;
  readonly sourceAmount: string;
  readonly destinationCurrencyCode: string;
  readonly paymentMethodType: string;
}

export const PROFILE_FIELDS = ["firstName", "lastName", "dateOfBirth", "email"] as const;
export type ProfileField = (typeof PROFILE_FIELDS)[number];

/** Identity data. It goes to the adapter and is kept nowhere. */
export type CustomerProfile = Partial<Record<ProfileField, string>>;

export interface TermsDocument {
  readonly code: string;
  readonly url?: string;
}

/** The one thing between the buyer and an order, for one option. */
export type Readiness =
  | { readonly state: "ready" | "kyc" | "waiting" | "unavailable" }
  | { readonly state: "terms"; readonly documents: readonly TermsDocument[] }
  | { readonly state: "details"; readonly fields: readonly ProfileField[] }
  /** Final for this customer. `reason` is the provider's: show it, never store it. */
  | { readonly state: "rejected"; readonly reason?: string };

export type KycStart =
  /** A page for one buyer. Never log or store the URL. */
  | { readonly outcome: "page"; readonly url: string; readonly expiresAt?: number }
  | { readonly outcome: "none" }
  | { readonly outcome: "rejected"; readonly reason?: string };

export interface HeadlessOrderRequest extends HeadlessOption {
  /** One key for one funding request. A repeat with it gives the same order. */
  readonly idempotencyKey: string;
  /** The burner's Asset Hub address. */
  readonly walletAddress: string;
}

export type HeadlessOrder =
  /** `checkout` is for Meld's SDK and holds a short-lived credential. Never log or store it. */
  | {
      readonly fundingRequestId: string;
      readonly surface: "card";
      readonly checkout: Readonly<Record<string, unknown>>;
    }
  | {
      readonly fundingRequestId: string;
      readonly surface: "bank";
      readonly instructions: Readonly<Record<string, string>>;
      readonly expiresAt?: number;
    };

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function malformed(what: string): never {
  throw new Error(`[meld] the adapter's ${what} could not be read`);
}

const optionalText = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

const optionalTime = (value: unknown) => (typeof value === "number" ? { expiresAt: value } : {});

const withReason = (value: unknown) => {
  const reason = optionalText(value);
  return reason === undefined ? {} : { reason };
};

function documentOf(raw: unknown): TermsDocument {
  if (!isObject(raw) || typeof raw.code !== "string" || raw.code === "") malformed("terms");
  const url = httpsUrl(raw.url);
  return { code: raw.code, ...(url === undefined ? {} : { url }) };
}

export function readReadiness(data: Json): Readiness {
  const raw = data.readiness;
  if (!isObject(raw)) malformed("readiness");
  switch (raw.state) {
    case "ready":
    case "kyc":
    case "waiting":
    case "unavailable":
      return { state: raw.state };
    case "terms":
      if (!Array.isArray(raw.documents) || raw.documents.length === 0) malformed("terms");
      return { state: "terms", documents: raw.documents.map(documentOf) };
    case "details": {
      const fields = Array.isArray(raw.fields) ? raw.fields : [];
      const known = fields.filter((f): f is ProfileField => PROFILE_FIELDS.includes(f));
      if (known.length === 0 || known.length !== fields.length) malformed("missing details");
      return { state: "details", fields: known };
    }
    case "rejected":
      return { state: "rejected", ...withReason(raw.reason) };
    default:
      return malformed("readiness");
  }
}

export function readKycStart(data: Json): KycStart {
  switch (data.outcome) {
    case "page": {
      const url = httpsUrl(data.url);
      if (url === undefined) malformed("identity check page");
      return { outcome: "page", url, ...optionalTime(data.expiresAt) };
    }
    case "none":
      return { outcome: "none" };
    case "rejected":
      return { outcome: "rejected", ...withReason(data.reason) };
    default:
      return malformed("identity check");
  }
}

export function readOrder(data: Json): HeadlessOrder {
  const fundingRequestId = optionalText(data.fundingRequestId);
  if (fundingRequestId === undefined) malformed("order");
  if (data.surface === "card" && isObject(data.checkout)) {
    return { fundingRequestId, surface: "card", checkout: data.checkout };
  }
  if (data.surface === "bank" && isObject(data.instructions)) {
    const lines = Object.entries(data.instructions);
    if (lines.length === 0 || lines.some(([, line]) => typeof line !== "string")) {
      malformed("bank details");
    }
    return {
      fundingRequestId,
      surface: "bank",
      instructions: data.instructions as Record<string, string>,
      ...optionalTime(data.expiresAt),
    };
  }
  return malformed("order");
}
