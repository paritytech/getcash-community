// What the journey says about a failed withdrawal, from the failure's kind rather than the
// worker's own words. A sale's rail endings have words of their own.

import type { WithdrawalFailure, WithdrawalRecord } from "../funding/requests/model";

/** The provider's endings on a sale once it was paid, as the design words them. */
function saleRailFailureText(failure: WithdrawalFailure): string | undefined {
  if (failure.step !== "send") return undefined;
  switch (failure.kind) {
    case "deposit-rejected":
    case "unknown":
      return "The provider couldn't complete your payout.";
    default:
      return undefined;
  }
}

export function withdrawalFailureText(
  failure: WithdrawalFailure,
  route: WithdrawalRecord["route"] = "crypto",
): string {
  if (route !== "crypto") {
    const text = saleRailFailureText(failure);
    if (text !== undefined) return text;
  }
  switch (failure.kind) {
    case "payment-failed":
      return failure.message || "The payment from your balance did not go through.";
    case "expired":
      return "This withdrawal expired because the payment never arrived.";
    case "rejected":
      return "The network refused the transaction. You can try again.";
    case "timeout":
      return "The conversion is taking longer than expected. You can try again.";
    case "held":
      return "CASH can't be redeemed right now. Your funds are safe; you can try again or sell on the pool.";
    case "deposit-rejected":
      return "The provider did not accept the funds.";
    case "unfundable":
      // Before the purse was asked, nothing left the balance; after, the key's funds go home.
      if (failure.step === "payment") {
        return "The price moved too far while you verified. Nothing was taken from your balance.";
      }
      return route === "crypto"
        ? "The price moved too far to send at least what you confirmed, so nothing was sent. Your funds are coming back to your balance."
        : "The price moved too far after your payment, so nothing was sent to the provider. Your funds are coming back to your balance.";
    case "unresolved":
      return "We could not confirm the payment to the provider.";
    case "sale-ended":
      return `${failure.message || "The provider ended the sale."} Nothing was taken from your balance.`;
    case "sale-expired":
      return "This sale expired before it was completed. Nothing was taken from your balance.";
    case "sale-mismatch":
      return "The provider changed the terms of the sale, so nothing was sent.";
    case "sale-closed":
      return "The sale could not be completed, so nothing was sent to the provider. Your funds are coming back to your balance.";
    case "unknown":
      return failure.message || "Something went wrong with this withdrawal.";
  }
}
