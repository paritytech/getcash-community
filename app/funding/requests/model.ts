// The request record: the one shape a request is stored and reasoned about in, the observations
// that move it, and the constants the store and the reducer share.

import type {
  FailureKind,
  FailureStep,
  MeldAssetId,
  PaymentPhase,
  PaymentState,
  SwapProgress,
  SwapStatusResult,
} from "@getsome/core";
import {
  DIRECT_SLIPPAGE_PCT,
  recordedRoute,
  type ConversionRoute,
  type DepositValue,
  type FundingStep,
  type RecoveryToken,
  type Stable,
} from "@getsome/funding";
import type { WithdrawStep } from "@getsome/withdraw";
import type { RequestRef } from "../../utils/request-index";
import { CRYPTO_SOURCE_ID, isDirectSourceId, isMeldSourceId, meldMethodFor } from "../source-ids";

/** Trailing debounce per key for non-critical host writes. */
export const COALESCE_MS = 250;
/** A non-terminal record's confirmation decays after this. */
export const CONFIRMED_TTL_MS = 60_000;
/** Hidden longer than this resets the session epoch on return. */
export const HIDDEN_RESET_MS = 5_000;
/** Worker job blob poll while visible and any record is at rank 0–3. */
export const JOB_POLL_MS = 2_000;
/** The same poll while a top-up's claim is in flight and the host's word on it is due. */
export const JOB_POLL_CLAIMING_MS = 1_000;
/** A deposit watch that failed is tried again after this, doubled for each failure in a row. */
export const DEPOSIT_WATCH_RETRY_MS = 2_000;
/** The longest wait before a failed deposit watch is tried again. */
export const DEPOSIT_WATCH_RETRY_MAX_MS = 30_000;
/** Foreground Meld status poll. */
export const MELD_POLL_MS = 3_000;
/** The Meld poll's ceiling while its reads keep failing; the delay doubles up to it. */
export const MELD_POLL_MAX_MS = 30_000;
/** Foreground host payment status poll, while a withdrawal awaits its payment. */
export const PAYMENT_POLL_MS = 3_000;
/** A job whose `lastTickAt` is older than this counts as stale. */
export const WORKER_STALE_MS = 30_000;
/** Wait for the worker heartbeat before a hand-off. */
export const WORKER_READY_MS = 20_000;
/** Settled records kept in the mirror, most recent first. */
export const MIRROR_SETTLED_LIMIT = 50;
/** Bound on the reads a cancel performs before acting. */
export const CANCEL_CONFIRM_MS = 8_000;
/** A cancelled record is reaped after its watch window plus this grace. */
export const TOMBSTONE_GRACE_MS = 86_400_000;
/**
 * How long a request whose payment has not been seen is still worth asking the rail about.
 *
 * Not the pay page's own expiry: that says when the buyer can no longer *start* paying, which is
 * no evidence about whether they already did — reading it as the deadline concludes "nothing
 * arrived" over a buyer whose transfer is still in the post. A bank transfer settles in up to a
 * day, and one started on a Friday lands on Monday.
 *
 * Three days matches the adapter's own `worker.session_max_age_ms`, which keeps watching for that
 * long and holds the verdict; with the tombstone grace on top, this record outlives that watch, so
 * the adapter's answer always has somewhere to land.
 */
export const PAYMENT_WATCH_MS = 72 * 3_600_000;
/** Route fallback when the rail gives no deposit expiry. */
export const DEFAULT_DEPOSIT_WINDOW_MS = 86_400_000;
/** A probed-empty gap number is re-read at most this often. */
export const PROBED_RECHECK_MS = 86_400_000;
/** A chain-provisional deposit-seen may revert after this. */
export const PROVISIONAL_REVERT_MS = 600_000;
/** How long after the app last read the deposit on its account a worker read that finds the
 *  account empty takes back a sighting the worker never counted: past any lag between their views
 *  of the best block. */
export const SIGHTING_DROPPED_AFTER_MS = 60_000;
/** Failure reason for a request whose deposit window lapsed. */
export const DEPOSIT_EXPIRED_REASON = "Channel expired";
/** The worker holds a request after the PSM refused the mint three times: the deposit stays on
 *  the request's own address and a retry re-runs the mint. */
export const FUNDING_HELD_REASON =
  "CASH can't be minted right now. Your funds are safe at this request's deposit address; try again later.";
/** A direct deposit's wait on the pool's price stopped, by the buyer or with the deposit window: the
 *  deposit stays on the request's own address and a retry goes on waiting. */
export const FUNDING_PAUSED_REASON = "This top-up is paused.";
/** Window for the purse's payment to reach a withdrawal's key before the request expires. */
export const PAYMENT_WINDOW_MS = 1_800_000;
/** How long a fiat sale waits for its purse to be asked, through the seller's KYC and after the
 *  provider names its deposit address, when the adapter names no expiry of its own. The payment
 *  window starts when the purse is asked. */
export const SALE_WINDOW_MS = 86_400_000;
/** How long after its purse is asked a fiat sale's key may still pay the provider. Meld names no
 *  expiry for a SELL order, so the sale carries its own on the channel: past it the worker sends
 *  the key home rather than pay an order the provider may have dropped. */
export const SALE_PAY_WINDOW_MS = 3_600_000;
/** Failure reason for a withdrawal whose payment never reached its key. */
export const PAYMENT_EXPIRED_REASON = "Payment not received";

export type RequestKey = string;
export type Kind = "top-up" | "withdrawal";
/** How much a row's status can be trusted right now: confirmed by a read in this session and
 *  still within its TTL, waiting on a running reconcile, or the cache as it was left. */
export type Freshness = "confirmed" | "reconciling" | "cached";
/** The pipeline's steps between the deposit and the claim, derived from `FundingStep`: `swap` is
 *  the one program that swaps and sends together, `await-arrival` waits for the CASH sent to be
 *  credited on People. */
export type ConvertingStep = Exclude<FundingStep, "await-native" | "done">;
export type DepositSeenVia = "worker" | "chain" | "rail" | "core" | "pre-cancel";
/** A sighting of the money on the burner itself; core and the rail only relay the provider's. */
export const seenOnBurner = (via: DepositSeenVia): boolean => via !== "core" && via !== "rail";
/** The worker's claim as it moves: sized, registered with the host, claiming, claimed. */
export type WorkerClaimPhase = "sizing" | "registering" | "claiming" | "claimed";

/** The converting steps in pipeline order. The `satisfies` fails to compile when `FundingStep`
 *  gains or loses a step, so the order can never drift from the type. */
export const CONVERTING_STEP_ORDER = { swap: 0, "await-arrival": 1 } satisfies Record<
  ConvertingStep,
  number
>;

