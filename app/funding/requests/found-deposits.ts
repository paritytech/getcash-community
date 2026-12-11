// The daily read of finished top-ups' accounts on Asset Hub, for money sent to one after its
// top-up ended: which top-ups are read, what is asked of the chain for each, what the answers
// say each account holds, and which holdings become a top-up. The rules alone: the store does the
// reading.

import { TOKENS, type TokenSpec } from "@getsome/core";
import {
  depositTokenOf,
  directAssetName,
  MANUAL_SOURCE_IDS,
  MANUAL_SOURCES,
  type ConversionRoute,
} from "@getsome/funding";
import type { AccountOnAh } from "~~/lib/coinage-live";
import { cashToAmountInput } from "../../utils/cash";
import type { RequestRef } from "../../utils/request-index";
import { fundingAmountStatus, type FundingAmountRules } from "../selection";
import {
  burnerAddressOf,
  conversionRouteOf,
  isFinished,
  isTopUp,
  type RequestRecord,
} from "./model";

/** Finished top-ups' accounts are read at most this often. */
export const FOUND_CHECK_MS = 86_400_000;
/** The most accounts one read covers. */
export const FOUND_CHECK_LIMIT = 1_000;
/** The most of its value a holding may lose to its own size and still be converted unasked, in
 *  basis points. */
export const FOUND_MAX_LOSS_BPS = 200n;
/** One whole native: the amount its price is read for. */
export const NATIVE_UNIT = 10n ** BigInt(TOKENS.PAS.decimals);

const NATIVE = directAssetName(TOKENS.PAS);

type AssetToken = TokenSpec & { assetHubId: number };
const isAssetToken = (token: TokenSpec): token is AssetToken => token.assetHubId !== undefined;

/** The direct tokens pallet-assets holds: every one but the native. */
const STABLES = MANUAL_SOURCE_IDS.map((id): TokenSpec => MANUAL_SOURCES[id].token).filter(
  isAssetToken,
);

/** A finished top-up's account and the token the top-up was paid in. */
export interface FinishedTopUp {
  ref: RequestRef;
  address: string;
  paidIn: TokenSpec;
}

/** One pallet-assets holding to read, its token named as the deposit screen names it. */
export interface TokenRead {
  address: string;
  assetId: number;
  token: string;
}

/** A token on a finished top-up's account, named as the deposit screen names it, in its base
 *  units. */
export interface HeldToken {
  ref: RequestRef;
  address: string;
  token: string;
  amount: bigint;
}

/** The top-ups one read covers: every finished one, most recent first, up to the limit. */
export function finishedTopUps(records: readonly RequestRecord[]): FinishedTopUp[] {
  return records
    .filter(isTopUp)
    .filter(isFinished)
    .sort((a, b) => b.startedAt - a.startedAt)
    .flatMap((record) => {
      const address = burnerAddressOf(record);
      if (address === null) return [];
      return [{ ref: record.ref, address, paidIn: depositTokenOf(conversionRouteOf(record)) }];
    })
    .slice(0, FOUND_CHECK_LIMIT);
}

const readOf = (address: string, token: AssetToken): TokenRead => ({
  address,
  assetId: token.assetHubId,
  token: directAssetName(token),
});

/** Round one, beside every account's record: the holding of the stable each top-up was paid in.
 *  A top-up paid in the native has none to read. */
export const ownTokenReads = (topUps: readonly FinishedTopUp[]): TokenRead[] =>
  topUps.flatMap(({ address, paidIn }) => (isAssetToken(paidIn) ? [readOf(address, paidIn)] : []));

/** Each account's holdings by token name. A later read of the same holding replaces an earlier
 *  one. */
function holdingsByAddress(
  reads: readonly TokenRead[],
  amounts: readonly bigint[],
): Map<string, Map<string, bigint>> {
  const byAddress = new Map<string, Map<string, bigint>>();
  reads.forEach(({ address, token }, i) => {
    const holdings = byAddress.get(address) ?? new Map<string, bigint>();
    byAddress.set(address, holdings.set(token, amounts[i] ?? 0n));
  });
  return byAddress;
}

/** Round two: every stable, on each account the chain counts more tokens on than its top-up
 *  explains: more than one while it holds some of the stable it was paid in, more than none
 *  otherwise. `ownAmounts` are the answers to `ownReads`, in order. */
