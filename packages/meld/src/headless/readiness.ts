// Which screen a readiness read asks for, and the rule that a read counts only when the read
// before it was equal: Meld's checklist can show a step in a wrong state for one read.

import type { KycPurpose, ProfileField, Readiness, TermsDocument } from "./types";

/** The screens before the order. */
export type ReadinessScreen =
  | { readonly name: "identity"; readonly fields: readonly ProfileField[] }
  | {
      readonly name: "terms";
      readonly documents: readonly TermsDocument[];
      readonly fields: readonly ProfileField[];
    }
  /** The identity check page. */
  | { readonly name: "kyc"; readonly purpose: KycPurpose }
  /** A review is in progress. Nothing for the buyer to do. */
  | { readonly name: "waiting" }
  /** Final for this customer. `reason` is the provider's: show it, never store it. */
  | { readonly name: "blocked"; readonly reason?: string }
  /** This option cannot be used. Another one can. */
  | { readonly name: "unusable" }
  /** Nothing is open: the price check comes next. */
  | { readonly name: "price" };

export function screenOf(readiness: Readiness): ReadinessScreen {
  switch (readiness.state) {
    case "ready":
      return { name: "price" };
    case "details":
      return { name: "identity", fields: readiness.fields };
    case "terms":
      return { name: "terms", documents: readiness.documents, fields: readiness.fields ?? [] };
    case "rejected":
      return {
        name: "blocked",
        ...(readiness.reason === undefined ? {} : { reason: readiness.reason }),
      };
    case "unavailable":
      return { name: "unusable" };
    case "kyc":
      return { name: "kyc", purpose: readiness.purpose };
    case "waiting":
      return { name: "waiting" };
  }
}

function contentOf(readiness: Readiness): readonly string[] {
  switch (readiness.state) {
    case "terms":
      return [...readiness.documents.map((d) => d.code), ...(readiness.fields ?? [])];
    case "details":
      return readiness.fields;
    case "kyc":
      return [readiness.purpose];
    case "rejected":
      return [readiness.reason ?? ""];
    default:
      return [];
  }
}

/** Equal when they ask for the same screen with the same content. */
export function sameReadiness(a: Readiness, b: Readiness): boolean {
  return a.state === b.state && contentOf(a).join("\n") === contentOf(b).join("\n");
}
