// A failed top-up as the journey words it: the text under the timeline, the action, and the
// failure details rows.

import type { TopUpRecord } from "../requests/model";

/** Where the money to get back is: on the top-up's own account. */
export type GetBackFrom = "deposit-account";

export type FailureAction =
  | { readonly kind: "start-over" }
  /** Runs the Polkadot part again with the same funds. */
  | { readonly kind: "try-again" }
  | { readonly kind: "get-back"; readonly source: string; readonly from: GetBackFrom }
  | { readonly kind: "close" };

export type GetBackAction = Extract<FailureAction, { kind: "get-back" }>;

/** The failure details rows, each absent when the record has no value for it. */
export interface FailureDetails {
  readonly provider?: string;
  readonly reason?: string;
  /** A raw identifier: the provider's reference for the payment. */
  readonly reference?: string;
}

/** What the part of the timeline that failed says about it. */
export interface PartFailure {
  readonly text: string;
  readonly action: FailureAction;
  /** The other way on, quiet under the action. */
  readonly fallback?: GetBackAction;
}

export interface TimelineFailure extends PartFailure {
  readonly details: FailureDetails;
}

export const START_OVER: FailureAction = { kind: "start-over" };
export const TRY_AGAIN: FailureAction = { kind: "try-again" };
export const CLOSE: FailureAction = { kind: "close" };

/** The guide to what the buyer sent, on the top-up's own account: the token that arrived, when
 *  it is not the one asked for. */
export const depositBack = (record: TopUpRecord): GetBackAction => ({
  kind: "get-back",
  source: record.depositMismatch?.asset ?? record.asset,
  from: "deposit-account",
});

/** The ending's own code, as core or the rail kept it. */
export const failureCode = (record: TopUpRecord): string | undefined =>
  record.failure?.code ?? record.rail.failure?.code;

/** The deposit window closed: the clock, the worker or the rail ended the top-up unpaid. */
export const expiredEnding = (record: TopUpRecord): boolean =>
  record.status.kind === "expired" ||
  record.failure?.kind === "expired" ||
  record.failure?.kind === "stale";

/** The wording of an expired crypto top-up, from before the timeline. */
export const CRYPTO_EXPIRED_TEXT = "This top-up expired because no funds arrived in time.";