export const isConvertingStep = (step: string): step is ConvertingStep =>
  Object.hasOwn(CONVERTING_STEP_ORDER, step);

/** Where a recovery stands: the burner waits for the claim's fee, or the claim is on its way. */
export type RecoveryStep = "funding" | "claiming";

export type RequestStatus =
  | { kind: "awaiting-deposit" }
  | {
      kind: "deposit-seen";
      at: number;
      assurance: "provisional" | "finalized";
      via: DepositSeenVia;
    }
  | { kind: "converting"; at: number; step: ConvertingStep }
  /** The Cash is in People's trap, keyed to the top-up's own account, and the worker claims it
   *  back once that account holds the claim's fee. */
  | { kind: "recovering"; at: number; step: RecoveryStep }
  | { kind: "claiming"; at: number }
  | { kind: "settled"; at: number }
  | { kind: "failed"; at: number; recoverable: boolean }
  | { kind: "expired"; at: number }
  | { kind: "cancelled"; at: number };

export interface RailState {
  provider: "meld" | "manual";
  status: SwapProgress | "failed";
  stage: "waiting" | "received" | "processing" | "delivered" | "failed";
  delayed?: boolean;
  /** The provider's own code for the ending (`refunded`, `declined`, `unobserved`, …), when it
   *  reported one. */
  failure?: { kind: FailureKind; message: string; code?: string };
  updatedAt: number;
}

export interface RequestFailure {
  kind: FailureKind;
  step: FailureStep;
  message: string;
  recoverable: boolean;
  /** The rail's own code for the ending, when it named one. */
  code?: string;
}

/** A direct deposit that is not the one asked: less of the picked token, or a balance in another
 *  of the direct tokens. `asset` is the token's symbol as the deposit screen names it and
 *  `amount` its base units. */
export interface DepositMismatchState {
  kind: "short" | "token";
  asset: string;
  amount: string;
  at: number;
}

/** What a request becomes when the buyer continues with the deposit on its account, a
 *  mismatched one or one the price no longer covers: the CASH it converts to, the token and
 *  amount on the account as its new deposit, and the route and hand-off that convert it. */
export interface AcceptedDepositTerms {
  amountHuman: string;
  asset: string;
  deposit: { amount: string; formatted: string; assetSymbol: string };
  conversion: ConversionRoute;
  handoff: WorkerHandoffPayload;
}

/** A balance in one of the direct tokens the request did not pick, as the deposit watch reads
 *  it. */
export interface StrayDeposit {
  asset: string;
  amount: string;
}

/** The object `runFundingViaWorker` sends today, verbatim. */
export interface WorkerHandoffPayload {
  label: string;
  burnerAddress: string;
  depositExpiresAt: number;
  settleAmount: string;
  underlyingAssetId: number;
  peopleParaId: number;
  assetHubGenesis: string;
  peopleGenesis: string;
  remoteFeeBuffer: string;
  /** Native pool tier only; "0" on the stable tiers, which price their own fees live. */
  keepNativeForFees: string;
  /** Native pool tier only: what the ask carries on top for a burner the chain keeps open. The
   *  worker's gate does not count it, so the page takes it back out of the ask to find that gate.
   *  Absent when nothing was added, as on a payload from before it was recorded. */
  keepAliveNative?: string;
  /** Native pool tier only: what rounding the ask up to its second decimal added to it. The
   *  worker's gate does not count it either, so the page takes it back out with
   *  `keepAliveNative`. Absent when nothing was added, as on a payload from before it was
   *  recorded. */
  askRoundingNative?: string;
  /** A direct deposit only: the worker claims exactly `settleAmount` when the CASH that lands is
   *  less than two cents over it, and every whole cent otherwise. Absent on any other top-up and
   *  on a payload from before it was recorded, whose claims take every whole cent. */
  exactClaim?: true;
  /** The conversion tier decided at quote time and frozen here; the worker consumes it and never
   *  re-decides. A payload from before tiers were recorded is a pool one. */
  tier: ConversionRoute["tier"];
  /** The stable the buyer deposits: the PSM's external on the psm tier, the stable a pool job is
   *  fed with, absent for a native deposit. `feeRate` is the psm tier's, the Permill read at
   *  quote time that the call's `max_fee` repeats. */
  external?: Stable;
  feeRate?: number;
  /** With a stable tier: the stable the buyer was asked to deposit, as the quote sized it. The
   *  worker's gate checks for this rather than re-pricing the fees, which would move the bar under
   *  a deposit already sized against it. Absent on a payload from before it was recorded. */
  quotedDeposit?: string;
  /** A found deposit only: where the worker starts counting its claim attempts, so that none
   *  takes an id an earlier top-up on the same account claimed under. */
  claimIdOffset?: number;
}

/** The hand-off the worker converts a continued deposit with: the request's own, with the new
 *  target, the new route, and the figures its gate reads. */
export function continuedHandoff(
  handoff: WorkerHandoffPayload,
  route: ConversionRoute,
  value: DepositValue,
): WorkerHandoffPayload {
  const {
    external: _e,
    feeRate: _f,
    quotedDeposit: _q,
    tier: _t,
    keepAliveNative: _k,
    askRoundingNative: _r,
    ...rest
  } = handoff;
  return {
    ...rest,
    settleAmount: value.receive.toString(),
    remoteFeeBuffer: value.remoteFeeBuffer.toString(),
    keepNativeForFees: value.keepNativeForFees.toString(),
    ...route,
    ...(value.quotedDeposit === undefined ? {} : { quotedDeposit: value.quotedDeposit.toString() }),
  };
}

/** A fact the top-up timeline measures time from that has no time of its own on the record: a
 *  provider status, the deposit first seen on the burner itself (kept once the status moves on),
 *  the deposit first read final on the burner by the app, the CASH at People's best block (the
 *  worker's funding leg done), and the host's `claiming`. */
export type ObservedFact =
  | Exclude<SwapProgress, "waiting">
  | "on-burner"
  | "final-on-burner"
  | "cash-on-people"
  | "host-claiming";

/** The deposit in a best block on Asset Hub, as the worker follows it until it is final. */
export interface DepositInBlock {
  /** The best block that first held it. */
  block: number;
  /** The finalized block number when it was first seen there. */
  finalizedAtSeen: number;
  /** The finalized block number at the worker's latest tick. */
  finalized: number;
  /** The best block number at the worker's latest tick. */
  best: number;
}

/** The conversion transaction in a best block: successful, with the tier's conversion event. */
export interface ConvertedTx {
  txHash: string;
  block: number;
  at: number;
  /** The worker's working time when it saw the conversion (`WorkerJobView.workedMs`). */
  workedMs: number;
}

