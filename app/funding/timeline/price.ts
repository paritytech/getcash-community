// A top-up that holds its deposit while the pool's price no longer covers the amount asked. The
// worker keeps trying and converts once the price is back; the timeline says so after a minute,
// and after ten the wait is the buyer's to decide. A found deposit that asks first never had a
// price that covered it: its wait is the buyer's to decide from the start.

import { cashAmount, fmtCashToCents, toCashBase } from "../../utils/cash";
import { isDirectDeposit, priceWaitSinceOf, type TopUpRecord } from "../requests/model";
import type { GetBackAction } from "./failure";
import { LARGE_DEPOSIT, polkadotMilestones } from "./polkadot";
import { delay, type TimelineMessage } from "./route";

const MINUTE = 60_000;

/** How long after Received the timeline says the price moved. */
const PRICE_MOVED_AFTER_MS = MINUTE;
/** How long after Received the buyer is offered a choice. */
const PRICE_CHOICE_AFTER_MS = 10 * MINUTE;

/** Where a top-up is in its wait on the price: nothing said yet, the worker trying to match the
 *  quote, or the buyer's choice. */
export type PriceWaitStage = "quiet" | "trying" | "choosing";

/** Where a top-up is in its wait on the price, absent while it is not waiting. Counted from
 *  Received and not from the worker's stamp, which the worker can renew during one wait. A
 *  found deposit that asks first is the buyer's choice at once: waiting makes no pool deeper. */
export function priceWaitStage(record: TopUpRecord, now: number): PriceWaitStage | undefined {
  const since = priceWaitSinceOf(record);
  if (since === undefined) return undefined;
  if (record.asksFirst) return "choosing";
  const waited = now - (polkadotMilestones(record).received?.at ?? since);
  if (waited < PRICE_MOVED_AFTER_MS) return "quiet";
  return waited < PRICE_CHOICE_AFTER_MS ? "trying" : "choosing";
}

/** What a top-up's own account holds, as the deposit screen writes it, and the CASH it converts
 *  to now, in base units. */
export interface HeldDeposit {
  readonly amount: string;
  readonly symbol: string;
  readonly buys: bigint;
}

/** A way on from a deposit the price no longer covers: the top-up for the CASH it buys now, as
 *  copy writes it, or the deposit back from the top-up's own account. */
export type PriceAction = { readonly kind: "continue"; readonly cash: string } | GetBackAction;

export interface PricePrompt {
  readonly message: TimelineMessage;
  readonly detail: string;
  /** The first is the main one. */
  readonly actions: readonly PriceAction[];
}

/** What the journey says and offers once a direct deposit's wait on the price is the buyer's to
 *  decide. Absent until the deposit is priced, and while what it buys covers the amount asked:
 *  the worker converts that by itself. */
export function pricePrompt(
  record: TopUpRecord,
  held: HeldDeposit | null,
): PricePrompt | undefined {
  if (held === null || !isDirectDeposit(record)) return undefined;
  const asked = toCashBase(record.amountHuman);
  if (asked === null || held.buys >= asked) return undefined;
  const cash = cashAmount(fmtCashToCents(held.buys));
  const why = record.asksFirst ? LARGE_DEPOSIT : "The price moved.";
  return {
    message: delay(`${why} Your ${held.amount} ${held.symbol} buys ${cash} now.`),
    detail: record.asksFirst
      ? "You can continue or get it back."
      : "Still trying. You can wait or continue.",
    actions: [
      { kind: "continue", cash },
      { kind: "get-back", source: held.symbol, from: "deposit-account" },
    ],
  };
}
