// How a top-up's ending is named on the journey, and the amount its header shows.

import type { FailureKind } from "@getsome/core";
import { cashAmount, fmtCash, fmtCashToCents, toCashBase } from "../utils/cash";
import { DEPOSIT_EXPIRED_REASON } from "./requests/model";
import type { FundingRoute } from "./selection";

/** Whether the top-up ended because nothing arrived in time. An expired top-up was never paid, so
 *  it keeps no quote rows. */
export function isExpiredEnding(
  kind: FailureKind | undefined,
  fundingError: string | null,
): boolean {
  return kind === "expired" || kind === "stale" || fundingError === DEPOSIT_EXPIRED_REASON;
}

/** How a top-up ended, for the journey's header. */
export type JourneyEnding = "success" | "failure";

/** The figures the journey's header chooses from, formatted. */
export interface HeaderAmounts {
  /** What the buyer asked for. */
  readonly asked: string;
  /** What the Host credited, once the top-up ended with a credit. */
  readonly credited?: string;
  /** A claim that revises what was asked, as `claimRevision` rules. A bank transfer can take days,
   *  so the header shows it before the end. */
  readonly revised?: string | null;
}

/** The journey's header amount: what the buyer asked for until the top-up ends, then what the Host
 *  credited, with a plus on success. */
export function headerAmount(
  ending: JourneyEnding | null,
  { asked, credited, revised }: HeaderAmounts,
): { sign: "" | "+"; amount: string } {
  const owed = revised ?? asked;
  if (ending === null) return { sign: "", amount: owed };
  return { sign: ending === "success" ? "+" : "", amount: credited ?? owed };
}

/**
 * The claim, when it revises what was asked: the figure the header takes and the band's sentence
 * on it. A bank transfer's claim does whenever the two differ. A crypto top-up's does only above
 * the ask: a claim under it is a short landing, or a later attempt taking the rest of a partly
 * credited top-up, and neither is a better price. A card's never does.
 */
export function claimRevision(
  route: FundingRoute,
  asked: string,
  claimed: bigint | null,
): { amount: string; notice: string } | null {
  const askedBase = toCashBase(asked);
  if (claimed === null || askedBase === null) return null;
  if (route === "bank" && claimed !== askedBase) {
    const amount = fmtCash(claimed);
    return {
      amount,
      notice: `Rates changed while your money was on its way. You'll get ${cashAmount(amount)} instead of ${cashAmount(asked)}`,
    };
  }
  if (route === "crypto" && claimed > askedBase) {
    const amount = fmtCashToCents(claimed);
    return { amount, notice: `Better price than quoted. You'll get ${cashAmount(amount)}.` };
  }
  return null;
}