/** What the worker reports of a trap and its recovery. */
export interface WorkerRecoveryView {
  /** The CASH the trap holds, base units, and when the worker found it. */
  trappedAmount: string;
  trappedAt: number;
  /** The top-up's own public key, the claimer the program named: what the purse pays. */
  claimerHex: string;
  phase: RecoveryStep | "done";
  /** The fee's round: it moves on when a claim spent the fee or the fee grew, so a payment
   *  made in an earlier round no longer counts once the host has answered it; one still on its
   *  way is judged when it lands. */
  round: number;
  /** What the purse is asked for: the claim's fee with its margin less what the burner holds,
   *  rounded up to the claim unit. Absent until the worker sized it. */
  askCash?: string;
  /** The least of each token to send to the top-up's own account instead, base units; null
   *  where the chain cannot price it today. */
  minimums?: Partial<Record<RecoveryToken, string | null>>;
  /** The step a deposit made that way reached in the pipeline, once one arrived. */
  deposit?: string;
  /** A deposit was found on the top-up's own account and is the worker's to convert, before
   *  its conversion has a step on record and while a tick of it fails. */
  depositFound?: boolean;
  /** A deposit the worker let go in this round, and why: the chain would not take its
   *  conversion, it landed short of the fee, or it trapped on People. */
  depositUnused?: { at: number; kind: DepositUnusedKind };
}

/** Why the worker let a deposit go. */
export type DepositUnusedKind = "held" | "short" | "trapped";

/** What the store extracts from one job in the worker's blob. */
export interface WorkerJobView {
  phase: string;
  done: boolean;
  failure?: string;
  lastError?: string;
  fundsSeenAt: number | null;
  /** When the deposit left the best chain after the worker took it, while it stays away. */
  depositLeftAt?: number;
  /** When the worker last read the deposit's account empty. */
  emptyReadAt?: number;
  /** When the worker last read money on the deposit's account, of any amount. */
  heldReadAt?: number;
  lastTickAt: number | null;
  /** The time the worker really ran since it took the deposit, until it registered the claim:
   *  ticks apart by more than 30 s count as 30 s. */
  workedMs?: number;
  claim: {
    phase: WorkerClaimPhase;
    amount?: string;
    /** CASH the host minted so far. */
    credited?: string;
    /** The host's last word on the top-up. */
    status?: string;
    /** When the worker registered the claim with the host. */
    registeredAt?: number;
    /** The time the worker really ran since it registered this attempt. */
    workedMs?: number;
    at: number;
  } | null;
  /** As the worker records them on either branch. */
  txs?: { call: "swap" | "xcm" | "claim"; txHash: string; block?: number }[];
  /** The PSM's refusals of the mint so far, when there were any; the third holds the job. */
  psmRefusals?: number;
  depositSeen?: DepositInBlock;
  /** Since when the worker has found money on the deposit's account short of the pool's price,
   *  while it waits on it. */
  priceWaitSince?: number;
  /** When the conversion first passed its dry run, and its transaction once converted. */
  conversion?: { preparedAt: number; converted?: ConvertedTx };
  /** The trap the program left on People and the claim's progress, once the worker found one. */
  recovery?: WorkerRecoveryView;
}

/** A top-up's recovery as the record keeps it: the worker's facts, and the purse's payment of
 *  the claim's fee once the page asked for it. */
export interface TopUpRecovery extends Omit<WorkerRecoveryView, "phase"> {
  /** Each prompt is one attempt under an id derived from the top-up's own key and the attempt,
   *  stamped before the host is asked, as a withdrawal's payment is. */
  payment?: HostPayment;
  /** The token the buyer picked to send for the fee: the deposit screen was opened on it, and
   *  the top-up opens on that screen again. */
  depositToken?: RecoveryToken;
}

/** The fee payment no longer counts: the worker's round moved past the one the purse was asked
 *  in, so a claim spent the fee or the fee grew, and it is asked for again once the host has
 *  answered it. The band waits on one still unanswered or on its way. */
export const paymentOutOfRound = (recovery: TopUpRecovery): boolean =>
  recovery.payment !== undefined && (recovery.payment.round ?? 0) < recovery.round;

