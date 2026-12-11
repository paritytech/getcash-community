// The daily read of finished top-ups' accounts on Asset Hub, for money sent to one after its
// top-up ended: which top-ups are read, what is asked of the chain for each, what the answers
// say each account holds, which holdings become a top-up, and the top-up each becomes. The rules
// alone: the store does the reading and the writing.

import { TOKENS, type TokenSpec } from "@getsome/core";
import {
  depositTokenOf,
  directAssetName,
  MANUAL_SOURCE_IDS,
  MANUAL_SOURCES,
  type ConversionRoute,
  type DepositValue,
} from "@getsome/funding";
import { CASH_DECIMALS } from "@getsome/people";
import type { AccountOnAh } from "~~/lib/coinage-live";
import { POLKADOT_CHAIN } from "~~/lib/config";
import { cashToAmountInput, fmtCash } from "../../utils/cash";
import { requestRefOf, type RequestRef } from "../../utils/request-index";
import { formatFundingAmount, fundingAmountStatus, type FundingAmountRules } from "../selection";
import {
  burnerAddressOf,
  continuedHandoff,
  conversionRouteOf,
  effectiveSourceId,
  isFinished,
  isFoundDeposit,
  isTopUp,
  pausedOnPrice,
  type RequestRecord,
  type TopUpRecord,
  type WorkerHandoffPayload,
} from "./model";

/** What a found deposit is called wherever a top-up's route is named. */
export const FOUND_DEPOSIT_LABEL = "Found deposit";

/** Finished top-ups' accounts are read at most this often. */
export const FOUND_CHECK_MS = 86_400_000;
/** The most accounts one read covers. */
export const FOUND_CHECK_LIMIT = 1_000;
/** The most of its value a holding may lose to its own size and still be converted unasked, in
 *  basis points. */
export const FOUND_MAX_LOSS_BPS = 100n;
/** One whole native: the amount its price is read for. */
export const NATIVE_UNIT = 10n ** BigInt(TOKENS.PAS.decimals);

const NATIVE = directAssetName(TOKENS.PAS);
/** A hundredth of a CASH, base units. */
const CENT = 10n ** BigInt(CASH_DECIMALS - 2);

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

/** The account a request runs on, whatever its round: its source and its trade number. */
const accountOf = (ref: RequestRef): string => `${effectiveSourceId(ref)}#${ref.tradeN}`;

/** Whether two requests run on the same account. */
export const onSameAccount = (a: RequestRef, b: RequestRef): boolean =>
  accountOf(a) === accountOf(b);

/** The top-ups one read covers: the first top-up of every account, once finished, most recent
 *  first, up to the limit. An account is read once, under that top-up, and not at all while a
 *  found deposit on it is still open. */
export function finishedTopUps(records: readonly RequestRecord[]): FinishedTopUp[] {
  const topUps = records.filter(isTopUp);
  const open = new Set(
    topUps
      .filter((record) => isFoundDeposit(record.ref) && !isFinished(record))
      .map((record) => accountOf(record.ref)),
  );
  return topUps
    .filter(
      (record) =>
        !isFoundDeposit(record.ref) && isFinished(record) && !open.has(accountOf(record.ref)),
    )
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
  /** What the holding is worth now: the CASH it delivers after its own fees, and the figures its
   *  conversion is gated on. */
  value: DepositValue;
  /** The CASH it would deliver at the rate a hundredth of it gets, base units. What it delivers
   *  on a fixed-rate route. */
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
  value: DepositValue,
  quoted: readonly (bigint | null)[] | null,
): FoundDeposit | null {
  const { receive } = value;
  if (quoted === null) return { kind: "convert", held, route, value, fair: receive };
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
    value,
    fair: lost > 0n ? (receive * fairRate) / wholeRate : receive,
  };
}

/**
 * The claim and fee-payment ids one request on an account may use, counted from its round times
 * this. The worker derives a claim's id from the account's key and a counter that starts at the
 * hand-off's offset, and the page derives a trapped top-up's fee payment the same way; a top-up
 * uses three claim ids by itself, and one more of either kind each time the user tries again, so
 * no request reaches the next one's.
 */
export const CLAIM_IDS_PER_ROUND = 1_000_000;

/** The highest offset the worker takes on a hand-off. */
const MAX_CLAIM_ID_OFFSET = 2 ** 31;

/** Where a request's claim and fee-payment ids start: at none for an account's first top-up. */
export const claimIdOffsetOf = (ref: RequestRef): number => (ref.round ?? 0) * CLAIM_IDS_PER_ROUND;