export function flaggedTokenReads(
  topUps: readonly FinishedTopUp[],
  accounts: readonly AccountOnAh[],
  ownReads: readonly TokenRead[],
  ownAmounts: readonly bigint[],
): TokenRead[] {
  const own = holdingsByAddress(ownReads, ownAmounts);
  return topUps.flatMap(({ address, paidIn }, i) => {
    const { sufficients, consumers } = accounts[i];
    const explained = (own.get(address)?.get(directAssetName(paidIn)) ?? 0n) > 0n ? 1 : 0;
    return sufficients + consumers > explained
      ? STABLES.map((token) => readOf(address, token))
      : [];
  });
}

/** What each account holds, one entry per token with a balance: the native from the account's
 *  record, the stables from both rounds' reads. `amounts` are the answers to `reads`, in order. */
export function heldTokens(
  topUps: readonly FinishedTopUp[],
  accounts: readonly AccountOnAh[],
  reads: readonly TokenRead[],
  amounts: readonly bigint[],
): HeldToken[] {
  const stables = holdingsByAddress(reads, amounts);
  return topUps.flatMap(({ ref, address }, i) =>
    [[NATIVE, accounts[i].free] as const, ...(stables.get(address) ?? [])]
      .filter(([, amount]) => amount > 0n)
      .map(([token, amount]) => ({ ref, address, token, amount })),
  );
}

/** A holding that becomes a top-up: one that converts by itself, or one that asks the user first
 *  because its size costs it more than `FOUND_MAX_LOSS_BPS`. */
export interface FoundDeposit {
  kind: "convert" | "ask";
  held: HeldToken;
  route: ConversionRoute;
  /** The CASH the holding delivers after its own fees, base units. */
  receive: bigint;
  /** The CASH it would deliver at the rate a hundredth of it gets, base units. `receive` on a
   *  fixed-rate route. */
  fair: bigint;
}

/** Where a CASH figure, base units, stands against the top-up bounds, as the keypad reads them. */
const boundsStatus = (cash: bigint, rules: FundingAmountRules) =>
  fundingAmountStatus(cashToAmountInput(cash, rules.decimals), rules).kind;

/** Whether a holding's rough value reaches the top-up minimum: a stable at face value, its base
 *  units being CASH's, and the native at `nativePrice`, the CASH `NATIVE_UNIT` buys. A stable
 *  needs no price. */
export function worthPricing(
  held: HeldToken,
  nativePrice: bigint | null,
  rules: FundingAmountRules,
): boolean {
  const rough =
    held.token === NATIVE ? (held.amount * (nativePrice ?? 0n)) / NATIVE_UNIT : held.amount;
  return boundsStatus(rough, rules) !== "below-minimum";
}

/** Whether what a holding delivers is within the top-up bounds, both edges included. */
export const isFind = (receive: bigint, rules: FundingAmountRules): boolean =>
  boundsStatus(receive, rules) === "valid";

/** The amounts whose pool quotes say what a holding's size costs it: all of it, and a hundredth. */
export const sizeQuoteAmounts = (amount: bigint): [bigint, bigint] => [amount, amount / 100n];

/** What becomes of a find. `quoted` is what the route's pools give for `sizeQuoteAmounts`, in
 *  order, with none of the holding's own fees taken out; null on a fixed-rate route, which loses
 *  nothing to size. The loss is how far the whole amount's rate falls short of the hundredth's.
 *  Null when a pool has no price for either amount. */
export function foundDeposit(
  held: HeldToken,
  route: ConversionRoute,
  receive: bigint,
  quoted: readonly (bigint | null)[] | null,
): FoundDeposit | null {
  if (quoted === null) return { kind: "convert", held, route, receive, fair: receive };
  const [whole, hundredth] = sizeQuoteAmounts(held.amount);
  const [wholeOut, hundredthOut] = quoted;
  if (!wholeOut || !hundredthOut) return null;
  // Each rate is out over in, cross-multiplied so that the two compare as integers.
  const wholeRate = wholeOut * hundredth;
  const fairRate = hundredthOut * whole;
  const lost = fairRate - wholeRate;
  return {
    kind: lost * 10_000n > fairRate * FOUND_MAX_LOSS_BPS ? "ask" : "convert",
    held,
    route,
    receive,
    fair: lost > 0n ? (receive * fairRate) / wholeRate : receive,
  };
}
