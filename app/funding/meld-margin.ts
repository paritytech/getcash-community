// How tightly a card or bank top-up's price is searched, by the route its deposit converts on.

import type { ConversionRoute } from "@getsome/funding";

const POOL_MARGIN_PCT = 0.1;
const EXACT_MARGIN_PCT = 0.5;

/** How far over its target the price search of a top-up on `route` aims, percent. A pool deposit
 *  is already sized with price headroom; any other is asked exact, so the margin is its only
 *  spare. */
export function meldSolveMarginPct(route: ConversionRoute): number {
  return route.tier === "pool" ? POOL_MARGIN_PCT : EXACT_MARGIN_PCT;
}
