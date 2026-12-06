// Which screen a readiness read asks for, and the rule that a read counts only when the read
// before it was equal: Meld's checklist can show a step in a wrong state for one read.

import type { ProfileField, Readiness, TermsDocument } from "./types";

/** The screens before the order. */
export type ReadinessScreen =
  | { readonly name: "identity"; readonly fields: readonly ProfileField[] }
  | {
      readonly name: "terms";
      readonly documents: readonly TermsDocument[];
      readonly fields: readonly ProfileField[];
    }
  /** The identity check page. */
  | { readonly name: "kyc" }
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
    default:
      return { name: readiness.state };
  }
}

/** Equal when they ask for the same screen with the same content. */
export function sameReadiness(a: Readiness, b: Readiness): boolean {
  if (a.state !== b.state) return false;
  const content = (r: Readiness) =>
    r.state === "terms"
      ? [...r.documents.map((d) => d.code), ...(r.fields ?? [])]
      : r.state === "details"
        ? r.fields
        : r.state === "rejected"
          ? [r.reason ?? ""]
          : [];
  return content(a).join("\n") === content(b).join("\n");
}
