// Maps the adapter's funding lifecycle onto core's SwapProgress vocabulary. This reports the fiat
// payment's progress; the funding pipeline confirms the native-token arrival on the burner.

import type { FailureKind, SwapStatusResult } from "@getsome/core";
import type { MeldClientLike, MeldStatusResult } from "./client";

/** Delivered. The adapter saw a settled transaction filed under this request. */
const SETTLED = "settled";

/** Underway: a transaction exists against this request but has not concluded. */
const TRANSACTION_SEEN = "transaction_seen";

/** A Meld status view: core's normalized status, the transient delay marker, and when the
 *  provider sent the buyer back, which says nothing about a payment. */
export type MeldStatusView = SwapStatusResult & { delayed?: boolean; buyerReturnedAt?: number };

/**
 * An underway transaction, refined by the provider's own status.
 *
 * - `SETTLING`: the provider approved the payment and is sending the crypto.
 * - `ERROR`: a temporary error that the provider may retry. A delay, not an ending: a payment that
 *   stays stuck concludes through one of the terminal states.
 */
function underway(providerStatus: string | undefined): MeldStatusView {
  switch (providerStatus?.trim().toUpperCase()) {
    case "SETTLING":
      return { status: "sending", raw: TRANSACTION_SEEN };
    case "ERROR":
      return { status: "receiving", delayed: true, raw: TRANSACTION_SEEN };
    default:
      return { status: "receiving", raw: TRANSACTION_SEEN };
  }
}

/**
 * Terminal with the money returned (Meld's REFUNDED: the charge was captured, then sent back to
 * the card). Unlike `failed`, money moved, so the message says so — with the charged amount when
 * the adapter reports the request's terms.
 */
const REFUNDED = "refunded";

function refundedMessage(sourceAmount?: string, fiat?: string): string {
  const returned = sourceAmount && fiat ? `Your ${sourceAmount} ${fiat}` : "Your money";
  return `Your top-up didn't go through. ${returned} has been returned to your card.`;
}

/**
 * Terminal failures, each with its own message.
 *
 * - `failed`: the payment failed.
 * - `expired`: nobody paid inside the window.
 * - `refused`: declined before any payment was possible.
 * - `declined`: the bank refused the card during payment.
 * - `unobserved`: the adapter could not tell whether a payment happened.
 */
const FAILURES: Readonly<Record<string, { message: string; kind: FailureKind }>> = Object.freeze({
  failed: {
    message: "Top-up didn't go through. No money was taken.",
    kind: "deposit-rejected",
  },
  expired: {
    message: "The payment window closed before the payment arrived.",
    kind: "expired",
  },
  refused: { message: "The payment was declined before it started.", kind: "deposit-rejected" },
  // The bank refused the card mid-payment (Meld's DECLINED) — distinct from `refused`, which is
  // the adapter turning the request away before any payment was possible.
  declined: {
    message: "Your bank declined the payment. Check your card details or try another card.",
    kind: "deposit-rejected",
  },
  unobserved: {
    message:
      "We can't confirm your payment with the provider. Check your card statement before you pay again.",
    kind: "unknown",
  },
});

/**
 * The provider endings the buyer must be told apart, keyed on the provider's own status.
 *
 * The adapter's lifecycle has no `refunded` and no `declined`: its rail maps
 * FAILED / DECLINED / CANCELLED / REFUNDED all onto `failed` and lets the provider's own string
 * ride along in `providerStatus` (see the adapter's `meld/rail.ts`). So the coarse status says
 * only that the payment ended, and this says how — which is the difference between "your money
 * came back", "your bank said no", and "nothing was taken".
 *
 * An ending not listed here keeps the coarse status's own wording, so a provider string we have
 * never seen is never guessed at.
 */
function providerEnding(
  providerStatus: string | undefined,
  sourceAmount?: string,
  fiat?: string,
): { code: string; message: string } | null {
  switch (providerStatus?.trim().toUpperCase()) {
    case "REFUNDED":
      return { code: REFUNDED, message: refundedMessage(sourceAmount, fiat) };
    case "DECLINED":
      return { code: "declined", message: FAILURES.declined!.message };
    // The buyer's own doing, or the provider's window closing on them. No money moved, so it reads
    // as the plain failure does rather than inventing a sentence for it.
    case "CANCELLED":
    case "CANCELED":
      return { code: "cancelled", message: FAILURES.failed!.message };
    default:
      return null;
  }
}

/** A funding request's status, normalized. Early states stay 'waiting'. */
function viewOf({ status, providerStatus, sourceAmount, fiat }: MeldStatusResult): MeldStatusView {
  if (status === SETTLED) return { status: "complete", raw: status };
  if (status === TRANSACTION_SEEN) return underway(providerStatus);
  // Kept for an adapter whose lifecycle grows the state itself; today the refund arrives as
  // `failed` with a REFUNDED provider status, handled below.
  if (status === REFUNDED) {
    return {
      status: "failed",
      depositFailure: {
        reason: { code: status, message: refundedMessage(sourceAmount, fiat) },
        kind: "deposit-rejected",
      },
      raw: status,
    };
  }
  const failure = FAILURES[status];
  if (failure !== undefined) {
    // Only `failed` collapses a provider ending; the adapter's own endings keep their wording.
    const ending = status === "failed" ? providerEnding(providerStatus, sourceAmount, fiat) : null;
    const reason = ending ?? { code: status, message: failure.message };
    // The kind travels with the message; core's default kind is `deposit-rejected`.
    return {
      status: "failed",
      depositFailure: { reason, kind: failure.kind },
      // The provider's string is the more specific of the two, and the store reads `raw` to tell
      // one ending from another.
      raw: providerStatus ?? status,
    };
  }
  // `created`, `session_opened`, and any state added later.
  return { status: "waiting", raw: status };
}

/** Fetch and normalize a funding request's status. */
export async function getMeldStatus(
  client: MeldClientLike,
  fundingRequestId: string,
): Promise<MeldStatusView> {
  const found = await client.getStatus(fundingRequestId);
  const view = viewOf(found);
  return found.buyerReturnedAt === undefined
    ? view
    : { ...view, buyerReturnedAt: found.buyerReturnedAt };
}