/** The found deposit a find on `first`'s account becomes: the round after the highest any of
 *  `taken`, the requests and worker jobs known on any account, has there. A round is never used
 *  twice, since the worker keeps the terms of a job it has seen. Null once the account has no
 *  round left whose ids the worker takes. */
export function nextFoundDeposit(
  first: RequestRef,
  taken: readonly RequestRef[],
): RequestRef | null {
  const rounds = taken.filter((ref) => onSameAccount(ref, first)).map((ref) => ref.round ?? 0);
  const next = requestRefOf(first.sourceId, first.tradeN, Math.max(0, ...rounds) + 1);
  return claimIdOffsetOf(next) > MAX_CLAIM_ID_OFFSET ? null : next;
}

/** The hand-off a found deposit converts with, its deposit window still the first top-up's:
 *  that top-up's own, for the account's key and chains, with the route and the figures of what
 *  was found, claim ids of its own, and no hold of the claim to the target, so that it takes
 *  every whole cent on the account. A find that asks first is asked for its fair value, cut to
 *  the cent: the pool gives less, so the worker holds the deposit on the price and converts
 *  nothing until the buyer continues with what it buys. */
export function foundDepositHandoff(
  find: FoundDeposit,
  first: WorkerHandoffPayload,
  ref: RequestRef,
): WorkerHandoffPayload {
  const { exactClaim: _exact, ...own } = first;
  const receive = find.kind === "ask" ? find.fair - (find.fair % CENT) : find.value.receive;
  return {
    ...continuedHandoff(own, find.route, { ...find.value, receive }),
    claimIdOffset: claimIdOffsetOf(ref),
  };
}

/** A found deposit's source as its record names it: the direct network, and the token its route
 *  converts. */
export const foundDepositSource = (route: ConversionRoute): { chain: string; asset: string } => ({
  chain: POLKADOT_CHAIN.chain,
  asset: directAssetName(depositTokenOf(route)),
});

/** The record a found deposit starts from, waiting for a deposit that is already there: the
 *  account's reading moves it on. A direct deposit of the token found, asked for the CASH
 *  `handoff` asks the worker for, under its deposit window. */
export function foundDepositRecord(
  find: FoundDeposit,
  ref: RequestRef,
  handoff: WorkerHandoffPayload,
  now: number,
): TopUpRecord {
  const { address, amount, token } = find.held;
  const formatted = formatFundingAmount(amount, depositTokenOf(find.route).decimals);
  return {
    schema: 2,
    kind: "top-up",
    ref,
    rev: 0,
    updatedAt: now,
    amountHuman: fmtCash(BigInt(handoff.settleAmount)),
    ...foundDepositSource(find.route),
    sourceAmount: formatted,
    sourceSymbol: token,
    startedAt: now,
    depositAddress: address,
    tradeN: ref.tradeN,
    sourceId: effectiveSourceId(ref),
    route: "crypto",
    deposit: {
      address,
      amount: amount.toString(),
      formatted,
      assetSymbol: token,
      expiresAt: handoff.depositExpiresAt,
    },
    deadline: { depositExpiresAt: handoff.depositExpiresAt, source: "route" },
    handoff,
    conversion: find.route,
    ...(find.kind === "ask" ? { asksFirst: true } : {}),
    status: { kind: "awaiting-deposit" },
    rail: { provider: "manual", status: "waiting", stage: "waiting", updatedAt: now },
    witnesses: {},
  };
}

/** The buyer asked for the deposit back: the worker stopped its wait on the price for them, and
 *  the top-up stands paused since. Not once its account was read empty, which ends it as
 *  expired. */
function askedBack(record: TopUpRecord): boolean {
  const { worker } = record.witnesses;
  return worker?.known === true && worker.failure === "cancelled" && pausedOnPrice(record);
}

/** A found deposit that ended with its money still on the account, as its record tells it: no
 *  conversion was ever prepared for it, so nothing was claimed or trapped either. Not one the
 *  buyer asked back: it is kept, so that its account is not read and the same money not found
 *  again, until the account is known empty. */
export const endedUnsent = (record: TopUpRecord): boolean =>
  isFoundDeposit(record.ref) &&
  (record.status.kind === "failed" ||
    record.status.kind === "expired" ||
    record.status.kind === "cancelled") &&
  record.conversionPreparedAt === undefined &&
  record.converted === undefined &&
  record.claimRegisteredAt === undefined &&
  record.recovery === undefined &&
  !askedBack(record);