export interface TopUpRecord {
  schema: 2;
  kind: "top-up";
  ref: RequestRef;
  rev: number;
  updatedAt: number;
  // Legacy fields, kept and still written; names and meanings as in today's ActiveFlowRecord.
  startedAt: number;
  amountHuman: string;
  chain: string;
  asset: string;
  sourceAmount?: string;
  sourceSymbol?: string;
  sourceFee?: string;
  /** The provider that priced the request ("TRANSAK"), not the aggregator in front of it, and the
   *  components of `sourceFee` as the rail reported them. Persisted so a resumed request's
   *  breakdown and its reference rows read the same as the ones quoted at the start. */
  sourceProvider?: string;
  sourceTransactionFee?: string;
  sourceNetworkFee?: string;
  sourcePartnerFee?: string;
  /** The funding leg's own network fee as the quote priced it. Not a component of `sourceFee`:
   *  the rail never reported it, the app priced it. */
  sourceChainFee?: string;
  /** The PSM's fee on the mint as the quote priced it; PSM tier only, and the app's figure too. */
  sourceMintFee?: string;
  meldCountry?: string;
  meldFundingRequestId?: string;
  /** Meld fiat requests only: the provider that took the payment (Transak, Koywe, ...). The
   *  concluded journey names it, and a refund is theirs to trace. */
  meldServiceProvider?: string;
  meldSubmittedAt?: number;
  /** When the provider sent the buyer back from its page. Says nothing about a payment. */
  meldReturnedAt?: number;
  /** Demo only: when Skip was pressed, so a re-open never offers Skip again for this request. */
  depositSkippedAt?: number;
  depositAddress?: string;
  depositExpiresAt?: number;
  funded?: number;
  settledAt?: number;
  claimed?: string;
  cancelledAt?: number;
  failureReason?: string;
  tradeN?: number;
  sourceId?: string;
  // Additive fields.
  route: "crypto" | "card" | "bank";
  deposit?: {
    address: string;
    amount: string;
    formatted: string;
    assetSymbol: string;
    expiresAt: number;
  };
  deadline: { depositExpiresAt: number | null; source: "rail" | "route" };
  handoff?: WorkerHandoffPayload;
  /** The conversion tier the request was quoted on, kept on the record itself so a request whose
   *  hand-off never persisted is still recovered on it rather than re-decided. A record from
   *  before tiers were recorded has none and is a pool one. */
  conversion?: ConversionRoute;
  /** Direct deposits only: what landed on the request's account when it is not what was asked,
   *  less of the picked token or some of another. The request stays on its deposit while this is
   *  set, and the buyer chooses to continue with what arrived or to take it back. */
  depositMismatch?: DepositMismatchState;
  /** A found deposit only: it is asked for more than the pool gives a deposit of its size, so
   *  its worker holds it on the price from the start, for the buyer to decide. Dropped once the
   *  buyer continues with what it buys. */
  asksFirst?: true;
  /** When the host first reported the claim in a block with the full amount, before finality.
   *  Set once and never cleared; the screens show a `claiming` record done from here. */
  creditedAt?: number;
  /** When the record first observed each fact the timeline measures time from. */
  observedAt?: Partial<Record<ObservedFact, number>>;
  /** The worker's facts past the deposit, each kept from its first report but for what a fork
   *  takes back: the deposit's block and the conversion. Only `finalized` and `best` of the
   *  deposit move on. The timeline reads only that the deposit's block is there; its numbers are
   *  kept for the record. */
  depositInBlock?: DepositInBlock;
  /** When the app took back its own sighting of the deposit, one the worker never counted and so
   *  never reports gone: it left, as the worker's `depositLeftAt` says of one it counted. Cleared
   *  once money is read on the account again. */
  depositDroppedAt?: number;
  /** Direct deposits only: when a retry read the account empty in every direct token with nothing
   *  sent on. A sighting the worker's job kept from before is not money on the account. */
  depositTakenBackAt?: number;
  conversionPreparedAt?: number;
  converted?: ConvertedTx;
  claimRegisteredAt?: number;
  /** What the worker registered the latest claim attempt for, base units, known before the host's
   *  word on it. A later attempt, or the claim sized again, replaces it. */
  claimAmount?: string;
  /** Kept from the trap on: the worker's facts about it, and the fee's payment. */
  recovery?: TopUpRecovery;
  status: RequestStatus;
  rail: RailState;
  failure?: RequestFailure;
  /** How many times the buyer tried again after a failure. */
  retries?: number;
  witnesses: {
    core?: { phase: PaymentPhase; at: number };
    /** The host's word on the recovery fee's payment. */
    host?: { status: HostPaymentStatus; at: number };
    worker?:
      | {
          known: true;
          phase: string;
          done: boolean;
          claimPhase?: WorkerClaimPhase;
          claimStatus?: string;
          /** CASH the host minted on the claim so far. */
          claimCredited?: string;
          psmRefusals?: number;
          fundsSeenAt: number | null;
          /** When the deposit left the best chain, while the latest read has it away. */
          depositLeftAt?: number;
          /** The job's `priceWaitSince`, while the latest read has it waiting on the price. */
          priceWaitSince?: number;
          lastTickAt: number | null;
          /** The job's `workedMs` and its claim's, as the latest read gave them. */
          workedMs?: number;
          claimWorkedMs?: number;
          failure?: string;
          at: number;
          txs?: WorkerJobView["txs"];
        }
      | { known: false; at: number };
    provider?: { status: string; at: number };
    chain?: {
      best?: { burnerNative: string; block?: number; at: number };
      finalized?: { burnerNative: string; block?: number; at: number };
    };
    clock?: { at: number };
    conflict?: { source: "worker" | "chain" | "core"; note: string; at: number };
  };
  confirmedAt?: number;
}

/** The tier a record was quoted on, read off what it persisted and never decided here: the
 *  hand-off it froze at quote time, or the tier recorded beside it when the hand-off is missing.
 *  A record with neither is from before tiers were recorded, and so a pool one. */
export const conversionRouteOf = (record: TopUpRecord): ConversionRoute =>
  recordedRoute(record.handoff ?? record.conversion ?? {});

// The withdrawal: the purse pays CASH to a disposable key on People, the worker moves it to Asset
// Hub as the token the user picked, or as PAS that a rail carries on to the destination they named.

/** Every withdrawal runs under a source id of this shape: the prefix and the destination's id. */
export const WITHDRAW_SOURCE_PREFIX = "wd:";
export const isWithdrawSourceId = (sourceId: string | undefined): boolean =>
  sourceId !== undefined && sourceId.startsWith(WITHDRAW_SOURCE_PREFIX);

/** The destination ids of a fiat sale, by the route that pays it out. */
export const MELD_WITHDRAW_DESTINATIONS = { card: "meld-card", bank: "meld-bank" } as const;

/** The route a withdrawal runs under, read off its source id: a fiat sale's card or bank, and
 *  crypto for every other destination. */
export function withdrawalRouteOf(sourceId: string | undefined): "crypto" | "card" | "bank" {
  const tail = isWithdrawSourceId(sourceId) ? sourceId!.slice(WITHDRAW_SOURCE_PREFIX.length) : "";
  if (tail === MELD_WITHDRAW_DESTINATIONS.card) return "card";
  if (tail === MELD_WITHDRAW_DESTINATIONS.bank) return "bank";
  return "crypto";
}

/** The worker's steps between the payment and the arrival on Asset Hub. */
export type SendingStep = Exclude<WithdrawStep, "await-cash" | "done"> | "deliver";
export const SENDING_STEP_ORDER = {
  swap: 0,
  convert: 1,
  "await-arrival": 2,
  redeem: 3,
  deliver: 4,
} satisfies Record<SendingStep, number>;
export const isSendingStep = (step: string): step is SendingStep =>
  Object.hasOwn(SENDING_STEP_ORDER, step);

/** Who saw the CASH reach the key: the worker, a chain read, the host's payment status, or the
 *  read a cancel refused on. */
export type PaidVia = "worker" | "chain" | "host" | "pre-cancel";

/** `sending` is the rail carrying the PAS from Asset Hub to the destination; a destination on
 *  Asset Hub itself has no rail and goes from converting to sent. */
export type WithdrawalStatus =
  | { kind: "awaiting-payment" }
  | { kind: "paid"; at: number; via: PaidVia }
  | { kind: "converting"; at: number; step: SendingStep }
  | { kind: "sending"; at: number }
  | { kind: "sent"; at: number }
  /** `legAt` is when the leg that failed opened, for the line the failure stopped. */
  | { kind: "failed"; at: number; recoverable: boolean; legAt?: number }
  | { kind: "expired"; at: number }
  | { kind: "cancelled"; at: number };

/** The leg a withdrawal left when it failed; `withdrawalRankOf` reads the rank back from it. */
export type WithdrawalFailureStep = "payment" | "convert" | "send";
/** `deposit-rejected` is the provider's ending on the rail leg, as the deposit side names it. */
export type WithdrawalFailureKind =
  | "payment-failed"
  | "rejected"
  | "timeout"
  /** The PSM refused the redeem three times with room for it, or had no room for it for as long
   *  as the worker waits, or the pool chosen instead could not land its minimum; the CASH is
   *  still on the key. */
  | "held"
  | "expired"
  | "unknown"
  | "deposit-rejected"
  /** The price moved past what the withdrawal is held to: what a sale promised its provider, or
   *  the least a crypto withdrawal's destination may receive. The key's funds go home. */
  | "unfundable"
  /** Whether the provider was paid cannot be told from the chain; nothing more is sent. */
  | "unresolved"
  /** The provider ended the sale before the purse was asked. */
  | "sale-ended"
  /** The sale ran out of time before the purse was asked. */
  | "sale-expired"
  /** The provider asked for another amount or asset than the sale agreed; nothing was sent. */
  | "sale-mismatch"
  /** The provider closed the order, or no longer knows it, before the key paid it; the key's
   *  funds go home. */
  | "sale-closed";
