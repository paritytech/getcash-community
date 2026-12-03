// A top-up that holds its deposit while the pool's price no longer covers the amount asked. The
// worker keeps trying and converts once the price is back; the timeline says so after a minute,
// and after ten the wait is the buyer's to decide.

import { priceWaitSinceOf, type TopUpRecord } from "../requests/model";
import { polkadotMilestones } from "./polkadot";

const MINUTE = 60_000;

/** How long after Received the timeline says the price moved. */
const PRICE_MOVED_AFTER_MS = MINUTE;
/** How long after Received the buyer is offered a choice. */
const PRICE_CHOICE_AFTER_MS = 10 * MINUTE;

/** Where a top-up is in its wait on the price: nothing said yet, the worker trying to match the
 *  quote, or the buyer's choice. */
export type PriceWaitStage = "quiet" | "trying" | "choosing";

/** Where a top-up is in its wait on the price, absent while it is not waiting. Counted from
 *  Received and not from the worker's stamp, which the worker can renew during one wait. */
export function priceWaitStage(record: TopUpRecord, now: number): PriceWaitStage | undefined {
  const since = priceWaitSinceOf(record);
  if (since === undefined) return undefined;
  const waited = now - (polkadotMilestones(record).received?.at ?? since);
  if (waited < PRICE_MOVED_AFTER_MS) return "quiet";
  return waited < PRICE_CHOICE_AFTER_MS ? "trying" : "choosing";
}