export interface WithdrawalFailure {
  kind: WithdrawalFailureKind;
  step: WithdrawalFailureStep;
  message: string;
  recoverable: boolean;
}

/** The host's word on a payment, as its status subscription reports it; `not-found` when the
 *  host knows nothing of the id. */
export type HostPaymentStatus =
  "processing" | "completed" | "failed" | "partiallyClaimed" | "not-found";

/** Why the host refused a payment request: the user declined its sheet, the balance did not
 *  cover it, or something else. */
export type PaymentRefusal = "declined" | "insufficient-balance" | "other";

/** The purse's payment to the key. Each prompt is one attempt under an id the surface derives
 *  from the key and the attempt, stamped on the record before the host is asked, so the host can
 *  always be asked about it again. */
export interface HostPayment {
  attempt: number;
  requestedAt?: number;
  /** The 32-byte payment id, hex. */
  id?: string;
  status?: HostPaymentStatus;
  reason?: string;
  /** Why the host refused, with a failed status. */
  refusal?: PaymentRefusal;
  /** Base units the host says reached the key when it paid short. */
  actualClaimed?: string;
  updatedAt?: number;
  /** A trapped top-up's claim fee: the fee's round when the purse was asked. A round the worker
   *  has moved past means the fee was spent or grew, and this payment no longer counts once the
   *  host has answered it. */
  round?: number;
}

/** What the worker needs to move a withdrawal, as the surface hands it over, plus what a record
 *  rebuilt from the job alone needs: the amount and the destination. */
export interface WithdrawalHandoffPayload {
  label: string;
  keyAddress: string;
  keyPublicKeyHex: string;
  /** The CASH the user asked to withdraw, base units. */
  amount: string;
  destination: { chain: string; asset: string; address: string };
  /** The Asset Hub account the funds land on: the rail's channel, or the destination itself. */
  landingHex: string;
  rail: WithdrawalRailState["provider"];
  /** The sale on Asset Hub, decided from the destination at quote time and frozen here; the
   *  worker consumes it and never re-decides. The pool sells for the native, and for `external`
   *  sells that again for the stable; the psm redeems for `external` at `feeRate`, the Permill
   *  read at quote time that the call's `max_fee` repeats; the dotUSD tier lands the CASH as it is. */
  tier: ConversionRoute["tier"];
  external?: Stable;
  feeRate?: number;
  /** A direct withdrawal only: the least the destination may receive, base units of the asset it
   *  lands, from the figure the user confirmed. The worker refuses the withdrawal rather than
   *  land less, and the funds go home. */
  minLanding?: string;
  assetHubGenesis: string;
  peopleGenesis: string;
  peopleParaId: number;
  assetHubParaId: number;
  poolAccount: string;
  slippagePct: number;
  paymentExpiresAt: number;
  /** The provider's channel, opened on the page at confirm; the worker pays it. Present for
   *  every rail but `direct` by the time the worker is handed the request; a fiat sale gets it
   *  once the provider names its deposit address. */
  channel?: WithdrawalChannel;
  /** A fiat sale only: the adapter the worker reads the sale from, or `offline` for a build that
   *  ran the stand-in sale and has no adapter. */
  meld?: { baseUrl?: string; productId?: string; auth?: "dev" | "personhood"; offline?: boolean };
}

/** The sale's fields as the hand-off carries them, spread from the route decided at quote time. */
export function handoffSaleOf(
  route: ConversionRoute,
): Pick<WithdrawalHandoffPayload, "tier" | "external" | "feeRate"> {
  if (route.tier === "psm") {
    return { tier: "psm", external: route.external, feeRate: route.feeRate };
  }
  if (route.tier === "pool" && route.external !== undefined) {
    return { tier: "pool", external: route.external };
  }
  return { tier: route.tier };
}

/** A provider's channel for one withdrawal: where the key pays, and what the quote promised. */
export interface WithdrawalChannel {
  id: string;
  /** The Asset Hub account the key pays, SS58. */
  address: string;
  openedAt: number;
  /** When the provider closes the channel (ms); 0 when it gave none. */
  expiresAt: number;
  /** What the quote said would land, in the destination asset's base units: a fiat sale's in
   *  cents of its fiat. */
  expectedEgress: string;
  /** The exact base units the key pays, which the provider holds it to. */
  amount?: string;
}

/**
 * A fiat sale through Meld: the provider's order, from the quote to its deposit address. Until
 * the address is known the record waits on the seller's KYC and nothing is asked of the purse;
 * then the hand-off gets its channel, and the payment window starts when the purse is asked.
 */
export interface MeldSale {
  /** The adapter's funding request id, and the channel's id once the address is known. */
  fundingRequestId: string;
  serviceProvider: string;
  country: string;
  fiat: string;
  paymentMethodType: string;
  /** Where the seller does KYC and names the payout account. */
  widgetUrl: string;
  /** The exact amount the provider is paid, base units of the sold asset: PAS, or USDT for a
   *  sale of it. */
  cryptoAmount: string;
  /** A direct sale under a code other than Meld's code for DOT: its code for the USDT the PSM
   *  redeemed, which the key pays and `cryptoAmount` is in. The code as the adapter named the asset
   *  when the sale opened, kept for the wire; what the sale sells is `asset`. */
  sellCode?: string;
  /** The asset a direct sale under `sellCode` sells, by the app's own name for it, fixed when the
   *  sale opened. Meld renames codes and the adapter's table then no longer knows the old one, so
   *  the sale is read by this, not by its code. A record from before it was kept has only the
   *  code. */
  asset?: MeldAssetId;
  /** The fiat the quote said reaches the seller, decimal text in `fiat`. An estimate: the
   *  provider prices the payout again. */
  quotedPayout: string;
  /** The quote's fee lines as the provider gave them, decimal text in `fiat`. */
  fees?: { total?: string; transaction?: string; network?: string; partner?: string };
  /** The adapter's last word on the sale, and the provider's own. */
  status?: string;
  providerStatus?: string;
  /** When the provider sent the seller back from its page. */
  returnedAt?: number;
}

/** One read of a sale as the adapter reports it. */
export interface MeldSaleReading {
  status: string;
  providerStatus?: string;
  deposit?: { address: string; amount: string; currency: string };
  /** The provider named another address, or restated the amount or asset, after the deposit it
   *  disclosed. */
  depositConflictAt?: number;
  /** When the provider sent the seller back to the adapter's return page. */
  buyerReturnedAt?: number;
}

/** What the store extracts from one withdrawal job in the worker's blob. */
export interface WithdrawJobView {
  phase: string;
  /** The whole job: the funds reached the destination, or the provider delivered. */
  done: boolean;
  /** The message leg: the funds are on Asset Hub, on the destination or on the key that pays on
   *  from it. */
  landed: boolean;
  failure?: string;
  lastError?: string;
  fundsSeenAt: number | null;
  lastTickAt: number | null;
  /** Since when the PSM has had no room for the redeem; the worker waits, off its clock, and
   *  the journey says so. */
  waitingSince?: number | null;
  /** PSM refusals of the redeem with room for it, towards the hold. */
  psmRefusals?: number;
  /** The sale's tier as the job recorded it. */
  tier?: string;
  /** Where a PSM-tier job's CASH leaves the key on Asset Hub: the PSM, or the pool once the user
   *  chose it from a hold. */
  exit?: "psm" | "pool";
  /** What the destination received, base units of the landing asset, read when the arrival was
   *  seen or, where the key pays the destination, what its transfer sent: what a direct
   *  withdrawal's user got. Null until then. */
  received?: string | null;
  txs?: {
    call: "swap" | "withdraw" | "redeem" | "pool-exit" | "pay";
    txHash: string;
    block?: number;
    /** The chain took it: false for one included and refused. */
    ok: boolean;
  }[];
  /** The provider's latest word on the sale, once the worker has paid it. */
  rail?: SwapStatusResult;
  /** What a fiat sale left on the key once the provider was paid, planck, and its way home as
   *  CASH; or the whole key of a withdrawal that ended with its funds still on it. */
  residue?: WithdrawalResidue;
}

/** What a withdrawal left on its key: sent home as CASH through the funding engine, or kept on
 *  the key when too small to be worth the fees of the way back. */
export interface WithdrawalResidue {
  /** Planck left on the key once the provider was paid; absent for a whole return. */
  amount?: string;
  returning: boolean;
  /** The withdrawal ended with its funds still on the key, a sale before its provider was paid or
   *  a crypto withdrawal that could not land its minimum, and everything the key held goes home. */
  whole?: boolean;
  /** The CASH it came back as reached the purse. */
  returned?: boolean;
  /** The funding job carrying it failed past the worker's retries; it needs a person. */
  stuck?: boolean;
}

/** `direct` for a destination on Asset Hub, which the funds reach with the XCM itself; `meld` for
 *  a sale, which carries what landed on from the key's own Asset Hub account. */
export type WithdrawalRailProvider = "direct" | "meld";
export const WITHDRAWAL_RAILS: readonly WithdrawalRailProvider[] = ["direct", "meld"];
export const isWithdrawalRail = (value: unknown): value is WithdrawalRailProvider =>
  (WITHDRAWAL_RAILS as readonly unknown[]).includes(value);

/** The rail leg of a withdrawal, in the deposit side's stages so one fold serves both. */
export interface WithdrawalRailState {
  provider: WithdrawalRailProvider;
  /** The provider's own status, once it has reported. */
  status?: SwapProgress | "failed";
  stage: RailState["stage"];
  delayed?: boolean;
  failure?: RailState["failure"];
  updatedAt: number;
  /** When the rail first reported each stage, and when it first reported sending on, which the
   *  processing stage folds in with the swap; kept through a failure, which `updatedAt` is not. */
  stageAt?: { received?: number; processing?: number; sending?: number };
}

export interface WithdrawalRecord {
  schema: 2;
  kind: "withdrawal";
  ref: RequestRef;
  rev: number;
  updatedAt: number;
  startedAt: number;
  /** The CASH the user asked to withdraw, human form. */
  amountHuman: string;
  route: "crypto" | "card" | "bank";
  /** The network and asset the funds arrive as, and where. */
  destination: { chain: string; asset: string; address: string };
  /** The disposable key the purse pays: its entropy label, its People address, its public key. */
  key: { label: string; address: string; publicKeyHex: string };
  payment: HostPayment;
  deadline: { paymentExpiresAt: number };
  handoff: WithdrawalHandoffPayload;
  status: WithdrawalStatus;
  rail: WithdrawalRailState;
  failure?: WithdrawalFailure;
  /** A fiat sale only: the provider's order behind the rail. */
  sale?: MeldSale;
  /** What the withdrawal left on the key, once the worker reported it. */
  residue?: WithdrawalResidue;
  /** Base units of CASH the key was seen holding, once seen. */
  paidAmount?: string;
  witnesses: {
    worker?:
      | {
          known: true;
          phase: string;
          done: boolean;
          fundsSeenAt: number | null;
          lastTickAt: number | null;
          failure?: string;
          /** The worker's last tick error, kept while a run is stuck between ticks. */
          lastError?: string;
          at: number;
          txs?: WithdrawJobView["txs"];
          /** What the destination received, as the worker reported it
           *  (`WithdrawJobView.received`). */
          received?: string;
          /** Since when the worker has waited for the PSM's room
           *  (`WithdrawJobView.waitingSince`). */
          waitingSince?: number;
        }
      | { known: false; at: number };
    host?: { status: HostPaymentStatus; at: number };
    chain?: {
      best?: { keyCash: string; block?: number; at: number };
      finalized?: { keyCash: string; block?: number; at: number };
    };
    clock?: { at: number };
    conflict?: { source: "worker" | "chain" | "host"; note: string; at: number };
  };
  confirmedAt?: number;
}

export type RequestRecord = TopUpRecord | WithdrawalRecord;

export const isTopUp = (record: RequestRecord): record is TopUpRecord => record.kind === "top-up";
export const isWithdrawal = (record: RequestRecord): record is WithdrawalRecord =>
  record.kind === "withdrawal";

export type Observation =
  | { source: "core"; at: number; state: PaymentState }
  | { source: "core"; at: number; claim: { stage: "prompted" | "crediting"; claimed?: string } }
  /** `job: null` means the worker has no job for the request. */
  | { source: "worker"; at: number; job: WorkerJobView | null }
  | {
      source: "provider";
      at: number;
      provider: "meld";
      result: SwapStatusResult;
      delayed?: boolean;
      /** When the provider sent the buyer back to the adapter's return page. */
      buyerReturnedAt?: number;
    }
  | { source: "provider"; at: number; provider: "meld"; unreachable: true }
  | { source: "provider"; at: number; provider: "meld"; gone: true; message: string }
  /** A fiat sale's order as the adapter reports it, read by the page until the worker has it. */
  | { source: "provider"; at: number; provider: "meld"; sale: MeldSaleReading }
  | {
      source: "chain";
      at: number;
      burnerNative: string;
      finality: "best" | "finalized";
      block?: number;
      via: "probe" | "pre-cancel";
      /** Polkadot deposits, from the deposit watch only: a balance in a direct token the request
       *  did not pick, or null when there is none. Absent from every other reading. */
      stray?: StrayDeposit | null;
    }
  | { source: "clock"; at: number }
  /** A withdrawal's cancel carries no deadline: `depositExpiresAt` is 0. */
  | { source: "user"; at: number; event: "cancelled"; depositExpiresAt: number }
  | { source: "user"; at: number; event: "retry" }
  | { source: "user"; at: number; event: "meld-submitted" }
  | { source: "user"; at: number; event: "deposit-skipped" }
  /** The buyer took the mismatch sheet's offer: the request now asks for what arrived and pays
   *  out what that converts to. */
  | { source: "user"; at: number; event: "deposit-accepted"; terms: AcceptedDepositTerms }
  /** A retry found the account of a direct deposit that failed in its conversion empty, with
   *  nothing sent on: the buyer moved the deposit out, and the top-up ends as expired. */
  | { source: "user"; at: number; event: "deposit-taken-back" }
  // Withdrawal observations. The worker's withdrawal job, the key's CASH on People, the host's
  // word on the payment, and the surface's own prompt, stamped with its id before it goes out.
  | { source: "worker"; at: number; withdrawJob: WithdrawJobView | null }
  | {
      source: "chain";
      at: number;
      keyCash: string;
      finality: "best" | "finalized";
      block?: number;
      via: "probe" | "pre-cancel";
    }
  | {
      source: "host";
      at: number;
      payment: {
        attempt: number;
        status: HostPaymentStatus;
        reason?: string;
        refusal?: PaymentRefusal;
        actualClaimed?: string;
      };
    }
  | {
      source: "user";
      at: number;
      event: "payment-requested";
      attempt: number;
      id: string;
      /** A trapped top-up's claim fee: the fee's round the purse is asked in. */
      round?: number;
    }
  /** The buyer picked the token to send for a trapped top-up's claim fee. */
  | { source: "user"; at: number; event: "recovery-token-picked"; token: RecoveryToken }
  /** The pool can no longer fund what a sale promised its provider, checked before the purse was
   *  asked; the sale ends with nothing taken. */
  | { source: "user"; at: number; event: "sale-unfundable" };

/** The source a request runs under: a bare legacy ref means the crypto rail's. */
export const effectiveSourceId = (ref: RequestRef): string => ref.sourceId ?? CRYPTO_SOURCE_ID;

/** The top-up's own Asset Hub account: the hand-off's burner, else the deposit's address, else
 *  the one a record rebuilt from the worker's job keeps outside its deposit block. */
export const burnerAddressOf = (
  record: Pick<TopUpRecord, "handoff" | "deposit" | "depositAddress">,
): string | null =>
  record.handoff?.burnerAddress ?? record.deposit?.address ?? record.depositAddress ?? null;

/** A top-up made of money found on a finished top-up's account: the one with a round. */
export const isFoundDeposit = (ref: RequestRef): boolean => ref.round !== undefined;

/** A top-up paid by a Polkadot token sent straight to its account: one the buyer starts that
 *  way, and every found deposit, whatever its account was first paid with. */
export const isDirectDeposit = (record: Pick<TopUpRecord, "ref">): boolean =>
  isFoundDeposit(record.ref) || isDirectSourceId(effectiveSourceId(record.ref));

/**
 * The balance at which a direct deposit counts as arrived: the figure the worker converts at, not
 * the ask. The fixed-rate tiers and the stable pool carry it on the hand-off. The native pool's
 * gate is the live quote plus the fee native, so it is the ask with its headroom, what it
 * carries for a burner the chain keeps open and what rounding it up added taken back out.
 */
export function directDepositGate(record: Pick<TopUpRecord, "deposit" | "handoff">): bigint {
  const asked = BigInt(record.deposit?.amount ?? "0");
  const handoff = record.handoff;
  if (handoff?.quotedDeposit !== undefined) return BigInt(handoff.quotedDeposit);
  if (handoff !== undefined && handoff.tier === "pool" && handoff.external === undefined) {
    const keep = BigInt(handoff.keepNativeForFees);
    const carried =
      keep + BigInt(handoff.keepAliveNative ?? "0") + BigInt(handoff.askRoundingNative ?? "0");
    if (asked > carried) {
      return (
        keep + ((asked - carried) * 10_000n) / BigInt(Math.round((100 + DIRECT_SLIPPAGE_PCT) * 100))
      );
    }
  }
  return asked;
}

export const routeOf = (sourceId: string): RequestRecord["route"] =>
  isMeldSourceId(sourceId) ? meldMethodFor(sourceId) : "crypto";

/** The rail a source runs on: Meld for a fiat source, the manual deposit for every other. */
export const railProviderOf = (sourceId: string): RailState["provider"] =>
  isMeldSourceId(sourceId) ? "meld" : "manual";

let clock: () => number = Date.now;

/** Replaces the store's clock; tests pin time through it. */
export function setRequestsClock(fn: () => number): void {
  clock = fn;
}

/** The store's own time: the mirror stamp, the reconcile's clock observations, a flag's stamp. */
export const requestsNow = (): number => clock();

/** Forward progress on a 0 to 4 scale, per kind; a side exit keeps the rank of the leg it left. */
export function rankOf(record: RequestRecord): number {
  return record.kind === "top-up" ? topUpRankOf(record) : withdrawalRankOf(record);
}

/** A top-up: awaiting-deposit 0 < deposit-seen 1 < converting 2 < claiming 3 < settled 4. A
 *  recovery stands with the conversion: the Cash has not reached the account yet. A side exit
 *  keeps the rank it left, encoded in `failure.step` as the leg the record left: the claim
 *  (`mint`) is 3, the conversion (`swap`) is 2, the deposit is 0. The reducer derives that step
 *  from the rank at the moment of failure, whatever leg the source's own failure named. */
export function topUpRankOf(record: Pick<TopUpRecord, "status" | "failure">): number {
  switch (record.status.kind) {
    case "awaiting-deposit":
      return 0;
    case "deposit-seen":
      return 1;
    case "converting":
    case "recovering":
      return 2;
    case "claiming":
      return 3;
    case "settled":
      return 4;
    case "failed":
    case "expired":
    case "cancelled":
      return record.failure?.step === "mint" ? 3 : record.failure?.step === "swap" ? 2 : 0;
  }
}

/** A withdrawal: awaiting-payment 0 < paid 1 < converting 2 < sending 3 < sent 4. A side exit
 *  keeps the rank of the leg it left: the rail (`send`) is 3, the conversion (`convert`) is 2,
 *  the payment is 0. */
export function withdrawalRankOf(record: Pick<WithdrawalRecord, "status" | "failure">): number {
  switch (record.status.kind) {
    case "awaiting-payment":
      return 0;
    case "paid":
      return 1;
    case "converting":
      return 2;
    case "sending":
      return 3;
    case "sent":
      return 4;
    case "failed":
    case "expired":
    case "cancelled":
      return record.failure?.step === "send" ? 3 : record.failure?.step === "convert" ? 2 : 0;
  }
}

export const isTerminal = (status: RequestStatus): boolean => status.kind === "settled";

/** The record reached its end: a top-up settled, a withdrawal sent. Nothing moves it again. */
export const isFinished = (record: RequestRecord): boolean =>
  record.kind === "top-up" ? record.status.kind === "settled" : record.status.kind === "sent";

/** The withdrawal ended short of success: failed, expired or cancelled. Its rank stays at the leg
 *  it left, and nothing moves it again but a retry. */
export const isWithdrawalSideExit = (record: Pick<WithdrawalRecord, "status">): boolean =>
  record.status.kind === "failed" ||
  record.status.kind === "expired" ||
  record.status.kind === "cancelled";

/** The host took the payment, or has it in hand: such a withdrawal never expires and is never
 *  cancelled, however long the CASH takes to reach the key. */
export const paymentTaken = (record: Pick<WithdrawalRecord, "payment">): boolean => {
  const { status } = record.payment;
  return status === "processing" || status === "completed" || status === "partiallyClaimed";
};

/** A fiat sale still waiting on the seller's KYC: the provider has named no deposit address, so
 *  the worker has nothing to pay and the purse has not been asked. */
export const saleAwaitingDeposit = (record: Pick<WithdrawalRecord, "sale" | "handoff">): boolean =>
  record.sale !== undefined && record.handoff.channel === undefined;

/** A fiat sale the purse has not been asked for yet, in KYC or past it: the page follows the
 *  provider's order, whose ending ends the record with nothing taken, and the worker has nothing
 *  to watch. */
export const saleBeforePurse = (
  record: Pick<WithdrawalRecord, "sale" | "status" | "payment">,
): boolean =>
  record.sale !== undefined &&
  record.status.kind === "awaiting-payment" &&
  record.payment.requestedAt === undefined &&
  !paymentTaken(record);
/**
 * Until when a top-up whose payment has not been seen is watched: the rail is still worth asking,
 * and the record is still worth keeping.
 *
 * The rail's own expiry only ever extends this, never shortens it. A pay page that closed says
 * nothing about a transfer already sent, so the window is measured from when the request started
 * and sized to outlast the adapter's watch (see `PAYMENT_WATCH_MS`).
 */
export const paymentWatchUntil = (record: Pick<TopUpRecord, "startedAt" | "deadline">): number =>
  Math.max(record.startedAt + PAYMENT_WATCH_MS, record.deadline.depositExpiresAt ?? 0) +
  TOMBSTONE_GRACE_MS;

/**
 * The rail has the money: it reports the deposit at or past `received`.
 *
 * Distinct from `buyerPaid`, which also counts the buyer's own word. On a rail nobody can
 * observe, that word opens the journey but settles nothing — only the rail's sighting says the
 * money is out of the buyer's hands, and with it the instructions and the cancel.
 */
export const railSawPayment = (record: Pick<TopUpRecord, "rail">): boolean =>
  record.rail.stage === "received" ||
  record.rail.stage === "processing" ||
  record.rail.stage === "delivered";

/** The buyer has paid: the rail reports the deposit at or past `received`, or the buyer finished
 *  on the provider's page. Such a request never expires, however long the funds take to land. */
export const buyerPaid = (record: Pick<TopUpRecord, "rail" | "meldSubmittedAt">): boolean =>
  railSawPayment(record) || record.meldSubmittedAt !== undefined;

/** When the deposit left the best chain, while it stays away and the worker is known: the
 *  worker's word for a deposit it counted, the app's for its own sighting the worker never did. */
export function depositLeftAtOf(
  record: Pick<TopUpRecord, "witnesses" | "depositDroppedAt">,
): number | undefined {
  const worker = record.witnesses.worker;
  if (worker?.known !== true) return undefined;
  return worker.depositLeftAt ?? record.depositDroppedAt;
}

/** The worker's stamp of when it first held the deposit for the pool's price, which a job that
 *  failed on that wait keeps. The worker stamps any money on the account, a direct deposit short
 *  of the amount asked included, so its word counts only once the record took the deposit: not
 *  while the deposit is awaited, nor on a record that ended there. */
export function priceWaitStampOf(
  record: Pick<TopUpRecord, "status" | "failure" | "witnesses">,
): number | undefined {
  const worker = record.witnesses.worker;
  if (worker?.known !== true || topUpRankOf(record) === 0) return undefined;
  return worker.priceWaitSince;
}

/** Since when the worker has held the deposit for the pool's price, while it does: a top-up that
 *  failed waits no longer, whatever its job kept. */
export const priceWaitSinceOf = (
  record: Pick<TopUpRecord, "status" | "failure" | "witnesses">,
): number | undefined => (record.status.kind === "failed" ? undefined : priceWaitStampOf(record));

/** A direct deposit whose wait on the pool's price the worker stopped with the deposit still on
 *  its account: the buyer asked for it back, or the deposit window ended the wait. */
export function pausedOnPrice(
  record: Pick<TopUpRecord, "ref" | "status" | "failure" | "witnesses">,
): boolean {
  const worker = record.witnesses.worker;
  return (
    isDirectDeposit(record) &&
    worker?.known === true &&
    (worker.failure === "expired" || worker.failure === "cancelled") &&
    priceWaitStampOf(record) !== undefined
  );
}

/** What the app last read on the top-up's own account, in base units of the token its route
 *  converts: at the best block, where the worker converts, else at the finalized one. Absent
 *  until the app has read the account. */
export function depositHeldOf(record: Pick<TopUpRecord, "witnesses">): bigint | undefined {
  const { best, finalized } = record.witnesses.chain ?? {};
  const read = best ?? finalized;
  return read === undefined ? undefined : BigInt(read.burnerNative);
}

/** The deposit reached the account and left the best chain, and the worker has not seen it back:
 *  it was sent, and the worker owns the wait for it. */
export const depositGone = (
  record: Pick<TopUpRecord, "failure" | "witnesses" | "depositDroppedAt">,
): boolean => record.failure?.kind === "deposit-lost" || depositLeftAtOf(record) !== undefined;
