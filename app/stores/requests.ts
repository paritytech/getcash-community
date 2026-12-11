// The requests store: every request record in one map, moved only by the reducer, mirrored to
// Web Storage on every change and persisted to the host store beneath. The worker's job blob is
// read here and nowhere else.

import { defineStore } from "pinia";
import { computed, ref, shallowRef, watch } from "vue";
import { recordedRoute, type ConversionRoute, type RecoveryToken } from "@getsome/funding";
import type { FlowState, SourceId, SwapStatusResult } from "@getsome/core";
import {
  createMeldClient,
  ensureMeldAssets,
  getMeldStatus,
  shareStatusReads,
  type MeldClientLike,
  type MeldStatusResult,
} from "@getsome/meld";
import { depositWindowFor, fundingSelectorConfig } from "../funding/config";
import {
  finishedTopUps,
  claimIdOffsetOf,
  endedUnsent,
  flaggedTokenReads,
  FOUND_CHECK_MS,
  foundDeposit,
  foundDepositHandoff,
  foundDepositRecord,
  foundDepositSource,
  heldTokens,
  isFind,
  NATIVE_UNIT,
  nextFoundDeposit,
  onSameAccount,
  ownTokenReads,
  sizeQuoteAmounts,
  worthPricing,
  type FoundDeposit,
  type HeldToken,
} from "../funding/requests/found-deposits";
import { migrateRecord } from "../funding/requests/migrate";
import { requestChanged } from "../funding/requests/telemetry";
import { reasonOf, reportFailure, setTelemetryTag } from "~~/lib/telemetry";
import {
  CANCEL_CONFIRM_MS,
  COALESCE_MS,
  DEPOSIT_EXPIRED_REASON,
  DEPOSIT_WATCH_RETRY_MAX_MS,
  DEPOSIT_WATCH_RETRY_MS,
  HIDDEN_RESET_MS,
  JOB_POLL_CLAIMING_MS,
  JOB_POLL_MS,
  MELD_POLL_MAX_MS,
  MELD_POLL_MS,
  MIRROR_SETTLED_LIMIT,
  PAYMENT_POLL_MS,
  PAYMENT_WINDOW_MS,
  PROBED_RECHECK_MS,
  TOMBSTONE_GRACE_MS,
  WORKER_READY_MS,
  WORKER_STALE_MS,
  buyerPaid,
  conversionRouteOf,
  depositGone,
  effectiveSourceId,
  handoffSaleOf,
  isDirectDeposit,
  isFinished,
  isFoundDeposit,
  isTopUp,
  isWithdrawSourceId,
  isWithdrawal,
  burnerAddressOf,
  paymentOutOfRound,
  pausedOnPrice,
  paymentTaken,
  paymentWatchUntil,
  priceWaitSinceOf,
  railProviderOf,
  railSawPayment,
  rankOf,
  requestsNow,
  routeOf,
  saleBeforePurse,
  withdrawalRouteOf,
  type ConvertedTx,
  type DepositInBlock,
  type DepositUnusedKind,
  type Freshness,
  type HostPayment,
  type HostPaymentStatus,
  type MeldSaleReading,
  type Observation,
  type StrayDeposit,
  type RequestKey,
  type RequestRecord,
  type TopUpRecord,
  isWithdrawalRail,
  type WithdrawalChannel,
  type WithdrawJobView,
  type WithdrawalHandoffPayload,
  type WithdrawalRecord,
  type WorkerHandoffPayload,
  type WorkerJobView,
  type WorkerRecoveryView,
} from "../funding/requests/model";
import { paymentIdFor, recoveryPaymentIdFor } from "../funding/requests/payment-id";
import { reduce } from "../funding/requests/reducer";
import {
  createMemoryKeyedStorage,
  FOUND_CHECK_KEY,
  getRecordStorage,
  PROBED_KEY,
  readMirrorSync,
  REQUEST_INDEX_KEY,
  requestKey,
  setMirrorStorage,
  setRecordStorage,
  WITHDRAW_JOBS_KEY,
  WORKER_JOBS_KEY,
  writeMirrorSync,
  type KeyedStorage,
} from "../funding/requests/storage";
import {
  claimingOf,
  freshnessOf,
  fundingStepOf,
  fundsSeenOf,
  meldAwaitingBuyerOf,
  meldHandedOffOf,
  meldStageOf,
  phaseLike,
} from "../funding/requests/views";
import { CRYPTO_SOURCE_ID, MELD_SOURCE_IDS } from "../funding/source-ids";
import { createTopUpTimelines } from "../funding/timeline/timelines";
import { createWithdrawalTimelines } from "../withdraw/timeline/timelines";
import { handoffPending, type JourneyTimeline } from "../funding/timeline/top-up";
import { fmtCash, toCashBase } from "../utils/cash";
import {
  parseRequestIndex,
  parseRequestRefKey,
  requestRefKey,
  requestRefOf,
  sameRequestRef,
  serializeRequestIndex,
  type RequestRef,
} from "../utils/request-index";
import { sendHandoff, workerSessionId, type Finality } from "~~/lib/coinage";
import { adapterFetch } from "~~/lib/adapter-fetch";
import { directTokenNamed, FUNDING_CHAINS, sourceIdFor, sourcePairFor } from "~~/lib/config";
import { isHosted } from "~~/lib/host-account";
import type { StorageWorker } from "~~/lib/worker-rpc";
import { devLog } from "~~/lib/log";

export interface RequestEntry {
  record: RequestRecord;
  /** The last host write's failure; cleared by the next successful write. */
  persistError?: string;
  /** The last host read's failure; cleared by the next successful read. */
  readError?: string;
  /** The last hand-off's failure, a send or a build; cleared by the next successful send. */
  handoffError?: string;
  /** The memory record is ahead of the host store. */
  pendingWrite: boolean;
}

/** What the lifecycle listeners need of `document`; tests pass a fake. */
export type DocumentLike = {
  visibilityState: string;
  addEventListener(type: "visibilitychange", listener: () => void): void;
  removeEventListener(type: "visibilitychange", listener: () => void): void;
};
/** What the lifecycle listeners need of `window`; tests pass a fake. */
export type WindowLike = {
  addEventListener(
    type: "pagehide" | "pageshow",
    listener: (event: { persisted?: boolean }) => void,
  ): void;
  removeEventListener(
    type: "pagehide" | "pageshow",
    listener: (event: { persisted?: boolean }) => void,
  ): void;
};

/** How many records a reconcile reads at once. */
const READ_PARALLELISM = 4;
/** How many burners a reconcile reads at once. */
const CHAIN_READ_PARALLELISM = 4;
/** How many provider statuses a reconcile reads at once. */
const MELD_READ_PARALLELISM = 2;
/** Bound on one chain read in a reconcile: today's `step` bound on the tombstone probe. */
const PROBE_BOUND_MS = 15_000;

/** The hand-off's own message for a worker that never came up, noted on every entry a pass
 *  could not send for. */
const WORKER_NOT_RUNNING =
  "the funding worker is not running on this host; the purchase cannot start";

/** Today's message for a payment the adapter no longer knows; a 404 never self-heals. */
const MELD_GONE_MESSAGE =
  "We can no longer find this payment. Do not pay again until you check your card statement.";
/** Consecutive "not found" answers before a payment is declared gone: one 404 can be an adapter restart. */
const MELD_GONE_AFTER = 3;

/** The demo deck entered its sandbox this session; a reload leaves it. */
let sandboxEntered = false;

// The client the background Meld reads go through: the adapter named by `VITE_MELD_BASE_URL`,
// built once; null when this build has no adapter, and the reads are skipped.
let defaultMeldStatusClient: MeldClientLike | null | undefined;
function defaultMeldStatusClientFactory(): MeldClientLike | null {
  if (defaultMeldStatusClient === undefined) {
    const baseUrl = import.meta.env.VITE_MELD_BASE_URL as string | undefined;
    // Shared reads, so a 429 holds back the rest of a reconcile's pass.
    defaultMeldStatusClient = baseUrl
      ? shareStatusReads(createMeldClient({ baseUrl, fetchImpl: adapterFetch() }))
      : null;
  }
  return defaultMeldStatusClient;
}
let meldStatusClientFactory: () => MeldClientLike | null = defaultMeldStatusClientFactory;

/** Makes the background Meld reads go through the client `factory` returns; tests inject a fake. */
export function setMeldStatusClientFactory(factory: () => MeldClientLike | null): void {
  meldStatusClientFactory = factory;
}

/** What `getsome:probed` holds per source and trade number: when its empty burner was first and
 *  last read, and whether the read found funds nothing else knew of. */
interface ProbedNumber {
  firstAt: number;
  lastAt: number;
  funded?: true;
}
type ProbedBySource = Record<string, Record<string, ProbedNumber>>;

/** The stored shape is `{ schema: 1, [sourceId]: { [tradeN]: ProbedNumber } }`; anything else
 *  reads as nothing probed. */
function parseProbed(raw: string | null): ProbedBySource {
  if (raw === null) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (typeof parsed !== "object" || parsed === null) return {};
  const { schema, ...sources } = parsed as { schema?: unknown } & ProbedBySource;
  return schema === 1 ? sources : {};
}

const serializeProbed = (sources: ProbedBySource): string =>
  JSON.stringify({ schema: 1, ...sources });

/** `getsome:found-check` holds the time of the last read that completed; anything else reads as
 *  never. */
function parseFoundCheck(raw: string | null): number {
  const at = raw === null ? 0 : Number(raw);
  return Number.isFinite(at) ? at : 0;
}

/** The status kinds whose arrival is written to the host before `observe` resolves. */
const CRITICAL_KINDS = new Set<RequestRecord["status"]["kind"]>([
  "deposit-seen",
  "recovering",
  "settled",
  "cancelled",
  "failed",
  "expired",
  "paid",
  "sent",
]);

/** A top-up that ended with its deposit gone has it on its account again: failed as lost, or, a
 *  direct one, expired. */
function lostDepositBack(previous: RequestRecord, next: RequestRecord): next is TopUpRecord {
  return (
    isTopUp(previous) &&
    isTopUp(next) &&
    endedGone(previous) &&
    next.failure === undefined &&
    next.status.kind === "deposit-seen"
  );
}

/** Ended while its deposit was gone: the worker gave the job up, and the deposit may still land. */
const endedGone = (record: TopUpRecord): boolean =>
  (record.status.kind === "failed" || record.status.kind === "expired") && depositGone(record);

/** A critical change is written to the host before `observe` resolves: the money's first
 *  sighting (a worker step can carry a record from rank 0 straight to converting), a terminal or
 *  side-exit kind, a failure; for a top-up the buyer's submit; for a withdrawal the prompt's
 *  stamp with its id, so a prompt that went out is on the host before the host is asked. */
function isCritical(previous: RequestRecord, next: RequestRecord): boolean {
  if (
    (rankOf(previous) === 0 && rankOf(next) >= 1) ||
    (next.status.kind !== previous.status.kind && CRITICAL_KINDS.has(next.status.kind)) ||
    (previous.failure === undefined && next.failure !== undefined)
  ) {
    return true;
  }
  if (isTopUp(previous) && isTopUp(next)) {
    return (
      (previous.meldSubmittedAt === undefined && next.meldSubmittedAt !== undefined) ||
      (previous.depositSkippedAt === undefined && next.depositSkippedAt !== undefined) ||
      // The recovery fee's prompt, stamped before the host is asked.
      previous.recovery?.payment?.requestedAt !== next.recovery?.payment?.requestedAt ||
      previous.recovery?.payment?.id !== next.recovery?.payment?.id
    );
  }
  if (isWithdrawal(previous) && isWithdrawal(next)) {
    return (
      previous.payment.requestedAt !== next.payment.requestedAt ||
      previous.payment.id !== next.payment.id
    );
  }
  return false;
}

/** The fields an observation changes without moving the record: per-session facts, never
 *  written on their own. A persisted witness is stale by definition. */
const WITNESS_FIELDS: ReadonlySet<string> = new Set(["witnesses", "confirmedAt", "updatedAt"]);

/** True when `next` differs from `current` in the witness fields alone. The reducer keeps every
 *  field it did not touch as the same object, so a per-field `===` is exact. */
function witnessOnly(current: RequestRecord, next: RequestRecord): boolean {
  const fields = new Set([...Object.keys(current), ...Object.keys(next)]);
  for (const field of fields) {
    if (WITNESS_FIELDS.has(field)) continue;
    if (current[field as keyof RequestRecord] !== next[field as keyof RequestRecord]) return false;
  }
  return true;
}

interface Mirror {
  schema: 2;
  writtenAt: number;
  index: RequestRef[];
  records: Record<RequestKey, unknown>;
}

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

const tradeNOf = (record: RequestRecord): number =>
  isTopUp(record) ? (record.tradeN ?? record.ref.tradeN) : record.ref.tradeN;

/** Newest first; the trade number breaks ties. Today's `readAllRequests` order. */
const newestFirst = (a: RequestRecord, b: RequestRecord): number =>
  b.startedAt - a.startedAt || tradeNOf(b) - tradeNOf(a);

/** When a finished record finished: a top-up settled, a withdrawal sent. 0 for one that has not. */
function finishedAtOf(record: RequestRecord): number {
  if (isTopUp(record)) return record.status.kind === "settled" ? record.status.at : 0;
  return record.status.kind === "sent" ? record.status.at : 0;
}

function parseMirror(raw: string): Mirror | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const { schema, records } = parsed as Partial<Mirror>;
  if (schema !== 2 || typeof records !== "object" || records === null) return null;
  return parsed as Mirror;
}

/** Runs `work` over `items` with at most `limit` in flight. */
async function inParallel<T>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const lane = async (): Promise<void> => {
    while (next < items.length) await work(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
}

/** Rank 0–3 in the design's sense: a request the worker is still moving. A withdrawal at
 *  `sending` is on the rail leg, which the worker drives and reads for the provider. */
const WORKER_DRIVEN_KINDS = new Set<RequestRecord["status"]["kind"]>([
  "awaiting-deposit",
  "deposit-seen",
  "converting",
  "recovering",
  "claiming",
  "awaiting-payment",
  "paid",
  "sending",
]);
const isWorkerDriven = (record: RequestRecord): boolean =>
  WORKER_DRIVEN_KINDS.has(record.status.kind);
/** Rank 0–3, or a side exit the worker's verdict can still move: failed or expired. */
const followsWorker = (record: RequestRecord): boolean =>
  isWorkerDriven(record) || record.status.kind === "failed" || record.status.kind === "expired";

/** Why the worker must be handed the request again, or null when it has the job in hand: it has
 *  no job for it (`unknown`), it retired the job after the money was paid (`expired`): a job
 *  that expired, or a withdrawal's job cancelled while the host's sheet was still up and then
 *  approved, whose CASH reached the key after all; or it gave up a deposit as lost that is back
 *  on the account since (`returned`). */
function lostHandoff(record: RequestRecord): "unknown" | "expired" | "returned" | null {
  const { worker } = record.witnesses;
  if (worker === undefined || !isWorkerDriven(record)) return null;
  // A sale the purse has not been asked for has nothing for the worker yet: no CASH will come.
  if (isWithdrawal(record) && saleBeforePurse(record)) return null;
  if (!worker.known) return "unknown";
  if (isWithdrawal(record) && worker.failure === "cancelled" && rankOf(record) >= 1) {
    return "expired";
  }
  if (isTopUp(record) && worker.failure === "deposit-lost") return "returned";
  if (worker.failure !== "expired") return null;
  const paid = isTopUp(record) ? buyerPaid(record) : paymentTaken(record);
  return paid ? "expired" : null;
}

/** A top-up's hand-off with a deposit window that opens at `now`: the worker re-arms a job it
 *  expired on the window of the hand-off it is sent. */
export const withFreshDepositWindow = (
  handoff: WorkerHandoffPayload,
  route: TopUpRecord["route"],
  now: number,
): WorkerHandoffPayload => ({ ...handoff, depositExpiresAt: now + depositWindowFor(route) });

/** What this surface reads of a worker's stored job record. */
type WorkerJob = {
  phase?: string;
  done?: boolean;
  failure?: string;
  lastError?: string;
  lastTickAt?: number | null;
  /** Kept while a submit is out and its answer has not come. */
  submitting?: object | null;
  state?: {
    fundsSeenAt?: number | null;
    depositLeftAt?: number | null;
    emptyReadAt?: number | null;
    heldReadAt?: number | null;
    psmRefusals?: number;
    workedMs?: number;
    xcmSubmitted?: boolean;
    nonceAtSubmit?: number | null;
  };
  claim?: {
    phase?: string;
    amount?: string;
    credited?: string;
    status?: string;
    at?: number;
    registeredAt?: number;
    workedMs?: number;
  } | null;
  txs?: WorkerJobView["txs"];
  depositSeen?: {
    block?: number;
    finalizedAtSeen?: number;
    finalized?: number;
    best?: number;
  } | null;
  priceWaitSince?: number;
  conversion?: {
    preparedAt?: number;
    converted?: { txHash?: string; block?: number; at?: number; workedMs?: number };
  } | null;
  trap?: { amount?: unknown; at?: unknown; claimerHex?: unknown } | null;
  recovery?: {
    phase?: unknown;
    round?: unknown;
    askCash?: unknown;
    minimums?: { minimums?: Record<string, unknown> | null } | null;
    deposit?: unknown;
    route?: object | null;
    depositError?: { at?: unknown; kind?: unknown; round?: unknown } | null;
  } | null;
  // The hand-off the worker keeps, read back when the surface has no record of the job.
  label?: string;
  burnerAddress?: string;
  depositExpiresAt?: number | null;
  settleAmount?: string;
  underlyingAssetId?: number;
  peopleParaId?: number;
  assetHubGenesis?: string;
  peopleGenesis?: string;
  remoteFeeBuffer?: string;
  keepNativeForFees?: string;
  quotedDeposit?: string;
  tier?: unknown;
  external?: unknown;
  feeRate?: unknown;
  exactClaim?: unknown;
  claimIdOffset?: unknown;
  createdAt?: number;
  armedAt?: number;
};

/** Every worker job, keyed by workerSessionId; {} when there are none. Throws when the worker's
 *  blob cannot be read. */
async function readStoredJobs(): Promise<Record<string, WorkerJob>> {
  const raw = await (await getRecordStorage()).read(WORKER_JOBS_KEY);
  return raw === null ? {} : (JSON.parse(raw) as Record<string, WorkerJob>);
}

/** Every worker job, as `readStoredJobs` reads them; {} when the read fails. */
async function readWorkerJobs(): Promise<Record<string, WorkerJob>> {
  try {
    return await readStoredJobs();
  } catch {
    return {};
  }
}

/** The stored job never sent the deposit on: its funding leg is not over, it prepared no submit,
 *  and none is in a block or owed its answer. */
const sentNothingOn = (job: WorkerJob | undefined): boolean =>
  job?.done === false &&
  job.conversion == null &&
  job.submitting == null &&
  job.state?.xcmSubmitted === false &&
  job.state.nonceAtSubmit == null;

/** The job stopped with the deposit still on its account, and the worker moves it no more. */
const stoppedUnsent = (job: WorkerJob): boolean => job.phase === "failed" && sentNothingOn(job);

/** The job can still move money: it has not failed, and its claim has not landed. */
const jobLive = (job: WorkerJob): boolean =>
  job.phase !== "failed" && !(job.done === true && job.claim?.phase === "claimed");

/** The deposit the job followed in a best block, when every field is there. */
function depositSeenOf(job: WorkerJob): DepositInBlock | undefined {
  const seen = job.depositSeen;
  if (
    !isObject(seen) ||
    !isNumber(seen.block) ||
    !isNumber(seen.finalizedAtSeen) ||
    !isNumber(seen.finalized) ||
    !isNumber(seen.best)
  ) {
    return undefined;
  }
  return {
    block: seen.block,
    finalizedAtSeen: seen.finalizedAtSeen,
    finalized: seen.finalized,
    best: seen.best,
  };
}

/** The job's conversion, once prepared, with its transaction when every field is there. */
function conversionOf(job: WorkerJob): WorkerJobView["conversion"] {
  const conversion = job.conversion;
  if (!isObject(conversion) || !isNumber(conversion.preparedAt)) return undefined;
  const tx = conversion.converted;
  const converted: ConvertedTx | undefined =
    isObject(tx) &&
    isString(tx.txHash) &&
    isNumber(tx.block) &&
    isNumber(tx.at) &&
    isNumber(tx.workedMs)
      ? { txHash: tx.txHash, block: tx.block, at: tx.at, workedMs: tx.workedMs }
      : undefined;
  return { preparedAt: conversion.preparedAt, ...(converted === undefined ? {} : { converted }) };
}

const RECOVERY_TOKENS: readonly RecoveryToken[] = ["PAS", "DOTUSD", "USDT", "USDC"];

/** The trap the job found and its recovery, when every field the record needs is there. */
function recoveryOf(job: WorkerJob): WorkerRecoveryView | undefined {
  const { trap, recovery } = job;
  if (
    !isObject(trap) ||
    !isString(trap.amount) ||
    !isNumber(trap.at) ||
    !isString(trap.claimerHex)
  ) {
    return undefined;
  }
  const phase =
    recovery?.phase === "claiming" || recovery?.phase === "done" ? recovery.phase : "funding";
  const priced = isObject(recovery?.minimums) ? recovery.minimums.minimums : undefined;
  let minimums: WorkerRecoveryView["minimums"];
  if (isObject(priced)) {
    minimums = {};
    for (const token of RECOVERY_TOKENS) {
      const figure = priced[token];
      if (isString(figure) || figure === null) minimums[token] = figure;
    }
  }
  const depositUnused = depositUnusedOf(recovery);
  return {
    trappedAmount: trap.amount,
    trappedAt: trap.at,
    claimerHex: trap.claimerHex,
    phase,
    round: isNumber(recovery?.round) ? recovery.round : 0,
    ...(isString(recovery?.askCash) ? { askCash: recovery.askCash } : {}),
    ...(minimums === undefined ? {} : { minimums }),
    ...(isString(recovery?.deposit) ? { deposit: recovery.deposit } : {}),
    ...(isObject(recovery?.route) ? { depositFound: true } : {}),
    ...(depositUnused === undefined ? {} : { depositUnused }),
  };
}

const DEPOSIT_UNUSED_KINDS: readonly DepositUnusedKind[] = ["held", "short", "trapped"];

/** The deposit the worker let go, when it did so in the fee's current round: an earlier
 *  round's is over with that round's ask. */
function depositUnusedOf(recovery: WorkerJob["recovery"]): WorkerRecoveryView["depositUnused"] {
  const error = recovery?.depositError;
  if (!isObject(error) || !isNumber(error.at) || error.round !== recovery?.round) return undefined;
  const kind = DEPOSIT_UNUSED_KINDS.find((k) => k === error.kind);
  return kind === undefined ? undefined : { at: error.at, kind };
}

/** The job as the record's reducer reads it. */
function jobView(job: WorkerJob): WorkerJobView {
  const { claim } = job;
  const depositSeen = depositSeenOf(job);
  const conversion = conversionOf(job);
  const recovery = recoveryOf(job);
  const refusals = job.state?.psmRefusals;
  const workedMs = job.state?.workedMs;
  const leftAt = job.state?.depositLeftAt;
  const readAt = job.state?.emptyReadAt;
  const heldAt = job.state?.heldReadAt;
  const { priceWaitSince } = job;
  return {
    phase: job.phase ?? "",
    done: job.done === true,
    ...(job.failure === undefined ? {} : { failure: job.failure }),
    ...(job.lastError === undefined ? {} : { lastError: job.lastError }),
    fundsSeenAt: job.state?.fundsSeenAt ?? null,
    ...(isNumber(leftAt) ? { depositLeftAt: leftAt } : {}),
    ...(isNumber(readAt) ? { emptyReadAt: readAt } : {}),
    ...(isNumber(heldAt) ? { heldReadAt: heldAt } : {}),
    lastTickAt: job.lastTickAt ?? null,
    ...(isNumber(workedMs) ? { workedMs } : {}),
    claim:
      claim &&
      (claim.phase === "sizing" ||
        claim.phase === "registering" ||
        claim.phase === "claiming" ||
        claim.phase === "claimed")
        ? {
            phase: claim.phase,
            ...(claim.amount === undefined ? {} : { amount: claim.amount }),
            ...(claim.credited === undefined ? {} : { credited: claim.credited }),
            ...(claim.status === undefined ? {} : { status: claim.status }),
            ...(isNumber(claim.registeredAt) ? { registeredAt: claim.registeredAt } : {}),
            ...(isNumber(claim.workedMs) ? { workedMs: claim.workedMs } : {}),
            at: claim.at ?? job.lastTickAt ?? Date.now(),
          }
        : null,
    ...(job.txs === undefined ? {} : { txs: job.txs }),
    ...(isNumber(refusals) && refusals > 0 ? { psmRefusals: refusals } : {}),
    ...(depositSeen === undefined ? {} : { depositSeen }),
    ...(isNumber(priceWaitSince) ? { priceWaitSince } : {}),
    ...(conversion === undefined ? {} : { conversion }),
    ...(recovery === undefined ? {} : { recovery }),
  };
}

/** What this surface reads of a worker's stored withdrawal job. */
type WithdrawJob = {
  phase?: string;
  landed?: boolean;
  done?: boolean;
  failure?: string;
  lastError?: string;
  lastTickAt?: number | null;
  /** The job's key pays the destination itself, once the funds have landed on it. */
  deliver?: unknown;
  state?: {
    fundsSeenAt?: number | null;
    waitingSince?: number | null;
    psmRefusals?: number;
    exit?: unknown;
    /** What the destination received, base units of the landing asset, as a decimal string. */
    received?: unknown;
  };
  /** `paid` and `amount`: the key's payment is out, and what a delivery's sends, as a decimal
   *  string. */
  leg?: { reading?: SwapStatusResult | null; paid?: unknown; amount?: unknown };
  txs?: WithdrawJobView["txs"];
  /** A fiat sale's residue, once the provider was paid, or the whole key of a withdrawal that
   *  ended with its funds still on it. */
  residue?: {
    amount?: unknown;
    returning?: unknown;
    whole?: unknown;
    sessionId?: unknown;
    stuck?: unknown;
  } | null;
  // The hand-off the worker keeps, read back when the surface has no record of the job.
  label?: string;
  keyAddress?: string;
  keyPublicKeyHex?: string;
  amount?: string;
  destination?: { chain?: unknown; asset?: unknown; address?: unknown };
  landingHex?: string;
  rail?: string;
  tier?: unknown;
  external?: unknown;
  feeRate?: unknown;
  minLanding?: unknown;
  assetHubGenesis?: string;
  peopleGenesis?: string;
  peopleParaId?: number;
  assetHubParaId?: number;
  poolAccount?: string;
  slippagePct?: number;
  paymentExpiresAt?: number;
  channel?: {
    id?: unknown;
    address?: unknown;
    openedAt?: unknown;
    expiresAt?: unknown;
    expectedEgress?: unknown;
    amount?: unknown;
  };
  meld?: { baseUrl?: unknown; productId?: unknown; offline?: unknown };
  createdAt?: number;
};

/** Every withdrawal job, keyed by workerSessionId; {} when there are none. */
async function readWithdrawJobs(): Promise<Record<string, WithdrawJob>> {
  try {
    const raw = await (await getRecordStorage()).read(WITHDRAW_JOBS_KEY);
    return raw === null ? {} : (JSON.parse(raw) as Record<string, WithdrawJob>);
  } catch {
    return {};
  }
}

/** What the job's destination received: what the key sent it, once that transfer is out, where
 *  the key pays it, and else what the worker read when the arrival was seen. */
const receivedOf = (job: WithdrawJob): unknown => {
  if (job.deliver !== true) return job.state?.received;
  return job.leg?.paid === true ? job.leg.amount : undefined;
};

/** The withdrawal job as the record's reducer reads it. A sale's residue says whether its CASH
 *  reached the purse, from the funding job that carries it home. */
function withdrawJobView(job: WithdrawJob, residueJob?: WorkerJob): WithdrawJobView {
  const reading = job.leg?.reading;
  const residue = job.residue;
  const received = receivedOf(job);
  return {
    phase: job.phase ?? "",
    // Jobs from before the rail leg carry no `landed`; for them the message was the whole job.
    landed: job.landed === true || job.done === true,
    done: job.done === true,
    ...(reading == null ? {} : { rail: reading }),
    ...(job.failure === undefined ? {} : { failure: job.failure }),
    ...(job.lastError === undefined ? {} : { lastError: job.lastError }),
    fundsSeenAt: job.state?.fundsSeenAt ?? null,
    lastTickAt: job.lastTickAt ?? null,
    ...(isNumber(job.state?.waitingSince) ? { waitingSince: job.state.waitingSince } : {}),
    ...(isNumber(job.state?.psmRefusals) ? { psmRefusals: job.state.psmRefusals } : {}),
    ...(isString(job.tier) ? { tier: job.tier } : {}),
    ...(job.state?.exit === "psm" || job.state?.exit === "pool" ? { exit: job.state.exit } : {}),
    ...(isBaseUnits(received) ? { received } : {}),
    ...(job.txs === undefined ? {} : { txs: job.txs }),
    ...(residue == null ? {} : residueViewOf(residue, residueJob)),
  };
}

/** A whole number of base units, as the worker stores amounts. */
const isBaseUnits = (value: unknown): value is string =>
  typeof value === "string" && /^\d+$/.test(value);

/** A sale's residue as the reducer reads it: an amount of planck, or the whole key. */
function residueViewOf(
  residue: NonNullable<WithdrawJob["residue"]>,
  residueJob: WorkerJob | undefined,
): Pick<WithdrawJobView, "residue"> {
  const whole = residue.whole === true;
  const amount = isString(residue.amount) && /^\d+$/.test(residue.amount) ? residue.amount : null;
  if (!whole && amount === null) return {};
  return {
    residue: {
      ...(amount === null ? {} : { amount }),
      returning: residue.returning === true,
      ...(whole ? { whole: true } : {}),
      ...(residueJob?.claim?.phase === "claimed" ? { returned: true } : {}),
      ...(residue.stuck === true ? { stuck: true } : {}),
    },
  };
}

const isString = (value: unknown): value is string => typeof value === "string";
const isNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);
const isObject = <T extends object>(value: T | null | undefined): value is T =>
  typeof value === "object" && value !== null;

/** A sale's order as the reducer reads it: the adapter's status and, when disclosed, the
 *  provider's deposit terms. */
function saleReadingOf(result: MeldStatusResult): MeldSaleReading {
  const { deposit } = result;
  return {
    status: result.status,
    ...(result.providerStatus === undefined ? {} : { providerStatus: result.providerStatus }),
    ...(result.depositConflictAt === undefined
      ? {}
      : { depositConflictAt: result.depositConflictAt }),
    ...(result.buyerReturnedAt === undefined ? {} : { buyerReturnedAt: result.buyerReturnedAt }),
    ...(deposit === undefined
      ? {}
      : {
          deposit: {
            address: deposit.address,
            amount: deposit.amount,
            currency: deposit.currency,
          },
        }),
  };
}

/** The ref a worker session id names (`<sourceId>:<tradeN>`, then the round's suffix), or null
 *  for anything else. */
function refOfSessionId(sessionId: string): RequestRef | null {
  const separator = sessionId.lastIndexOf(":");
  if (separator <= 0) return null;
  // What follows the source id is written as it is in a ref's key.
  return parseRequestRefKey(`${sessionId.slice(0, separator)}#${sessionId.slice(separator + 1)}`);
}

/** The rail's deposit deadline on the job, or null when the rail gave none. */
const railExpiryOf = (job: WorkerJob): number | null =>
  isNumber(job.depositExpiresAt) && job.depositExpiresAt > 0 ? job.depositExpiresAt : null;

/** Today's `lastQuoteParams` for a source id: the rail and method of a Meld source, the chain and
 *  coin of a direct source, the id itself otherwise. */
function displaySourceOf(sourceId: string): { chain: string; asset: string } {
  const route = routeOf(sourceId);
  if (route !== "crypto") return { chain: "Meld", asset: route === "bank" ? "Bank" : "Card" };
  return sourcePairFor(sourceId) ?? { chain: sourceId, asset: sourceId };
}

/** The hand-off the worker keeps on its job, when every field is there. */
function handoffOf(job: WorkerJob): WorkerHandoffPayload | undefined {
  const {
    label,
    burnerAddress,
    settleAmount,
    underlyingAssetId,
    peopleParaId,
    assetHubGenesis,
    peopleGenesis,
    remoteFeeBuffer,
    keepNativeForFees,
  } = job;
  if (
    !isString(label) ||
    !isString(burnerAddress) ||
    !isString(settleAmount) ||
    !isNumber(underlyingAssetId) ||
    !isNumber(peopleParaId) ||
    !isString(assetHubGenesis) ||
    !isString(peopleGenesis) ||
    !isString(remoteFeeBuffer) ||
    !isString(keepNativeForFees)
  ) {
    return undefined;
  }
  // The route the job was quoted with; a job from before routes were recorded is a pool one.
  let route: ConversionRoute;
  try {
    route = recordedRoute(job);
  } catch {
    return undefined;
  }
  return {
    label,
    burnerAddress,
    depositExpiresAt: railExpiryOf(job) ?? 0,
    settleAmount,
    underlyingAssetId,
    peopleParaId,
    assetHubGenesis,
    peopleGenesis,
    remoteFeeBuffer,
    keepNativeForFees,
    ...(isString(job.quotedDeposit) ? { quotedDeposit: job.quotedDeposit } : {}),
    ...(job.exactClaim === true ? { exactClaim: true } : {}),
    ...(isNumber(job.claimIdOffset) ? { claimIdOffset: job.claimIdOffset } : {}),
    ...route,
  };
}

/** The hand-off the worker keeps on its withdrawal job, when every field is there. */
function withdrawHandoffOf(job: WithdrawJob): WithdrawalHandoffPayload | undefined {
  const { destination, rail } = job;
  const channel = channelOf(job);
  if (
    !isString(job.label) ||
    !isString(job.keyAddress) ||
    !isString(job.keyPublicKeyHex) ||
    !isString(job.amount) ||
    !/^\d+$/.test(job.amount) ||
    !isString(destination?.chain) ||
    !isString(destination?.asset) ||
    !isString(destination?.address) ||
    !isString(job.landingHex) ||
    !isWithdrawalRail(rail) ||
    !isString(job.tier) ||
    !isString(job.assetHubGenesis) ||
    !isString(job.peopleGenesis) ||
    !isNumber(job.peopleParaId) ||
    !isNumber(job.assetHubParaId) ||
    !isString(job.poolAccount) ||
    !isNumber(job.slippagePct) ||
    !isNumber(job.paymentExpiresAt)
  ) {
    return undefined;
  }
  // The sale as the worker keeps it.
  let sale: ConversionRoute;
  try {
    sale = recordedRoute({ tier: job.tier, external: job.external, feeRate: job.feeRate });
  } catch {
    return undefined;
  }
  return {
    label: job.label,
    keyAddress: job.keyAddress,
    keyPublicKeyHex: job.keyPublicKeyHex,
    amount: job.amount,
    destination: {
      chain: destination.chain,
      asset: destination.asset,
      address: destination.address,
    },
    landingHex: job.landingHex,
    rail,
    ...handoffSaleOf(sale),
    ...(isBaseUnits(job.minLanding) ? { minLanding: job.minLanding } : {}),
    assetHubGenesis: job.assetHubGenesis,
    peopleGenesis: job.peopleGenesis,
    peopleParaId: job.peopleParaId,
    assetHubParaId: job.assetHubParaId,
    poolAccount: job.poolAccount,
    slippagePct: job.slippagePct,
    paymentExpiresAt: job.paymentExpiresAt,
    ...(channel === undefined ? {} : { channel }),
    ...(meldOf(job) === undefined ? {} : { meld: meldOf(job)! }),
  };
}

/** The channel a job carries, when every field is there. */
function channelOf(job: WithdrawJob): WithdrawalChannel | undefined {
  const c = job.channel;
  if (
    c === undefined ||
    !isString(c.id) ||
    !isString(c.address) ||
    !isNumber(c.openedAt) ||
    !isNumber(c.expiresAt) ||
    !isString(c.expectedEgress)
  ) {
    return undefined;
  }
  return {
    id: c.id,
    address: c.address,
    openedAt: c.openedAt,
    expiresAt: c.expiresAt,
    expectedEgress: c.expectedEgress,
    ...(isString(c.amount) && /^\d+$/.test(c.amount) ? { amount: c.amount } : {}),
  };
}

/** The adapter a fiat sale's job reads from, as the hand-off gave it. */
function meldOf(job: WithdrawJob): WithdrawalHandoffPayload["meld"] {
  const m = job.meld;
  if (m === undefined || m === null) return undefined;
  if (m.offline === true) return { offline: true };
  if (!isString(m.baseUrl) || m.baseUrl === "") return undefined;
  return { baseUrl: m.baseUrl, ...(isString(m.productId) ? { productId: m.productId } : {}) };
}

/** A withdrawal record for a job the surface has no record of. The prompt happened before the
 *  hand-off, under the first attempt's id, which the key derives again: the host can be asked
 *  about it. Null when the job lacks what a record needs. */
function recordFromWithdrawJob(sessionId: string, job: WithdrawJob): WithdrawalRecord | null {
  const ref = refOfSessionId(sessionId);
  const handoff = withdrawHandoffOf(job);
  if (ref === null || handoff === undefined || !isNumber(job.createdAt)) return null;
  const startedAt = job.createdAt;
  return {
    schema: 2,
    kind: "withdrawal",
    ref,
    rev: 0,
    updatedAt: startedAt,
    startedAt,
    amountHuman: fmtCash(BigInt(handoff.amount)),
    route: withdrawalRouteOf(ref.sourceId),
    destination: handoff.destination,
    key: {
      label: handoff.label,
      address: handoff.keyAddress,
      publicKeyHex: handoff.keyPublicKeyHex,
    },
    payment: {
      attempt: 0,
      requestedAt: startedAt,
      id: paymentIdFor(handoff.keyPublicKeyHex, 0),
    },
    deadline: { paymentExpiresAt: handoff.paymentExpiresAt },
    handoff,
    status: { kind: "awaiting-payment" },
    rail: { provider: handoff.rail, stage: "waiting", updatedAt: startedAt },
    witnesses: {},
  };
}

/** A record for a job the surface has no record of, the "chain knows, cache does not" case; it
 *  renders with generic labels. A found deposit's is a direct deposit of the token its job
 *  converts, whatever its account was first paid with. Null when the job lacks what a record
 *  needs. */
function recordFromJob(sessionId: string, job: WorkerJob): TopUpRecord | null {
  const ref = refOfSessionId(sessionId);
  const { settleAmount, createdAt } = job;
  if (
    ref === null ||
    !isString(settleAmount) ||
    !/^\d+$/.test(settleAmount) ||
    !isNumber(createdAt)
  ) {
    return null;
  }
  const sourceId = effectiveSourceId(ref);
  const startedAt = createdAt;
  const railExpiry = railExpiryOf(job);
  // The default window counts from the arming, as the worker's own expiry does.
  const armedAt = isNumber(job.armedAt) ? job.armedAt : startedAt;
  const handoff = handoffOf(job);
  const found = isFoundDeposit(ref);
  const route = found ? "crypto" : routeOf(sourceId);
  return {
    schema: 2,
    kind: "top-up",
    ref,
    rev: 0,
    updatedAt: startedAt,
    amountHuman: fmtCash(BigInt(settleAmount)),
    ...(found && handoff !== undefined
      ? foundDepositSource(recordedRoute(handoff))
      : displaySourceOf(sourceId)),
    startedAt,
    ...(isString(job.burnerAddress) ? { depositAddress: job.burnerAddress } : {}),
    tradeN: ref.tradeN,
    sourceId,
    ...(railExpiry === null ? {} : { depositExpiresAt: railExpiry }),
    route,
    deadline:
      railExpiry === null
        ? { depositExpiresAt: armedAt + depositWindowFor(route), source: "route" }
        : { depositExpiresAt: railExpiry, source: "rail" },
    ...(handoff === undefined ? {} : { handoff }),
    status: { kind: "awaiting-deposit" },
    rail: {
      provider: found ? "manual" : railProviderOf(sourceId),
      status: "waiting",
      stage: "waiting",
      updatedAt: startedAt,
    },
    witnesses: {},
  };
}

/** A flow slot that can size a record: core wrote the settle amount into it at the start. */
const hasHandoffAmount = (slot: FlowState | null): slot is FlowState & { handoffAmount: string } =>
  slot !== null && slot.handoffAmount !== undefined;

/** A record for a funded burner the surface lost every trace of, from the core flow slot that
 *  started it: the only thing left that knows the amount. Generic labels, like a job's record. */
function recordFromFlowSlot(
  ref: RequestRef,
  address: string,
  slot: FlowState & { handoffAmount: string },
  handoff: WorkerHandoffPayload,
  now: number,
): TopUpRecord {
  const sourceId = effectiveSourceId(ref);
  const startedAt = slot.createdAt;
  const depositAddress = slot.depositAddress ?? address;
  const railExpiry = slot.depositExpiresAt ? slot.depositExpiresAt : null;
  return {
    schema: 2,
    kind: "top-up",
    ref,
    rev: 0,
    updatedAt: now,
    amountHuman: fmtCash(BigInt(slot.handoffAmount)),
    ...displaySourceOf(sourceId),
    startedAt,
    depositAddress,
    tradeN: ref.tradeN,
    sourceId,
    ...(railExpiry === null ? {} : { depositExpiresAt: railExpiry }),
    route: routeOf(sourceId),
    deposit: {
      address: depositAddress,
      amount: slot.depositAmount ?? "0",
      formatted: slot.depositFormatted ?? "",
      assetSymbol: slot.depositAssetSymbol ?? "",
      expiresAt: railExpiry ?? 0,
    },
    deadline:
      railExpiry === null
        ? { depositExpiresAt: startedAt + depositWindowFor(routeOf(sourceId)), source: "route" }
        : { depositExpiresAt: railExpiry, source: "rail" },
    handoff,
    status: { kind: "awaiting-deposit" },
    rail: {
      provider: railProviderOf(sourceId),
      status: "waiting",
      stage: "waiting",
      updatedAt: startedAt,
    },
    witnesses: {},
  };
}

export const useRequestsStore = defineStore("requests", () => {
  const entries = shallowRef<Readonly<Record<RequestKey, RequestEntry>>>({});
  /** A mirror with today's schema was read into memory. */
  const hydrated = ref(false);
  /** A reconcile has read the host's records, whatever it found. */
  const hostReadDone = ref(false);
  const storage = ref<"ok" | "unavailable">("ok");
  /** Reads before this instant no longer count as confirmation; reset on return from a long
   *  background stint. */
  const sessionEpoch = ref(requestsNow());
  /** A reconcile pass is running. */
  const reconcilingNow = ref(false);
  /** The store's second hand, advanced while the page is visible and an unfinished record
   *  exists; a settled record's freshness does not depend on time. */
  const tick = ref(requestsNow());
  /** The demo deck's sandbox: records live in memory alone and nothing outside is read or told. */
  const sandboxed = ref(false);

  const records = computed(() => Object.values(entries.value).map((entry) => entry.record));
  const open = computed(() => records.value.filter((record) => record.status.kind !== "cancelled"));
  /** The open records in list order, newest first. */
  const openRecords = computed(() => [...open.value].sort(newestFirst));
  const topUps = computed(() => records.value.filter(isTopUp));
  const openTopUps = computed(() => openRecords.value.filter(isTopUp));
  const withdrawals = computed(() => records.value.filter(isWithdrawal));
  const openWithdrawals = computed(() => openRecords.value.filter(isWithdrawal));
  const freshness = computed<Record<RequestKey, Freshness>>(() => {
    const out: Record<RequestKey, Freshness> = {};
    for (const record of records.value) {
      out[requestRefKey(record.ref)] = freshnessOf(
        record,
        tick.value,
        sessionEpoch.value,
        reconcilingNow.value,
      );
    }
    return out;
  });

  const get = (ref: RequestRef): RequestRecord | undefined =>
    entries.value[requestRefKey(ref)]?.record;
  const has = (ref: RequestRef): boolean => entries.value[requestRefKey(ref)] !== undefined;
  /** Trade `n` under `sourceId` has left a trace: a record in memory or a job in the worker's
   *  blob. A number with a trace is never given to a new request. */
  async function hasTrace(sourceId: string, n: number): Promise<boolean> {
    if (has(requestRefOf(sourceId, n))) return true;
    const jobs = isWithdrawSourceId(sourceId) ? await readWithdrawJobs() : await readWorkerJobs();
    return jobs[workerSessionId({ sourceId, tradeN: n })] !== undefined;
  }

  function setEntry(key: RequestKey, entry: RequestEntry): void {
    entries.value = { ...entries.value, [key]: entry };
  }
  function patchEntry(key: RequestKey, patch: (entry: RequestEntry) => RequestEntry): void {
    const entry = entries.value[key];
    if (entry !== undefined) setEntry(key, patch(entry));
  }
  function dropEntry(key: RequestKey): void {
    const { [key]: _gone, ...rest } = entries.value;
    entries.value = rest;
  }

  // One serial queue per key: reads, observations and writes of a record never interleave.
  const queues = new Map<RequestKey, Promise<unknown>>();
  function enqueue<T>(key: RequestKey, task: () => Promise<T>): Promise<T> {
    const previous = queues.get(key) ?? Promise.resolve();
    // A failed predecessor never blocks the queue.
    const run = previous.catch(() => undefined).then(task);
    queues.set(key, run);
    void run
      .finally(() => {
        if (queues.get(key) === run) queues.delete(key);
      })
      .catch(() => undefined);
    return run;
  }

  /** The open records plus the most recently finished, as one synchronous blob. */
  function writeMirror(): void {
    const all = records.value;
    const kept: Record<RequestKey, RequestRecord> = {};
    for (const record of all) {
      if (!isFinished(record)) kept[requestRefKey(record.ref)] = record;
    }
    const finished = all
      .filter(isFinished)
      .sort((a, b) => finishedAtOf(b) - finishedAtOf(a))
      .slice(0, MIRROR_SETTLED_LIMIT);
    for (const record of finished) kept[requestRefKey(record.ref)] = record;
    const mirror: Mirror = {
      schema: 2,
      writtenAt: requestsNow(),
      index: all.map((record) => record.ref),
      records: kept,
    };
    writeMirrorSync(JSON.stringify(mirror));
  }

  /** Reads the mirror into memory without touching an entry already there. */
  function hydrateFromMirror(): void {
    const raw = readMirrorSync();
    if (raw === null) return;
    const mirror = parseMirror(raw);
    if (mirror === null) return;
    const now = requestsNow();
    const next: Record<RequestKey, RequestEntry> = { ...entries.value };
    for (const [key, stored] of Object.entries(mirror.records)) {
      if (next[key] !== undefined) continue;
      const ref = parseRequestRefKey(key);
      if (ref === null) continue;
      const record = migrateRecord(stored, ref, now);
      if (record !== null) next[key] = { record, pendingWrite: false };
    }
    entries.value = next;
    hydrated.value = true;
    syncTick();
  }

  /** Writes the entry's record to the host store. False when the write failed: the entry then
   *  carries `persistError` and stays pending for the next observation or reconcile. */
  async function writeHost(key: RequestKey): Promise<boolean> {
    const entry = entries.value[key];
    if (entry === undefined || !entry.pendingWrite) return true;
    const { record } = entry;
    try {
      const store = await getRecordStorage();
      await store.write(requestKey(record.ref), JSON.stringify(record));
    } catch (e) {
      const persistError = messageOf(e);
      patchEntry(key, (current) => ({ ...current, persistError }));
      devLog("requests", `record write failed for ${key}: ${persistError}`, undefined, "warn");
      reportFailure("storage-failed", {
        reason: reasonOf(e),
        error: e,
        context: { key, message: persistError },
      });
      return false;
    }
    patchEntry(key, (current) => {
      const { persistError: _cleared, ...written } = current;
      // A change that landed during the write keeps its own pending write.
      return written.record === record ? { ...written, pendingWrite: false } : written;
    });
    return true;
  }

  // Non-critical changes reach the host after a trailing window per key; a critical one at once.
  const coalesced = new Map<RequestKey, ReturnType<typeof setTimeout>>();
  function cancelCoalesced(key: RequestKey): void {
    const timer = coalesced.get(key);
    if (timer !== undefined) clearTimeout(timer);
    coalesced.delete(key);
  }
  function scheduleWrite(key: RequestKey): void {
    cancelCoalesced(key);
    coalesced.set(
      key,
      setTimeout(() => {
        coalesced.delete(key);
        void enqueue(key, () => writeHost(key));
      }, COALESCE_MS),
    );
  }
  /** Fires every pending coalesced write now. */
  function flush(): Promise<void> {
    const keys = [...coalesced.keys()];
    for (const key of keys) cancelCoalesced(key);
    return Promise.all(keys.map((key) => enqueue(key, () => writeHost(key)))).then(() => {});
  }

  /** Replaces the entry's record: the mirror at once, the host now when the change is critical
   *  and after the coalescing window otherwise. Runs inside the key's queue. */
  async function commit(key: RequestKey, next: RequestRecord, critical: boolean): Promise<void> {
    const previous = entries.value[key]?.record;
    patchEntry(key, (entry) => ({ ...entry, record: next, pendingWrite: true }));
    if (previous) requestChanged(previous, next);
    writeMirror();
    if (critical) {
      cancelCoalesced(key);
      await writeHost(key);
    } else {
      scheduleWrite(key);
    }
  }

  /** Adds a new record: memory and the mirror at once, then the host record and the index entry,
   *  both awaited. Throws when the key already has a record. */
  async function create(ref: RequestRef, record: RequestRecord): Promise<void> {
    const key = requestRefKey(ref);
    if (entries.value[key] !== undefined) throw new Error(`request ${key} already has a record`);
    setEntry(key, { record, pendingWrite: true });
    writeMirror();
    syncTick();
    await enqueue(key, async () => {
      if (!(await writeHost(key))) {
        throw new Error(entries.value[key]?.persistError ?? "record write failed");
      }
      await mutateIndex((current) => [...current, ref]);
    });
  }

  /** Moves a record by one observation. A key with no record is left alone. A witness-only
   *  change reaches memory alone: the rev stays, nothing is written. */
  function observe(ref: RequestRef, observation: Observation): Promise<void> {
    const key = requestRefKey(ref);
    if (entries.value[key] === undefined) return Promise.resolve();
    return enqueue(key, async () => {
      const entry = entries.value[key];
      if (entry === undefined) return;
      const reduced = reduce(entry.record, observation);
      if (reduced === entry.record) return;
      if (witnessOnly(entry.record, reduced)) {
        patchEntry(key, (current) => ({ ...current, record: reduced }));
        return;
      }
      const next = { ...reduced, rev: entry.record.rev + 1 };
      await commit(key, next, isCritical(entry.record, next));
      if (lostDepositBack(entry.record, next)) void resumeLostDeposit(ref, next);
    });
  }

  /** A top-up whose deposit was lost sees it on its account again: the worker gave the job up, so
   *  the hand-off is sent again, hosted, and the worker re-arms it to convert the deposit. */
  async function resumeLostDeposit(ref: RequestRef, record: TopUpRecord): Promise<void> {
    if (!isHosted() || record.handoff === undefined) return;
    const key = requestRefKey(ref);
    try {
      const { getStorageWorkerManager } = await import("~~/lib/worker-rpc");
      const sessionId = workerSessionId(ref);
      await sendHandoff(getStorageWorkerManager(), sessionId, record.handoff);
      patchEntry(key, ({ handoffError: _cleared, ...sent }) => sent);
    } catch (e) {
      const handoffError = messageOf(e);
      devLog("requests", `${key} could not re-arm the worker: ${handoffError}`, undefined, "warn");
      patchEntry(key, (current) => ({ ...current, handoffError }));
    }
    syncJobPoll();
  }

  /** Notes on a top-up's record something no observation carries: the core slot it expects is
   *  gone. A withdrawal has no core slot and is left alone. */
  function flag(ref: RequestRef, note: string): Promise<void> {
    const key = requestRefKey(ref);
    if (entries.value[key] === undefined) return Promise.resolve();
    return enqueue(key, async () => {
      const entry = entries.value[key];
      if (entry === undefined || !isTopUp(entry.record)) return;
      const { record } = entry;
      const conflict = { source: "core" as const, note, at: requestsNow() };
      const witnesses = { ...record.witnesses, conflict };
      await commit(key, { ...record, rev: record.rev + 1, witnesses }, false);
    });
  }

  /** Stores the hand-off a legacy record was started without, so no later re-send needs a world.
   *  Observation-free, like `flag`. */
  function setHandoff(ref: RequestRef, handoff: WorkerHandoffPayload): Promise<void> {
    const key = requestRefKey(ref);
    if (entries.value[key] === undefined) return Promise.resolve();
    return enqueue(key, async () => {
      const entry = entries.value[key];
      if (entry === undefined || !isTopUp(entry.record)) return;
      const { record } = entry;
      await commit(key, { ...record, rev: record.rev + 1, handoff }, false);
    });
  }

  /** Deletes the record from the host store, memory and the index: the tombstone reap's
   *  deletion, and that of a found deposit let go. */
  function remove(ref: RequestRef): Promise<void> {
    const key = requestRefKey(ref);
    return enqueue(key, async () => {
      cancelCoalesced(key);
      const store = await getRecordStorage();
      await store.clear(requestKey(ref));
      dropEntry(key);
      writeMirror();
      syncTick();
      await mutateIndex((current) => current.filter((r) => !sameRequestRef(r, ref)));
    });
  }

  /** Every index change runs here, one at a time: read, change, write. */
  let indexLock: Promise<unknown> = Promise.resolve();
  function mutateIndex(change: (current: RequestRef[]) => RequestRef[]): Promise<void> {
    const run = async () => {
      const store = await getRecordStorage();
      const current = parseRequestIndex(await store.read(REQUEST_INDEX_KEY));
      await store.write(REQUEST_INDEX_KEY, serializeRequestIndex(change(current)));
    };
    // A failed change must not wedge the chain: the next one runs regardless.
    const next = indexLock.then(run, run);
    indexLock = next.catch(() => {});
    return next;
  }

  /** The worker's job for a record, as the record's reducer reads it: the funding blob for a
   *  top-up, the withdrawal blob for a withdrawal. */
  function jobObservation(
    record: RequestRecord,
    blobs: WorkerBlobs,
    sessionId: string,
    now: number,
  ): Observation {
    if (isTopUp(record)) {
      const job = blobs.jobs[sessionId];
      return { source: "worker", at: now, job: job ? jobView(job) : null };
    }
    const job = blobs.withdrawJobs[sessionId];
    // The funding job the worker opened to bring a sale's residue home, under the id it names.
    const residueId = job?.residue?.sessionId;
    const residueJob = isString(residueId) ? blobs.jobs[residueId] : undefined;
    return {
      source: "worker",
      at: now,
      withdrawJob: job ? withdrawJobView(job, residueJob) : null,
    };
  }

  type WorkerBlobs = { jobs: Record<string, WorkerJob>; withdrawJobs: Record<string, WithdrawJob> };

  /** Reconcile step 2, and the poll's tick: one read of each of the worker's blobs; every record
   *  the worker can still move observes its job (`known: false` without one), and a job with no
   *  record gets one, created from the job and then observed with it. Returns the jobs read, so
   *  the chain step works from the same blobs. */
  async function observeWorkerJobs(now: number): Promise<WorkerBlobs> {
    const [jobs, withdrawJobs] = await Promise.all([readWorkerJobs(), readWithdrawJobs()]);
    const blobs: WorkerBlobs = { jobs, withdrawJobs };
    const known = new Set<string>();
    const observed: Promise<void>[] = [];
    for (const record of records.value) {
      const { ref } = record;
      const sessionId = workerSessionId(ref);
      known.add(sessionId);
      if (!followsWorker(record)) continue;
      observed.push(observe(ref, jobObservation(record, blobs, sessionId, now)));
    }
    const adopt = (sessionId: string, record: RequestRecord): void => {
      observed.push(
        create(record.ref, record)
          .then(() => observe(record.ref, jobObservation(record, blobs, sessionId, now)))
          .catch((e: unknown) => {
            devLog(
              "requests",
              `record for worker job ${sessionId} failed: ${messageOf(e)}`,
              undefined,
              "warn",
            );
          }),
      );
    };
    for (const [sessionId, job] of Object.entries(jobs)) {
      // A cancelled request whose record is gone must not come back as a pending row.
      if (!job || known.has(sessionId) || job.failure === "cancelled") continue;
      const record = recordFromJob(sessionId, job);
      // Nor a found deposit let go with its money still on the account.
      if (record === null || (isFoundDeposit(record.ref) && stoppedUnsent(job))) continue;
      adopt(sessionId, record);
    }
    for (const [sessionId, job] of Object.entries(withdrawJobs)) {
      if (!job || known.has(sessionId) || job.failure === "cancelled") continue;
      const record = recordFromWithdrawJob(sessionId, job);
      if (record !== null) adopt(sessionId, record);
    }
    await Promise.all(observed);
    return blobs;
  }

  /** The key of the request on screen. Its own world hands it to the worker; the hand-off step
   *  leaves it alone. */
  const foreground = ref<RequestKey | null>(null);
  const foregroundEntry = computed<RequestEntry | null>(() =>
    foreground.value === null ? null : (entries.value[foreground.value] ?? null),
  );
  /** The top-up on screen; null when the foreground is a withdrawal or nothing. The on-ramp's
   *  screens read their views from it. */
  const foregroundRecord = computed<TopUpRecord | null>(() => {
    const record = foregroundEntry.value?.record;
    return record !== undefined && isTopUp(record) ? record : null;
  });
  /** The withdrawal on screen; null when the foreground is a top-up or nothing. */
  const foregroundWithdrawal = computed<WithdrawalRecord | null>(() => {
    const record = foregroundEntry.value?.record;
    return record !== undefined && isWithdrawal(record) ? record : null;
  });
  function setForeground(ref: RequestRef | null): void {
    foreground.value = ref === null ? null : requestRefKey(ref);
    setTelemetryTag("request.key", foreground.value ?? undefined);
    // The Meld poll follows the request on screen; another one taking the screen ends it, and the
    // reconcile reads the old one from then on.
    if (meldPoll !== null && meldPoll.key !== foreground.value) stopMeldPoll();
  }

  /** An error the record cannot carry: a hand-off the worker refused, or a faucet transfer that
   *  failed, write nothing to the record, yet the screen shows them. Cleared when a drive starts
   *  and when the foreground leaves. */
  const transientError = ref<{ message: string; source: "handoff" | "faucet" } | null>(null);
  function setTransientError(
    value: { message: string; source: "handoff" | "faucet" } | null,
  ): void {
    transientError.value = value;
    if (value?.source === "handoff") {
      reportFailure("handoff-failed", {
        reason: reasonOf(value.message),
        context: { message: value.message, key: foreground.value ?? "none" },
      });
    }
  }
  /** A line about the request on screen the record does not carry (a reconnect, a retry). */
  const fundingNotice = ref<string | null>(null);

  // What the screens read of the request on screen, all derived from its record.
  const phase = computed(() => (foregroundRecord.value ? phaseLike(foregroundRecord.value) : null));
  /** Whether a deposit has been seen for the request on screen. */
  const fundsSeen = computed(() =>
    foregroundRecord.value ? fundsSeenOf(foregroundRecord.value) : false,
  );
  const fundingStep = computed(() =>
    foregroundRecord.value ? fundingStepOf(foregroundRecord.value) : null,
  );
  const fundingError = computed(
    () =>
      transientError.value?.message ??
      foregroundRecord.value?.failure?.message ??
      (foregroundRecord.value?.status.kind === "expired" ? DEPOSIT_EXPIRED_REASON : null),
  );
  const claimStage = computed<"prompted" | "crediting" | null>(() => {
    const record = foregroundRecord.value;
    if (record === null || !claimingOf(record)) return null;
    return record.claimed !== undefined ? "crediting" : "prompted";
  });
  /** The claimed amount; a full burner sweep, so it may exceed the typed amount. */
  const claimedBase = computed(() => {
    const claimed = foregroundRecord.value?.claimed;
    return claimed === undefined ? null : BigInt(claimed);
  });
  /** What the claim is registered for, while the top-up is claiming: the figure before the host
   *  credits it. */
  const registeredBase = computed(() => {
    const record = foregroundRecord.value;
    const amount = record?.status.kind === "claiming" ? record.claimAmount : undefined;
    return amount === undefined ? null : BigInt(amount);
  });
  /** True while a claim is in flight: the host's sheet is up, or the credit is being verified. */
  const claiming = computed(() =>
    foregroundRecord.value ? claimingOf(foregroundRecord.value) : false,
  );
  /** The worker refused the hand-off of the request on screen, which still awaits its deposit and
   *  is handed over again on a later pass: the screen shows it delayed, never failed. */
  const handoffRefused = computed(
    () =>
      foregroundRecord.value?.status.kind === "awaiting-deposit" &&
      transientError.value?.source === "handoff",
  );
  /** The request on screen still waits for its deposit, with nothing seen and nothing ended. A
   *  refused hand-off does not end the wait: the buyer still needs the payment details. */
  const awaitingDeposit = computed(
    () => foregroundRecord.value?.status.kind === "awaiting-deposit",
  );
  /** The timelines the list and the journey show, so that a top-up on both never moves back. */
  const topUpTimelineOf = createTopUpTimelines();
  /** The withdrawals' timelines, shared by the list and the journey the same way. */
  const withdrawalTimelineOf = createWithdrawalTimelines();
  /** The timeline of the top-up on screen at `now`, delayed while its hand-off is refused. */
  function foregroundTimeline(now: number): JourneyTimeline | undefined {
    const record = foregroundRecord.value;
    if (record === null) return undefined;
    const timeline = topUpTimelineOf(record, now);
    return handoffRefused.value ? handoffPending(timeline) : timeline;
  }

  // The Meld poll's views, read from the record on screen.
  /** The Meld payment's stage: `waiting` while the buyer is on the provider's page, `receiving`
   *  once the buyer left it, `complete` when settled. */
  const meldStage = computed(() =>
    foregroundRecord.value ? meldStageOf(foregroundRecord.value) : null,
  );
  /** The rail has the money for the request on screen. What the buyer is still told to do, and
   *  what they can still call off, both end here. */
  const railSeen = computed(() =>
    foregroundRecord.value ? railSawPayment(foregroundRecord.value) : false,
  );
  /** The adapter's reason for a failed Meld payment. Null unless `meldStage === 'failed'`. */
  const meldFailureMessage = computed<string | null>(() => {
    const record = foregroundRecord.value;
    return record?.rail.stage === "failed" ? (record.rail.failure?.message ?? null) : null;
  });
  /** The ending's own code (`refunded`, `declined`, `cancelled`, `unobserved`, …) as the rail
   *  reported it. Null unless the rail failed. It decides whether a fresh attempt is safe to
   *  offer: `unobserved` means the rail could not tell whether the buyer was charged. */
  const meldFailureCode = computed<string | null>(() => {
    const record = foregroundRecord.value;
    return record?.rail.stage === "failed" ? (record.rail.failure?.code ?? null) : null;
  });
  /** True when the failure is a refund (money taken then returned), not a plain decline. */
  const meldRefunded = computed(() => meldFailureCode.value === "refunded");
  /** True once the buyer finished on the provider's page. */
  const meldSubmitted = computed(() => foregroundRecord.value?.meldSubmittedAt !== undefined);
  /** True once the provider sent the buyer back from its page, paid or not. */
  const meldReturned = computed(() => foregroundRecord.value?.meldReturnedAt !== undefined);
  /** Demo only: true once Skip was pressed for the request on screen, so it is never offered again. */
  const depositSkipped = computed(() => foregroundRecord.value?.depositSkippedAt !== undefined);
  /** True once the buyer submitted or the payment completed and the journey took over from the
   *  provider's page. */
  const meldHandedOff = computed(() =>
    foregroundRecord.value ? meldHandedOffOf(foregroundRecord.value) : false,
  );
  /** The rail filed a transaction for the request on screen that the buyer has not been seen to
   *  pay, and its pay page is still open: the way back to it stays up. */
  const meldAwaitingBuyer = computed(() =>
    foregroundRecord.value ? meldAwaitingBuyerOf(foregroundRecord.value, tick.value) : false,
  );

  // The foreground clock: while the request on screen awaits its deposit, one clock observation a
  // second lets the reducer expire it at its deadline. Witness-only ticks cost nothing.
  let foregroundClock: ReturnType<typeof setInterval> | null = null;
  function startForegroundClock(): void {
    if (foregroundClock !== null) return;
    foregroundClock = setInterval(() => {
      const record = foregroundRecord.value;
      if (record !== null) void observe(record.ref, { source: "clock", at: requestsNow() });
    }, 1_000);
  }
  function stopForegroundClock(): void {
    if (foregroundClock === null) return;
    clearInterval(foregroundClock);
    foregroundClock = null;
  }
  // The deposit watch: while the request on screen awaits its deposit, or has it seen but not yet
  // read final on the burner, the app follows its burner at each best and each finalized block.
  // The app is the early witness of the deposit, before or after a provider's word, and its own
  // finalized read confirms it. Hosted only; it ends once the deposit is final on the burner or
  // the request moves past it, and runs again for as long as the worker holds the deposit for the
  // price. A failed subscription is tried again while its request stays on screen, after a wait
  // that doubles with each failure in a row.
  let depositWatch: {
    key: RequestKey;
    unsubscribe: (() => void) | null;
    stopped: boolean;
  } | null = null;
  /** The failures in a row of the watch on one request, and the try pending after the last. */
  let depositRetry: {
    key: RequestKey;
    failures: number;
    timer: ReturnType<typeof setTimeout> | null;
  } | null = null;
  const foregroundAwaiting = (): boolean =>
    foregroundRecord.value?.status.kind === "awaiting-deposit";
  /** The request on screen awaits its deposit, has it seen but not yet final on the burner, or
   *  lost it to a fork: it may still land. Or its worker holds the deposit for the price: what
   *  the account holds is what the buyer is offered. */
  function foregroundFollowsDeposit(): boolean {
    const record = foregroundRecord.value;
    if (record === null) return false;
    const { kind } = record.status;
    return (
      kind === "awaiting-deposit" ||
      (kind === "deposit-seen" && record.observedAt?.["final-on-burner"] === undefined) ||
      endedGone(record) ||
      priceWaitSinceOf(record) !== undefined
    );
  }
  /** The tier a request's deposit arrives on, from what its record froze at quote time: it fixes
   *  the asset the burner is read in. A number with no record is read as a pool one. */
  const depositRouteOf = (ref: RequestRef): ConversionRoute => {
    const record = get(ref);
    return record !== undefined && isTopUp(record) ? conversionRouteOf(record) : { tier: "pool" };
  };
  function startDepositWatch(): void {
    if (sandboxed.value) return;
    const record = foregroundRecord.value;
    if (record === null || !foregroundFollowsDeposit()) return;
    const { ref } = record;
    const key = requestRefKey(ref);
    if (depositWatch !== null) {
      if (depositWatch.key === key) return;
      stopDepositWatch();
    }
    // A try still pending is owed no more: it was this start, or for a request no longer on screen,
    // whose failures this one does not carry, even while that try loads the chain module.
    if (depositRetry?.timer != null) {
      clearTimeout(depositRetry.timer);
      depositRetry.timer = null;
    }
    if (depositRetry !== null && depositRetry.key !== key) depositRetry = null;
    // Claimed before the subscription lands, so a second start while it is pending is a no-op.
    const watching = { key, unsubscribe: null as (() => void) | null, stopped: false };
    depositWatch = watching;
    const sourceId = effectiveSourceId(ref);
    // The subscription's own error is the chain client's; a subscribe that rejected failed before
    // it, deriving the account or dialing, and a failed dial is not cached.
    const failed = (e: unknown, fromClient: boolean): void => {
      if (watching.stopped) return;
      devLog(
        "requests",
        `deposit watch for ${sourceId}#${ref.tradeN} failed: ${messageOf(e)}`,
        undefined,
        "warn",
      );
      dropDepositWatch();
      retryDepositWatch(key, fromClient);
    };
    const clientFailed = (e: unknown): void => failed(e, true);
    // Only a change is observed, since the watch emits at every block; each finality on its own.
    // Any reading shows the subscription alive, which ends its failures in a row.
    const last: Partial<Record<Finality, string>> = {};
    const changed = (finality: Finality, reading: string): boolean => {
      if (watching.stopped) return false;
      if (depositRetry?.key === key) depositRetry = null;
      if (last[finality] === reading) return false;
      last[finality] = reading;
      return true;
    };
    void import("~~/lib/coinage-live")
      .then((live) => {
        if (isDirectDeposit(record)) {
          // A Polkadot deposit is read in every direct token and followed until the request moves
          // on: a short or wrong-token deposit keeps it waiting, and the rest can still arrive.
          return live.watchDirectTradeBurner(
            sourceId,
            ref.tradeN,
            depositRouteOf(ref),
            ({ held, stray }, finality) => {
              if (!changed(finality, `${held}|${stray?.asset ?? ""}|${stray?.amount ?? ""}`)) {
                return;
              }
              void observe(
                ref,
                chainReading(
                  held,
                  requestsNow(),
                  finality,
                  stray === null ? null : { asset: stray.asset, amount: stray.amount.toString() },
                ),
              );
            },
            clientFailed,
          );
        }
        return live.watchTradeBurner(
          sourceId,
          ref.tradeN,
          depositRouteOf(ref),
          (free, finality) => {
            if (changed(finality, free.toString())) {
              void observe(ref, chainReading(free, requestsNow(), finality));
            }
          },
          clientFailed,
        );
      })
      .then(
        (unsubscribe) => {
          if (watching.stopped) unsubscribe();
          else watching.unsubscribe = unsubscribe;
        },
        (e: unknown) => failed(e, false),
      );
  }
  /** Starts the watch over again after a request took new terms: its token may have changed, and
   *  the balance it already read has to be read again against the new gate. */
  function restartDepositWatch(): void {
    stopDepositWatch();
    syncDepositWatch();
  }
  /** Stops the watch with any try pending, and forgets its failures. */
  function stopDepositWatch(): void {
    clearDepositRetry();
    dropDepositWatch();
  }
  /** Lets the subscription go, and nothing else. */
  function dropDepositWatch(): void {
    if (depositWatch === null) return;
    const watching = depositWatch;
    depositWatch = null;
    watching.stopped = true;
    watching.unsubscribe?.();
  }
  function clearDepositRetry(): void {
    if (depositRetry?.timer != null) clearTimeout(depositRetry.timer);
    depositRetry = null;
  }
  /** Tries the watch on `key` again after its latest failure, while its request stays on screen.
   *  From the second failure in a row on, when the client failed it, the Asset Hub client is
   *  dialed afresh first: a client that died stays cached, and every try on it would fail the
   *  same way. Other failures leave the client to the reads that share it. */
  function retryDepositWatch(key: RequestKey, fromClient: boolean): void {
    const failures = (depositRetry?.key === key ? depositRetry.failures : 0) + 1;
    clearDepositRetry();
    const wait = Math.min(DEPOSIT_WATCH_RETRY_MS * 2 ** (failures - 1), DEPOSIT_WATCH_RETRY_MAX_MS);
    const retry: NonNullable<typeof depositRetry> = { key, failures, timer: null };
    retry.timer = setTimeout(() => {
      retry.timer = null;
      if (failures < 2 || !fromClient) {
        syncDepositWatch();
        return;
      }
      void import("~~/lib/host-chain").then(({ evictChain, ASSET_HUB }) => {
        // Stopped or started over while the module loaded: this try is no longer owed.
        if (depositRetry !== retry) return;
        evictChain(ASSET_HUB);
        syncDepositWatch();
      });
    }, wait);
    depositRetry = retry;
  }
  /** The watch follows the request on screen until its deposit is final on the burner, hosted,
   *  and not otherwise. */
  function syncDepositWatch(): void {
    if (isHosted() && foregroundFollowsDeposit()) startDepositWatch();
    else stopDepositWatch();
  }
  watch(
    () => (foregroundAwaiting() ? foreground.value : null),
    (awaitingKey) => {
      if (awaitingKey !== null) startForegroundClock();
      else stopForegroundClock();
    },
    { immediate: true },
  );
  watch(
    () => (foregroundFollowsDeposit() ? foreground.value : null),
    () => syncDepositWatch(),
    { immediate: true },
  );

  /** The request on screen is gone: the clock, the deposit watch and the polls stop, no key is
   *  foreground, and what the screen showed beside the record goes with it. */
  function leave(): void {
    stopForegroundClock();
    stopDepositWatch();
    stopMeldPoll();
    stopSalePoll();
    stopPaymentPoll();
    setForeground(null);
    transientError.value = null;
    fundingNotice.value = null;
  }

  /** `work` settled within `ms`, or why not: its failure, or the bound. */
  type Bounded<T> = { ok: true; value: T } | { ok: false; reason: string };
  /** One read of the host's word on a payment. */
  type HostPaymentReading = { status: HostPaymentStatus; reason?: string; actualClaimed?: string };
  function bounded<T>(label: string, ms: number, work: () => Promise<T>): Promise<Bounded<T>> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expiry = new Promise<Bounded<T>>((resolve) => {
      timer = setTimeout(
        () => resolve({ ok: false, reason: `${label} did not answer in time` }),
        ms,
      );
    });
    const outcome = new Promise<T>((resolve) => resolve(work())).then(
      (value): Bounded<T> => ({ ok: true, value }),
      (e: unknown): Bounded<T> => ({ ok: false, reason: `${label} failed: ${messageOf(e)}` }),
    );
    return Promise.race([outcome, expiry]).finally(() => clearTimeout(timer));
  }

  /** The job's own money observation: it saw funds, or it is past waiting for them. */
  const jobHasFunds = (job: WorkerJobView): boolean =>
    job.fundsSeenAt !== null ||
    (job.phase !== "starting" && job.phase !== "await-native" && job.phase !== "failed");

  /** The last look before a cancel. A record past its deposit (anyone saw it: the provider's
   *  report counts) refuses at once, with nothing read. Otherwise the burner and the worker's job
   *  are each read within `CANCEL_CONFIRM_MS`: funds in either refuse the cancel and reach the
   *  record as the read that found them; a read that did not answer leaves the cancel
   *  unconfirmed. */
  async function cancel(
    ref: RequestRef,
    opts: { readBurner: () => Promise<bigint> },
  ): Promise<"ok" | "refused" | "unconfirmed"> {
    const record = get(ref);
    // A withdrawal's last look is its own: the key and the host's payment.
    if (record !== undefined && (!isTopUp(record) || rankOf(record) >= 1)) return "refused";
    // A direct deposit that arrived short or in another token is on the account already; the
    // burner read below only sees the picked token, so it would call the account empty.
    if (record?.depositMismatch !== undefined) return "refused";
    const at = requestsNow();
    const [burner, jobs] = await Promise.all([
      bounded("the burner read", CANCEL_CONFIRM_MS, opts.readBurner),
      bounded("the worker job read", CANCEL_CONFIRM_MS, readWorkerJobs),
    ]);
    if (burner.ok && burner.value > 0n) {
      await observe(ref, {
        source: "chain",
        at,
        burnerNative: burner.value.toString(),
        finality: "best",
        via: "pre-cancel",
      });
      return "refused";
    }
    const job = jobs.ok ? jobs.value[workerSessionId(ref)] : undefined;
    if (job) {
      const view = jobView(job);
      if (jobHasFunds(view)) {
        await observe(ref, { source: "worker", at, job: view });
        return "refused";
      }
    }
    for (const read of [burner, jobs]) {
      if (!read.ok) {
        devLog("requests", `cancel unconfirmed: ${read.reason}`, undefined, "warn");
        return "unconfirmed";
      }
    }
    return "ok";
  }

  /** Asks the worker to stop a top-up's job, and applies the job it left as the worker's word.
   *  True when the job stopped: it waited for its deposit or held it on the price, with nothing
   *  submitted, and the deposit is the buyer's to move. False when a conversion is out, which the
   *  worker leaves running. Throws when the worker did not answer or its job could not be read. */
  async function stopJob(ref: RequestRef): Promise<boolean> {
    const sessionId = workerSessionId(ref);
    const { getStorageWorkerManager } = await import("~~/lib/worker-rpc");
    await getStorageWorkerManager().call("cancelFunding", { sessionId });
    // The worker stores the job before it answers.
    const job = (await readWorkerJobs())[sessionId];
    if (job === undefined) throw new Error(`the worker has no job ${sessionId} to read`);
    const view = jobView(job);
    await observe(ref, { source: "worker", at: requestsNow(), job: view });
    return view.phase === "failed";
  }

  /** Whether the buyer emptied the top-up's own account: a read within `CANCEL_CONFIRM_MS` found
   *  nothing in any direct token, and the job read after it still sent nothing on, since the
   *  worker stores a submit before it leaves. A read that failed or did not answer leaves that
   *  unknown: not emptied. A found deposit's account is judged on its own token alone: another
   *  one there is what an earlier top-up left. */
  async function depositTakenBack(ref: RequestRef, sessionId: string): Promise<boolean> {
    const sourceId = effectiveSourceId(ref);
    const read = await bounded("the deposit read", CANCEL_CONFIRM_MS, async () => {
      const { readDirectTradeBurner } = await import("~~/lib/coinage-live");
      return readDirectTradeBurner(sourceId, ref.tradeN, depositRouteOf(ref));
    });
    if (!read.ok) {
      devLog("requests", `retry goes on: ${read.reason}`, undefined, "warn");
      return false;
    }
    if (read.value.held !== 0n || (read.value.stray !== null && !isFoundDeposit(ref))) return false;
    return sentNothingOn((await readWorkerJobs())[sessionId]);
  }

  /** A user retry: only a recoverably failed record whose failure the worker's job, or core's
   *  own failed witness, confirms is moved back into the pipeline. A failure the job confirms
   *  first has the stored hand-off re-sent, hosted: the deposit is in, and the worker re-arms a
   *  failed job on a re-sent hand-off; left alone, its next read would fail the record again. A
   *  direct deposit's is sent with a fresh deposit window: the worker re-arms the job on the
   *  hand-off's own, and past the stored one it would end a wait on the price at once. A hand-off
   *  that could not be sent is noted on the entry and the record stays failed. The job poll runs
   *  again once the record moves. A direct deposit that failed in its conversion with nothing sent
   *  on has its account read first: found empty, nothing is re-sent, since the worker would wait
   *  out a whole deposit window for money the buyer took back, and the top-up ends as expired. */
  async function retry(ref: RequestRef): Promise<boolean> {
    const record = get(ref);
    if (
      record === undefined ||
      !isTopUp(record) ||
      record.status.kind !== "failed" ||
      !record.status.recoverable
    ) {
      return false;
    }
    const sessionId = workerSessionId(ref);
    const jobs = await readWorkerJobs();
    const job = jobs[sessionId];
    const confirmedByJob =
      job !== undefined &&
      job.phase === "failed" &&
      (job.failure === "shortfall" ||
        job.failure === "timeout" ||
        job.failure === "claim" ||
        job.failure === "held" ||
        pausedOnPrice(record));
    if (!confirmedByJob && record.witnesses.core?.phase !== "failed") {
      devLog(
        "requests",
        "retry ignored: the failure is not confirmed as recoverable",
        undefined,
        "warn",
      );
      return false;
    }
    if (confirmedByJob && isHosted()) {
      const key = requestRefKey(ref);
      if (
        isDirectDeposit(record) &&
        record.failure?.step === "swap" &&
        sentNothingOn(job) &&
        (await depositTakenBack(ref, sessionId))
      ) {
        devLog("requests", `retry for ${key} found its deposit taken back`, undefined, "warn");
        await observe(ref, { source: "user", at: requestsNow(), event: "deposit-taken-back" });
        return false;
      }
      try {
        if (record.handoff === undefined) throw new Error("the record has no stored hand-off");
        const handoff = isDirectDeposit(record)
          ? withFreshDepositWindow(record.handoff, record.route, requestsNow())
          : record.handoff;
        const { getStorageWorkerManager } = await import("~~/lib/worker-rpc");
        await sendHandoff(getStorageWorkerManager(), sessionId, handoff);
        patchEntry(key, ({ handoffError: _cleared, ...sent }) => sent);
      } catch (e) {
        const handoffError = messageOf(e);
        devLog(
          "requests",
          `retry for ${key} could not re-arm the worker: ${handoffError}`,
          undefined,
          "warn",
        );
        patchEntry(key, (current) => ({ ...current, handoffError }));
        return false;
      }
    }
    await observe(ref, { source: "user", at: requestsNow(), event: "retry" });
    syncJobPoll();
    return true;
  }

  /** The top-ups whose claim fee the page is asking the host for right now: their stamps are
   *  answered by the request itself, not read back meanwhile. */
  const recoveryAsks = new Set<RequestKey>();

  /**
   * Asks the purse for a trapped top-up's claim fee, under an id derived from the top-up's own key
   * and the attempt, stamped on the record before the host is asked. The host shows its sheets
   * to the page and answers through the request itself: a refusal is applied as the host's word,
   * so the journey says so and offers the other way; the Cash reaching the account is the
   * worker's to report. A refused attempt, or one the worker's round has moved past, is followed
   * by the next; one the host turned out not to know is asked again under its own id.
   */
  async function requestRecoveryPayment(
    ref: RequestRef,
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    const record = get(ref);
    if (record === undefined || !isTopUp(record) || record.status.kind !== "recovering") {
      return { ok: false, reason: "The top-up is not being recovered." };
    }
    const { recovery } = record;
    if (recovery?.askCash === undefined) {
      return { ok: false, reason: "The recovery fee is not known yet. Try again in a moment." };
    }
    if (!isHosted())
      return { ok: false, reason: "Only the Polkadot App can pay from the balance." };
    const key = requestRefKey(ref);
    if (recoveryAsks.has(key)) return { ok: false, reason: "Your balance is already being asked." };
    const previous = recovery.payment;
    // A refused attempt, one the purse paid short, or one the worker's round moved past is over;
    // the next ask is a fresh attempt under its own id. An attempt that failed for a reason that
    // was not the host's refusal, a dropped connection with the sheet up, may well have been
    // paid: it is asked again under its own id, which a host that paid it answers as known.
    const refused = previous?.status === "failed" && previous.refusal !== "other";
    const attempt =
      previous === undefined
        ? 0
        : refused || previous.status === "partiallyClaimed" || paymentOutOfRound(recovery)
          ? previous.attempt + 1
          : previous.attempt;
    // A found deposit's ids start past those of every earlier request on its account.
    const idHex = recoveryPaymentIdFor(recovery.claimerHex, claimIdOffsetOf(ref) + attempt);
    // The ask is on record before the stamp, so no poll reads the host between the two, and let
    // go on every way out of here that does not reach the host.
    recoveryAsks.add(key);
    let live: typeof import("~~/lib/withdraw-live");
    try {
      // The host's module before the stamp: a stamp with no host ask behind it would read as a
      // payment still waiting for its answer.
      live = await import("~~/lib/withdraw-live");
      await observe(ref, {
        source: "user",
        at: requestsNow(),
        event: "payment-requested",
        attempt,
        id: idHex,
        round: recovery.round,
      });
      // The stamp is the record's word that the purse may be asked: the record still recovering,
      // with this attempt stamped. A record that moved on meanwhile keeps an older stamp of the
      // same attempt, which is no word.
      const stamped = get(ref);
      if (
        stamped === undefined ||
        !isTopUp(stamped) ||
        stamped.status.kind !== "recovering" ||
        stamped.recovery?.payment?.attempt !== attempt ||
        stamped.recovery.payment.requestedAt === undefined
      ) {
        recoveryAsks.delete(key);
        return { ok: false, reason: "The top-up is no longer waiting for the fee." };
      }
    } catch (e) {
      recoveryAsks.delete(key);
      throw e;
    }
    const burnerAddress = burnerAddressOf(record) ?? "";
    // The request resolves after the user's decision on the host's sheets, so it is started and
    // left to run; both answers reach the record as the host's word, and the host's status is
    // read back from then on until it is final.
    void live
      .requestKeyPayment({
        idHex,
        amount: BigInt(recovery.askCash),
        key: { address: burnerAddress, publicKeyHex: recovery.claimerHex as `0x${string}` },
      })
      .then(() =>
        observe(ref, {
          source: "host",
          at: requestsNow(),
          payment: { attempt, status: "processing" },
        }),
      )
      .catch(async (e: unknown) => {
        const refused = e instanceof live.PaymentRefusedError;
        const reason = refused ? e.message : messageOf(e);
        devLog("requests", `recovery fee for ${key} refused: ${reason}`, undefined, "warn");
        await observe(ref, {
          source: "host",
          at: requestsNow(),
          payment: { attempt, status: "failed", reason, refusal: refused ? e.refusal : "other" },
        });
      })
      .finally(() => {
        recoveryAsks.delete(key);
        syncPaymentPoll();
      });
    return { ok: true };
  }

  /** The buyer picked the token to send for a trapped top-up's claim fee: the deposit screen
   *  opens on it, and the top-up opens on that screen again. */
  function pickRecoveryToken(ref: RequestRef, token: RecoveryToken): Promise<void> {
    return observe(ref, {
      source: "user",
      at: requestsNow(),
      event: "recovery-token-picked",
      token,
    });
  }

  /** The buyer finished on the provider's page; the stamp is on the host before this resolves. */
  function markMeldSubmitted(ref: RequestRef): Promise<void> {
    return observe(ref, { source: "user", at: requestsNow(), event: "meld-submitted" });
  }

  /** Demo Skip was pressed; the stamp is on the host before this resolves, so a re-open never
   *  offers Skip again for this request. */
  function markDepositSkipped(ref: RequestRef): Promise<void> {
    return observe(ref, { source: "user", at: requestsNow(), event: "deposit-skipped" });
  }

  // The withdrawal's payment. The surface has the worker prompt the purse under an id it derived;
  // the record is stamped with the attempt and its id on the host before the prompt goes out.

  /** The purse is about to be prompted for attempt `attempt` under `id`. */
  function markPaymentRequested(ref: RequestRef, attempt: number, id: string): Promise<void> {
    return observe(ref, {
      source: "user",
      at: requestsNow(),
      event: "payment-requested",
      attempt,
      id,
    });
  }

  /** The host payment whose word is still pending for `record`, under a known id: a
   *  withdrawal's while it awaits its payment; a trapped top-up's claim fee while the host has
   *  not answered finally, unless the page is asking for it right now. */
  function pendingHostPayment(record: RequestRecord): HostPayment | null {
    if (isWithdrawal(record)) {
      return record.status.kind === "awaiting-payment" && record.payment.id !== undefined
        ? record.payment
        : null;
    }
    const payment = record.recovery?.payment;
    if (record.status.kind !== "recovering" || payment?.id === undefined) return null;
    if (payment.status !== undefined && payment.status !== "processing") return null;
    return recoveryAsks.has(requestRefKey(record.ref)) ? null : payment;
  }

  /** One read of the host's word on a payment, applied as the host's observation. Nothing to
   *  read before a prompt; a read that fails changes nothing. */
  async function observePaymentStatus(ref: RequestRef): Promise<"ok" | "skipped" | "failed"> {
    const record = get(ref);
    const payment =
      record === undefined
        ? undefined
        : isWithdrawal(record)
          ? record.payment
          : record.recovery?.payment;
    if (payment?.id === undefined) return "skipped";
    const { attempt, id } = payment;
    const at = requestsNow();
    try {
      const { readPaymentStatus } = await import("~~/lib/withdraw-live");
      const reading = await readPaymentStatus(id);
      await observe(ref, { source: "host", at, payment: { attempt, ...reading } });
      return "ok";
    } catch (e) {
      devLog(
        "requests",
        `payment status read for ${requestRefKey(ref)} failed: ${messageOf(e)}`,
        undefined,
        "warn",
      );
      return "failed";
    }
  }

  /** The last look before a withdrawal's cancel. A record past its payment, or whose payment the
   *  host has in hand, refuses at once. Otherwise the key's CASH and, once a prompt went out, the
   *  host's status are each read within `CANCEL_CONFIRM_MS`: money in either refuses the cancel
   *  and reaches the record as the read that found it; a read that did not answer leaves the
   *  cancel unconfirmed. */
  async function cancelWithdrawal(
    ref: RequestRef,
    opts: { readKeyCash: () => Promise<bigint> },
  ): Promise<"ok" | "refused" | "unconfirmed"> {
    const record = get(ref);
    if (record === undefined || !isWithdrawal(record)) return "refused";
    if (rankOf(record) >= 1 || paymentTaken(record)) return "refused";
    const at = requestsNow();
    const { attempt, id } = record.payment;
    // A sale asks its purse only once the provider has named its deposit address, so one never
    // asked has sent its key nothing: a People that cannot be reached does not hold up a cancel
    // during KYC. Any other withdrawal takes its last look at the key.
    const saleNeverAsked =
      record.sale !== undefined &&
      attempt === 0 &&
      id === undefined &&
      record.payment.requestedAt === undefined;
    const [key, host] = await Promise.all([
      saleNeverAsked
        ? Promise.resolve<Bounded<bigint>>({ ok: true, value: 0n })
        : bounded("the key read", CANCEL_CONFIRM_MS, opts.readKeyCash),
      id === undefined
        ? Promise.resolve<Bounded<HostPaymentReading | null>>({ ok: true, value: null })
        : bounded("the payment status read", CANCEL_CONFIRM_MS, async () => {
            const { readPaymentStatus } = await import("~~/lib/withdraw-live");
            return readPaymentStatus(id);
          }),
    ]);
    if (key.ok && key.value > 0n) {
      await observe(ref, {
        source: "chain",
        at,
        keyCash: key.value.toString(),
        finality: "best",
        via: "pre-cancel",
      });
      return "refused";
    }
    if (host.ok && host.value !== null) {
      await observe(ref, { source: "host", at, payment: { attempt, ...host.value } });
      if (paymentTaken({ payment: { ...record.payment, ...host.value } })) return "refused";
    }
    for (const read of [key, host]) {
      if (!read.ok) {
        devLog("requests", `cancel unconfirmed: ${read.reason}`, undefined, "warn");
        return "unconfirmed";
      }
    }
    return "ok";
  }

  /** Re-arms the worker's job for `ref` through `tell`, hosted. A worker that could not be told
   *  leaves its reason on the record, and nothing moves. */
  async function tellWithdrawWorker(
    ref: RequestRef,
    what: string,
    tell: (
      live: typeof import("~~/lib/withdraw-live"),
      worker: StorageWorker,
      sessionId: string,
    ) => Promise<unknown>,
  ): Promise<boolean> {
    const key = requestRefKey(ref);
    try {
      const [{ getStorageWorkerManager }, live] = await Promise.all([
        import("~~/lib/worker-rpc"),
        import("~~/lib/withdraw-live"),
      ]);
      await tell(live, getStorageWorkerManager(), workerSessionId(ref));
      patchEntry(key, ({ handoffError: _cleared, ...sent }) => sent);
      return true;
    } catch (e) {
      const handoffError = messageOf(e);
      devLog(
        "requests",
        `${what} for ${key} could not re-arm the worker: ${handoffError}`,
        undefined,
        "warn",
      );
      patchEntry(key, (current) => ({ ...current, handoffError }));
      return false;
    }
  }

  /** The user's retry, once the worker is re-armed: noted on the record, which moves back into
   *  the pipeline, and the job poll synced to it. */
  async function noteWithdrawalRetry(ref: RequestRef): Promise<true> {
    await observe(ref, { source: "user", at: requestsNow(), event: "retry" });
    syncJobPoll();
    return true;
  }

  /** A user retry of a failed withdrawal. A payment that failed gets a fresh attempt for the
   *  surface to prompt; a conversion that failed has its hand-off re-sent, hosted, so the worker
   *  re-arms the job, and is moved back into the pipeline. */
  async function retryWithdrawal(ref: RequestRef): Promise<boolean> {
    const record = get(ref);
    if (
      record === undefined ||
      !isWithdrawal(record) ||
      record.status.kind !== "failed" ||
      !record.status.recoverable
    ) {
      return false;
    }
    if (record.failure?.step !== "payment" && isHosted()) {
      const told = await tellWithdrawWorker(ref, "retry", (live, worker, sessionId) =>
        live.sendWithdrawHandoff(worker, sessionId, record.handoff),
      );
      if (!told) return false;
    }
    return noteWithdrawalRetry(ref);
  }

  /** The user's switch of a withdrawal the PSM will not redeem to the pool: the worker's job sells
   *  the CASH on its Asset Hub account through the pool instead, for the same stable, and is
   *  re-armed. The hand-off is kept as it is: the CASH left People under its sale, and the worker
   *  refuses a changed tier. The worker alone holds the pool to `minLanding`, the least of the
   *  figure the user was shown for the switch. Only a `held` failure admits it. */
  async function switchWithdrawalToPool(ref: RequestRef, minLanding: bigint): Promise<boolean> {
    const record = get(ref);
    if (
      record === undefined ||
      !isWithdrawal(record) ||
      record.status.kind !== "failed" ||
      record.failure?.kind !== "held"
    ) {
      return false;
    }
    if (isHosted()) {
      const told = await tellWithdrawWorker(ref, "pool switch", (live, worker, sessionId) =>
        live.switchWithdrawToPool(worker, sessionId, minLanding),
      );
      if (!told) return false;
    }
    return noteWithdrawalRetry(ref);
  }

  // Consecutive "not found" answers per request, on screen or in the background.
  const meldNotFound = new Map<RequestKey, number>();

  /** One read of the provider's status for `ref`, applied as the provider's observation: the
   *  result, `gone` on the `MELD_GONE_AFTER`th consecutive 404 (terminal, with today's message),
   *  `not-found` on an earlier 404, `unreachable` on any other error, logged against the
   *  `failures` the caller has counted so far. */
  async function observeMeldStatus(
    ref: RequestRef,
    client: MeldClientLike,
    fundingRequestId: string,
    failures = 0,
  ): Promise<"ok" | "gone" | "not-found" | "unreachable"> {
    const at = requestsNow();
    const key = requestRefKey(ref);
    try {
      const result = await getMeldStatus(client, fundingRequestId);
      meldNotFound.delete(key);
      await observe(ref, {
        source: "provider",
        provider: "meld",
        at,
        result,
        delayed: result.delayed === true,
        ...(result.buyerReturnedAt === undefined
          ? {}
          : { buyerReturnedAt: result.buyerReturnedAt }),
      });
      return "ok";
    } catch (e) {
      const httpStatus = (e as { status?: number } | null)?.status;
      if (httpStatus === 404) {
        const notFound = (meldNotFound.get(key) ?? 0) + 1;
        if (notFound < MELD_GONE_AFTER) {
          meldNotFound.set(key, notFound);
          devLog(
            "meld",
            `status for ${fundingRequestId} not found (${String(notFound)}/${String(MELD_GONE_AFTER)})`,
            undefined,
            "warn",
          );
          await observe(ref, { source: "provider", provider: "meld", at, unreachable: true });
          return "not-found";
        }
        meldNotFound.delete(key);
        devLog(
          "meld",
          `status poll got a terminal 404 for ${fundingRequestId}, stopping`,
          e,
          "error",
        );
        await observe(ref, {
          source: "provider",
          provider: "meld",
          at,
          gone: true,
          message: MELD_GONE_MESSAGE,
        });
        return "gone";
      }
      meldNotFound.delete(key);
      // A 401 is an auth problem on this side and retries with the other transients.
      if (httpStatus === 401) {
        devLog(
          "meld",
          `status poll unauthorized for ${fundingRequestId}; check VITE_ADAPTER_AUTH / VITE_MELD_PRODUCT_ID. Retrying; the payment is NOT being declared failed`,
          e,
          "error",
        );
      }
      const failed = failures + 1;
      if (failed >= 5) {
        devLog(
          "meld",
          `status poll has failed ${String(failed)} times for ${fundingRequestId}`,
          e,
          "error",
        );
      } else {
        devLog("meld", "status poll failed (will retry)", e, "warn");
      }
      await observe(ref, { source: "provider", provider: "meld", at, unreachable: true });
      return "unreachable";
    }
  }

  let meldPoll: { key: RequestKey; stop(): void; pause(): void; resume(): void } | null = null;

  /** Polls the provider's status for the Meld request on screen every `MELD_POLL_MS`, one poll
   *  at a time, until its rail is delivered or failed, the payment is gone, or the record is
   *  removed. Starting it again for the same request is a no-op; for another request it replaces
   *  the running poll. */
  function startMeldPoll(ref: RequestRef, client: MeldClientLike, fundingRequestId: string): void {
    if (sandboxed.value) return;
    const key = requestRefKey(ref);
    if (meldPoll?.key === key) return;
    stopMeldPoll();
    let stopped = false;
    let paused = false;
    let inFlight = false;
    let failures = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const clearTimer = (): void => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
    };
    meldPoll = {
      key,
      stop() {
        stopped = true;
        clearTimer();
      },
      pause() {
        paused = true;
        clearTimer();
      },
      resume() {
        if (!paused) return;
        paused = false;
        void tick();
      },
    };
    // The record may still be on its way to the store when the first tick runs; only a record
    // that was seen and has since gone ends the poll.
    let seen = false;
    const finished = (): boolean => {
      const record = entries.value[key]?.record;
      if (record === undefined) return seen;
      seen = true;
      return record.rail.stage === "delivered" || record.rail.stage === "failed";
    };
    // One read at a time: a resume while a read is in flight leaves the scheduling to it.
    const tick = async (): Promise<void> => {
      if (stopped || paused || inFlight) return;
      inFlight = true;
      const outcome = await observeMeldStatus(ref, client, fundingRequestId, failures);
      inFlight = false;
      failures = outcome === "ok" ? 0 : failures + 1;
      if (stopped || paused) return;
      if (outcome === "gone" || finished()) {
        stopMeldPoll();
        return;
      }
      // Each failure in a row doubles the wait, so a 429 is not answered with more reads. A 404
      // keeps the cadence: the count toward `gone` is timed by it.
      const delay =
        outcome === "not-found"
          ? MELD_POLL_MS
          : Math.min(MELD_POLL_MS * 2 ** failures, MELD_POLL_MAX_MS);
      timer = setTimeout(() => void tick(), delay);
    };
    void tick();
  }
  function stopMeldPoll(): void {
    meldPoll?.stop();
    meldPoll = null;
  }

  // A fiat sale's order, read by the page until the purse is asked: on screen by the poll below
  // while the seller is in KYC, off screen by the reconcile, whose reads also catch an order that
  // ends after its address was named but before the seller came back. Once the purse is asked the
  // worker follows the sale and these reads stop.

  /** The sale on the record is still waiting for its purse to be asked. */
  const saleWaiting = (record: RequestRecord | undefined): record is WithdrawalRecord =>
    record !== undefined && isWithdrawal(record) && saleBeforePurse(record);

  // Consecutive "not found" answers per sale; the adapter losing a sale never heals.
  const saleNotFound = new Map<RequestKey, number>();

  /** One read of a sale's order, applied as the provider's observation. A read that fails changes
   *  nothing, but the `MELD_GONE_AFTER`th consecutive 404 ends the sale: nothing was asked of the
   *  purse, and there is no order left to pay. */
  async function observeSaleStatus(
    ref: RequestRef,
    client: MeldClientLike,
    fundingRequestId: string,
  ): Promise<"ok" | "failed"> {
    const at = requestsNow();
    const key = requestRefKey(ref);
    try {
      // A sale's reading is checked against Meld's code for its asset, so the table is read first,
      // here and only here: the rest of the reconcile, top-ups and CASH withdrawals included,
      // never waits on the adapter. Unread, the sale is left for the next pass rather than judged
      // against no code.
      await ensureMeldAssets(client);
      const result = await client.getStatus(fundingRequestId);
      saleNotFound.delete(key);
      await observe(ref, { source: "provider", provider: "meld", at, sale: saleReadingOf(result) });
      return "ok";
    } catch (e) {
      if ((e as { status?: number } | null)?.status === 404) {
        const notFound = (saleNotFound.get(key) ?? 0) + 1;
        saleNotFound.set(key, notFound);
        if (notFound >= MELD_GONE_AFTER) {
          saleNotFound.delete(key);
          await observe(ref, {
            source: "provider",
            provider: "meld",
            at,
            sale: { status: "unobserved" },
          });
          return "ok";
        }
      }
      devLog(
        "meld",
        `sale read for ${fundingRequestId} failed (will retry): ${messageOf(e)}`,
        undefined,
        "warn",
      );
      return "failed";
    }
  }

  let salePoll: {
    key: RequestKey;
    timer: ReturnType<typeof setTimeout> | null;
    paused: boolean;
    resume(): void;
  } | null = null;

  /** Reads the sale on screen every `MELD_POLL_MS`, one read at a time, until its purse is asked.
   *  `client` is the one the sale was opened with, which for the offline sale holds its script.
   *  Starting it again for the same request is a no-op. */
  function startSalePoll(ref: RequestRef, client: MeldClientLike): void {
    if (sandboxed.value) return;
    const key = requestRefKey(ref);
    if (salePoll?.key === key) return;
    stopSalePoll();
    let inFlight = false;
    const poll = {
      key,
      timer: null as ReturnType<typeof setTimeout> | null,
      paused: false,
      resume() {
        if (!poll.paused) return;
        poll.paused = false;
        void tick();
      },
    };
    salePoll = poll;
    const tick = async (): Promise<void> => {
      if (salePoll !== poll || poll.paused || inFlight) return;
      const record = entries.value[key]?.record;
      if (!saleWaiting(record)) {
        stopSalePoll();
        return;
      }
      inFlight = true;
      await observeSaleStatus(ref, client, record.sale!.fundingRequestId);
      inFlight = false;
      if (salePoll !== poll || poll.paused) return;
      if (!saleWaiting(entries.value[key]?.record)) {
        stopSalePoll();
        return;
      }
      poll.timer = setTimeout(() => void tick(), MELD_POLL_MS);
    };
    void tick();
  }
  function pauseSalePoll(): void {
    if (salePoll === null) return;
    salePoll.paused = true;
    if (salePoll.timer !== null) clearTimeout(salePoll.timer);
    salePoll.timer = null;
  }
  function stopSalePoll(): void {
    pauseSalePoll();
    salePoll = null;
  }

  /** Reconcile's sale step, hosted only: one read of every sale off screen whose purse has not
   *  been asked. Skipped when this build has no adapter. */
  async function readBackgroundSaleStatuses(): Promise<void> {
    if (sandboxed.value) return;
    if (!isHosted()) return;
    const client = meldStatusClientFactory();
    if (client === null) return;
    const pending = withdrawals.value.filter(
      (record) => saleWaiting(record) && requestRefKey(record.ref) !== foreground.value,
    );
    await inParallel(pending, MELD_READ_PARALLELISM, async (record) => {
      await observeSaleStatus(record.ref, client, record.sale!.fundingRequestId);
    });
  }

  // The payment poll: while the request on screen has a host payment pending under a known id,
  // a withdrawal's or a trapped top-up's claim fee, the host's status is read every
  // PAYMENT_POLL_MS, one read at a time. The key's CASH is the worker's to see; this poll only
  // brings the host's own word forward.
  let paymentPoll: { key: RequestKey; timer: ReturnType<typeof setTimeout> | null } | null = null;
  const foregroundAwaitingPayment = (): { ref: RequestRef; payment: HostPayment } | null => {
    // The request on screen of either kind: a withdrawal's payment or a top-up's claim fee.
    const record = foregroundEntry.value?.record;
    if (record === undefined) return null;
    const payment = pendingHostPayment(record);
    return payment === null ? null : { ref: record.ref, payment };
  };
  function startPaymentPoll(): void {
    if (sandboxed.value) return;
    const pending = foregroundAwaitingPayment();
    if (pending === null) return;
    const key = requestRefKey(pending.ref);
    if (paymentPoll?.key === key) return;
    stopPaymentPoll();
    const poll = { key, timer: null as ReturnType<typeof setTimeout> | null };
    paymentPoll = poll;
    const tick = async (): Promise<void> => {
      if (paymentPoll !== poll) return;
      // A fee the page is asking for right now is answered by the request, not read back: the
      // poll steps aside and the request's end starts it again.
      if (recoveryAsks.has(key)) {
        stopPaymentPoll();
        return;
      }
      await observePaymentStatus(pending.ref);
      if (paymentPoll !== poll) return;
      const still = foregroundAwaitingPayment();
      if (still === null || requestRefKey(still.ref) !== key) {
        stopPaymentPoll();
        return;
      }
      poll.timer = setTimeout(() => void tick(), PAYMENT_POLL_MS);
    };
    void tick();
  }
  function stopPaymentPoll(): void {
    if (paymentPoll === null) return;
    if (paymentPoll.timer !== null) clearTimeout(paymentPoll.timer);
    paymentPoll = null;
  }
  /** The poll follows the withdrawal on screen while it awaits its payment, and not otherwise. */
  function syncPaymentPoll(): void {
    if (foregroundAwaitingPayment() !== null) startPaymentPoll();
    else stopPaymentPoll();
  }
  watch(
    () => foregroundAwaitingPayment()?.payment.id ?? null,
    () => syncPaymentPoll(),
    { immediate: true },
  );

  /**
   * The provider's word can still move the record: it awaits or has seen its deposit, or it ended
   * without the provider's final word and a late "received" can still re-open it, until the
   * payment watch is out.
   *
   * A cancelled request is asked about for the same reason the others are. Cancelling withdraws
   * the pay page; it does not recall a transfer already sent, and the adapter keeps watching the
   * row precisely so it can still report where that money went. Dropping the question here is how
   * a settled or refunded transfer went unnoticed.
   */
  function meldCanMove(record: TopUpRecord): boolean {
    const { status, rail } = record;
    switch (status.kind) {
      case "awaiting-deposit":
      case "deposit-seen":
        return true;
      case "expired":
      case "failed":
      case "cancelled":
        return rail.stage !== "failed" && requestsNow() <= paymentWatchUntil(record);
      default:
        return false;
    }
  }

  /** Reconcile's provider step, hosted only: one status read for every Meld request off screen
   *  that the provider can still move. Skipped when this build has no adapter. */
  async function readBackgroundMeldStatuses(): Promise<void> {
    if (sandboxed.value) return;
    if (!isHosted()) return;
    const client = meldStatusClientFactory();
    if (client === null) return;
    const pending = topUps.value.flatMap((record) => {
      const { meldFundingRequestId: fundingRequestId, ref } = record;
      return fundingRequestId === undefined ||
        record.rail.provider !== "meld" ||
        !meldCanMove(record) ||
        requestRefKey(ref) === foreground.value ||
        // The foreground meld poll's own id, which foreground.value can drift from (stale/null).
        requestRefKey(ref) === meldPoll?.key
        ? []
        : [{ ref, fundingRequestId }];
    });
    await inParallel(pending, MELD_READ_PARALLELISM, async ({ ref, fundingRequestId }) => {
      await observeMeldStatus(ref, client, fundingRequestId);
    });
  }

  /** A burner's balance as the chain's own sighting of the request, at a best block unless the
   *  watch read it final. A direct deposit's watch passes what it found in the other direct tokens
   *  too. */
  const chainReading = (
    free: bigint,
    at: number,
    finality: Finality = "best",
    stray?: StrayDeposit | null,
  ): Observation => ({
    source: "chain",
    at,
    burnerNative: free.toString(),
    finality,
    via: "probe",
    ...(stray === undefined ? {} : { stray }),
  });
  /** A withdrawal key's CASH as the chain's own sighting of the request. */
  const keyReading = (cash: bigint, at: number): Observation => ({
    source: "chain",
    at,
    keyCash: cash.toString(),
    finality: "best",
    via: "probe",
  });

  /** Reconcile's host step, hosted only: one status read for every request off screen with a
   *  host payment pending under a known id, a withdrawal's or a trapped top-up's claim fee. The
   *  foreground's own poll covers the one on screen. */
  async function readPaymentStatuses(): Promise<void> {
    if (sandboxed.value) return;
    if (!isHosted()) return;
    const pending = records.value.filter(
      (record) =>
        pendingHostPayment(record) !== null && requestRefKey(record.ref) !== foreground.value,
    );
    await inParallel(pending, MELD_READ_PARALLELISM, async (record) => {
      await observePaymentStatus(record.ref);
    });
  }

  /** Reconcile's chain step for withdrawals, hosted only: every key nothing else is watching is
   *  read, each read bounded, a failed read changing nothing. (a) A cancelled or expired
   *  withdrawal: CASH resurrects it; a cancelled one confirmed empty past its window and grace is
   *  removed. (b) An unpaid withdrawal whose worker is unknown, stale or not running. (a) runs on
   *  boot and return only, (b) every time. */
  async function readWithdrawKeys(reason: string, now: number, blobs: WorkerBlobs): Promise<void> {
    if (sandboxed.value) return;
    if (!isHosted()) return;
    if (withdrawals.value.length === 0) return;
    const [{ probeWithdrawKey }, { getStorageWorkerManager }] = await Promise.all([
      import("~~/lib/withdraw-live"),
      import("~~/lib/worker-rpc"),
    ]);
    const onReturn = reason === "boot" || reason === "visible";
    const workerAlive = getStorageWorkerManager().isAvailable();

    async function probe(record: WithdrawalRecord): Promise<bigint | null> {
      const { ref } = record;
      const sourceId = effectiveSourceId(ref);
      const read = await bounded(`key read for ${sourceId}#${ref.tradeN}`, PROBE_BOUND_MS, () =>
        probeWithdrawKey(sourceId, ref.tradeN),
      );
      if (!read.ok) {
        devLog("requests", `${read.reason} (kept)`, undefined, "warn");
        return null;
      }
      await observe(ref, keyReading(read.value.cash, now));
      return read.value.cash;
    }

    if (onReturn) {
      const tombstoned = withdrawals.value.filter(
        (record) => record.status.kind === "cancelled" || record.status.kind === "expired",
      );
      await inParallel(tombstoned, CHAIN_READ_PARALLELISM, async (record) => {
        const { ref } = record;
        const cash = await probe(record);
        if (cash === null) return;
        if (cash > 0n) {
          devLog(
            "requests",
            `withdrawal #${ref.tradeN} resurrected: ${cash} CASH on its key`,
            undefined,
            "warn",
          );
          if (record.status.kind === "cancelled") {
            const sessionId = workerSessionId(ref);
            await observe(ref, jobObservation(record, blobs, sessionId, now));
          }
          return;
        }
        if (record.status.kind !== "cancelled") return;
        if (record.deadline.paymentExpiresAt + TOMBSTONE_GRACE_MS >= now) return;
        try {
          await remove(ref);
          devLog(
            "requests",
            `withdrawal #${ref.tradeN} reaped: window closed, key empty`,
            undefined,
            "warn",
          );
        } catch (e) {
          devLog(
            "requests",
            `withdrawal #${ref.tradeN} reap failed (kept): ${messageOf(e)}`,
            undefined,
            "warn",
          );
        }
      });
    }

    const unwatched = withdrawals.value.filter((record) => {
      if (record.status.kind !== "awaiting-payment") return false;
      const { worker } = record.witnesses;
      return (
        !workerAlive ||
        worker === undefined ||
        !worker.known ||
        worker.lastTickAt === null ||
        now - worker.lastTickAt > WORKER_STALE_MS
      );
    });
    await inParallel(unwatched, CHAIN_READ_PARALLELISM, async (record) => {
      await probe(record);
    });
  }

  /** Reconcile step 4, hosted only: the chain is asked about every burner nothing else is
   *  watching, each read bounded, a failed read changing nothing. (a) A cancelled or expired
   *  request: funds resurrect it; a cancelled one confirmed empty past its window and grace is
   *  removed (today's reap rule). (b) A waiting request whose worker is unknown, stale or not
   *  running. (c) The gap sweep: under every source this app can run, every trade number from one
   *  to the source's counter with neither a record nor a job is read once, in the asset of the
   *  tier its core flow slot froze, and noted under `getsome:probed`, re-read at most once a day
   *  while its deposit window is open; funds with a slot become a record on that tier that the
   *  hand-off step sends on this pass. (a) and (c) run on boot and return only, (b) every time. */
  async function readChain(
    reason: string,
    now: number,
    jobs: Record<string, WorkerJob>,
  ): Promise<void> {
    if (sandboxed.value) return;
    if (!isHosted()) return;
    // Every read here is a top-up's burner on Asset Hub; the withdrawals' keys have their own step.
    const topUpRecords = topUps.value;
    const [
      { probeTradeBurner, readHostedTradeCounter, readFlowSlot, lostRequestHandoff },
      { getStorageWorkerManager },
    ] = await Promise.all([import("~~/lib/coinage-live"), import("~~/lib/worker-rpc")]);
    const onReturn = reason === "boot" || reason === "visible";
    const workerAlive = getStorageWorkerManager().isAvailable();

    /** The worker's job for `ref` as this pass read it: the fact the hand-off step acts on for a
     *  record the worker step did not follow. */
    function observeJob(ref: RequestRef): Promise<void> {
      const job = jobs[workerSessionId(ref)];
      return observe(ref, { source: "worker", at: now, job: job ? jobView(job) : null });
    }

    /** One bounded burner read, applied as the chain's observation; null when it failed. */
    async function probe(ref: RequestRef): Promise<{ address: string; free: bigint } | null> {
      const sourceId = effectiveSourceId(ref);
      // Stamped when the read starts, as the worker stamps its own, so that the two compare.
      const readAt = requestsNow();
      const read = await bounded(`burner read for ${sourceId}#${ref.tradeN}`, PROBE_BOUND_MS, () =>
        probeTradeBurner(sourceId, ref.tradeN, depositRouteOf(ref)),
      );
      if (!read.ok) {
        devLog("requests", `${read.reason} (kept)`, undefined, "warn");
        return null;
      }
      await observe(ref, chainReading(read.value.free, readAt));
      return read.value;
    }

    if (onReturn) {
      const tombstoned = topUpRecords.filter(
        (record) => record.status.kind === "cancelled" || record.status.kind === "expired",
      );
      await inParallel(tombstoned, CHAIN_READ_PARALLELISM, async (record) => {
        const { ref } = record;
        const read = await probe(ref);
        if (read === null) return;
        if (read.free > 0n) {
          devLog(
            "requests",
            `request #${ref.tradeN} resurrected: ${read.free} planck on ${read.address}`,
            undefined,
            "warn",
          );
          if (record.status.kind === "cancelled") await observeJob(ref);
          return;
        }
        if (record.status.kind !== "cancelled") return;
        // The same watch the rail is asked under: while the adapter could still report where a
        // transfer went, the row it would report against has to exist.
        if (paymentWatchUntil(record) >= now) return;
        try {
          await remove(ref);
          devLog(
            "requests",
            `request #${ref.tradeN} reaped: window closed, burner confirmed empty`,
            undefined,
            "warn",
          );
        } catch (e) {
          devLog(
            "requests",
            `request #${ref.tradeN} reap failed (kept): ${messageOf(e)}`,
            undefined,
            "warn",
          );
        }
      });
    }

    const unwatched = topUpRecords.filter((record) => {
      if (record.status.kind !== "awaiting-deposit") return false;
      const { worker } = record.witnesses;
      return (
        !workerAlive ||
        worker === undefined ||
        !worker.known ||
        worker.lastTickAt === null ||
        now - worker.lastTickAt > WORKER_STALE_MS
      );
    });
    await inParallel(unwatched, CHAIN_READ_PARALLELISM, async (record) => {
      await probe(record.ref);
    });

    if (!onReturn) return;
    const store = await getRecordStorage();
    const probed = parseProbed(await store.read(PROBED_KEY));
    let probedChanged = false;
    function noteProbed(sourceId: string, n: number, entry: ProbedNumber): void {
      probed[sourceId] = { ...probed[sourceId], [String(n)]: entry };
      probedChanged = true;
    }
    // Every source a request can run under: a total storage loss leaves no record to learn them
    // from, and a lost number can sit below the highest record.
    const sources = new Set<string>([CRYPTO_SOURCE_ID, ...MELD_SOURCE_IDS]);
    for (const { chain, assets } of FUNDING_CHAINS) {
      for (const asset of assets) {
        const sourceId = sourceIdFor(chain, asset);
        if (sourceId !== undefined) sources.add(sourceId);
      }
    }
    for (const { ref } of topUpRecords) sources.add(effectiveSourceId(ref));
    const gaps: { sourceId: string; n: number }[] = [];
    for (const sourceId of sources) {
      const counter = await bounded(`trade counter read for ${sourceId}`, PROBE_BOUND_MS, () =>
        readHostedTradeCounter(sourceId),
      );
      if (!counter.ok) {
        devLog("requests", `${counter.reason}; gap sweep skipped`, undefined, "warn");
        continue;
      }
      for (let n = 1; n < counter.value; n++) {
        if (has(requestRefOf(sourceId, n))) continue;
        // A legacy record of the crypto rail's own source sits under the bare ref.
        if (sourceId === CRYPTO_SOURCE_ID && has({ tradeN: n })) continue;
        if (jobs[workerSessionId({ sourceId, tradeN: n })]) continue;
        const seen = probed[sourceId]?.[String(n)];
        if (
          seen !== undefined &&
          (now - seen.lastAt < PROBED_RECHECK_MS ||
            now - seen.firstAt >= depositWindowFor(routeOf(sourceId)))
        ) {
          continue;
        }
        gaps.push({ sourceId, n });
      }
    }
    await inParallel(gaps, CHAIN_READ_PARALLELISM, async ({ sourceId, n }) => {
      // The slot first: the tier it froze fixes the asset the burner is read in, and it is the
      // only thing left that knows it. A number with no slot never had a quote and so has no
      // tier; its burner is read in the native, which is what a burner from before routes were
      // recorded holds, and funds there are reported below, never made a record of.
      const flow = await bounded(`flow slot read for ${sourceId}#${n}`, PROBE_BOUND_MS, () =>
        readFlowSlot(sourceId as SourceId, n),
      );
      if (!flow.ok) {
        devLog("requests", `${flow.reason}`, undefined, "warn");
        return;
      }
      const { address, slot } = flow.value;
      const read = await bounded(`burner read for ${sourceId}#${n}`, PROBE_BOUND_MS, () =>
        probeTradeBurner(sourceId, n, recordedRoute(slot?.conversion ?? {})),
      );
      if (!read.ok) {
        devLog("requests", `${read.reason}`, undefined, "warn");
        return;
      }
      const firstAt = probed[sourceId]?.[String(n)]?.firstAt ?? now;
      if (read.value.free === 0n) {
        noteProbed(sourceId, n, { firstAt, lastAt: now });
        return;
      }
      if (!hasHandoffAmount(slot)) {
        // Funds with no record, no job and no slot: only storage loss gets here, and a truthful
        // row needs an amount the app does not have.
        devLog(
          "requests",
          `${read.value.free} planck on ${address} (${sourceId}#${n}) with no record, job or flow slot; nothing created`,
          undefined,
          "warn",
        );
        noteProbed(sourceId, n, { firstAt, lastAt: now, funded: true });
        return;
      }
      const ref = requestRefOf(sourceId, n);
      const handoff = await lostRequestHandoff(sourceId, n, address, slot);
      try {
        await create(ref, recordFromFlowSlot(ref, address, slot, handoff, now));
      } catch (e) {
        devLog(
          "requests",
          `record for lost request ${sourceId}#${n} failed: ${messageOf(e)}`,
          undefined,
          "warn",
        );
        return;
      }
      await observeJob(ref);
      await observe(ref, chainReading(read.value.free, now));
    });
    if (probedChanged) {
      try {
        await store.write(PROBED_KEY, serializeProbed(probed));
      } catch (e) {
        devLog("requests", `probed numbers write failed: ${messageOf(e)}`, undefined, "warn");
      }
    }
  }

  /** Reconcile's daily step, hosted only, on boot and return: every finished top-up's account on
   *  Asset Hub is read for money sent to it since. Round one is two requests for all of them:
   *  each account's record, and its holding of the stable its top-up was paid in. Round two is
   *  one more, every stable on the accounts round one flagged. Each holding is then valued,
   *  cheapest test first, and nothing more is read for one whose rough value is under the top-up
   *  minimum. Returns the holdings that become a top-up, or null when nothing was read. A read
   *  that fails or does not answer, in either round or for any holding's value, leaves
   *  `getsome:found-check` as it was, so the next boot or return reads again. */
  async function readFinishedTopUps(reason: string, now: number): Promise<FoundDeposit[] | null> {
    if (sandboxed.value) return null;
    if (!isHosted()) return null;
    if (reason !== "boot" && reason !== "visible") return null;
    const checked = finishedTopUps(records.value);
    if (checked.length === 0) return null;
    const store = await getRecordStorage();
    if (now - parseFoundCheck(await store.read(FOUND_CHECK_KEY)) < FOUND_CHECK_MS) return null;
    const { quoteHeldDeposit, quotePoolOut, readAccountsOnAh, readAssetBalancesOnAh } =
      await import("~~/lib/coinage-live");

    const ownReads = ownTokenReads(checked);
    const roundOne = await bounded("finished top-ups read", PROBE_BOUND_MS, () =>
      Promise.all([
        readAccountsOnAh(checked.map(({ address }) => address)),
        readAssetBalancesOnAh(ownReads),
      ]),
    );
    if (!roundOne.ok) {
      devLog("requests", roundOne.reason, undefined, "warn");
      return null;
    }
    const [accounts, ownAmounts] = roundOne.value;
    const flaggedReads = flaggedTokenReads(checked, accounts, ownReads, ownAmounts);
    const roundTwo = await bounded("flagged top-ups read", PROBE_BOUND_MS, () =>
      readAssetBalancesOnAh(flaggedReads),
    );
    if (!roundTwo.ok) {
      devLog("requests", roundTwo.reason, undefined, "warn");
      return null;
    }
    const held = heldTokens(
      checked,
      accounts,
      [...ownReads, ...flaggedReads],
      [...ownAmounts, ...roundTwo.value],
    );

    const rules = fundingSelectorConfig.amount;
    const read = async <T>(label: string, work: () => Promise<T>): Promise<T> => {
      const outcome = await bounded(label, PROBE_BOUND_MS, work);
      if (!outcome.ok) throw new Error(outcome.reason);
      return outcome.value;
    };
    // Read once, for the first native holding, and shared by the rest.
    let nativePrice: Promise<bigint | null> | undefined;
    const priceOfNative = () =>
      (nativePrice ??= read("native price read", async () => {
        const [price] = await quotePoolOut({ tier: "pool" }, [NATIVE_UNIT]);
        return price;
      }));
    const judge = async (holding: HeldToken): Promise<FoundDeposit | null> => {
      const { address, amount, token } = holding;
      const deposit = directTokenNamed(token)?.deposit;
      if (deposit === undefined) return null;
      const price = deposit === "native" ? await priceOfNative() : null;
      if (!worthPricing(holding, price, rules)) return null;
      const { route, value } = await read("value read", () =>
        quoteHeldDeposit(deposit, amount, address),
      );
      if (value === null || !isFind(value.receive, rules)) return null;
      const quoted =
        route.tier === "pool"
          ? await read("size read", () => quotePoolOut(route, sizeQuoteAmounts(amount)))
          : null;
      return foundDeposit(holding, route, value, quoted);
    };

    const found: FoundDeposit[] = [];
    const decisions: string[] = [];
    let complete = true;
    for (const holding of held) {
      const line = `${requestRefKey(holding.ref)} ${holding.amount} ${holding.token}`;
      try {
        const find = await judge(holding);
        if (find === null) {
          decisions.push(`${line}: ignore`);
        } else {
          found.push(find);
          decisions.push(`${line}: ${find.kind}, receive ${find.value.receive}, fair ${find.fair}`);
        }
      } catch (e) {
        complete = false;
        devLog("requests", `${line}: not valued: ${messageOf(e)}`, undefined, "warn");
      }
    }
    devLog(
      "requests",
      `finished top-ups read: ${checked.length} accounts, ${held.length} token balances`,
      decisions,
    );
    if (!complete) return found;
    try {
      await store.write(FOUND_CHECK_KEY, String(now));
    } catch (e) {
      devLog("requests", `found check write failed: ${messageOf(e)}`, undefined, "warn");
    }
    return found;
  }

  /** Makes a top-up of each find, one for an account: a record under the account's first top-up
   *  and its next round, with the hand-off the worker converts it with, written as the reading
   *  that found the money leaves it, its deposit seen. The hand-off step sends it; nothing is
   *  sent from here. The round is one no record and no worker job has, the worker's blob read
   *  anew. Left for a later read: a second find on an account, an account with a found deposit
   *  still open or a job the worker can still move, and one whose first top-up kept no hand-off.
   *  True when any was made. */
  async function registerFoundDeposits(
    found: readonly FoundDeposit[],
    now: number,
  ): Promise<boolean> {
    if (found.length === 0) return false;
    const jobs = Object.entries(await readStoredJobs()).flatMap(([sessionId, job]) => {
      const ref = refOfSessionId(sessionId);
      return ref === null ? [] : [{ ref, job }];
    });
    let registered = false;
    for (const find of found) {
      const first = find.held.ref;
      const left = (why: string): void =>
        devLog(
          "requests",
          `found deposit on ${requestRefKey(first)} left: ${why}`,
          undefined,
          "warn",
        );
      if (!finishedTopUps(records.value).some(({ ref }) => sameRequestRef(ref, first))) {
        left("its account has one open");
        continue;
      }
      if (jobs.some(({ ref, job }) => onSameAccount(ref, first) && jobLive(job))) {
        left("the worker has a job on its account");
        continue;
      }
      const record = get(first);
      if (record === undefined || !isTopUp(record) || record.handoff === undefined) {
        left("its first top-up kept no hand-off");
        continue;
      }
      const taken = [...records.value, ...jobs].map(({ ref }) => ref);
      const ref = nextFoundDeposit(first, taken);
      if (ref === null) {
        left("its account has no round left");
        continue;
      }
      const handoff = withFreshDepositWindow(
        foundDepositHandoff(find, record.handoff, ref),
        "crypto",
        now,
      );
      // What the pass knows of it: the worker has no job for it, and its money is on the account.
      const known: Observation[] = [
        { source: "worker", at: now, job: null },
        chainReading(find.held.amount, now),
      ];
      try {
        await create(ref, known.reduce(reduce, foundDepositRecord(find, ref, handoff, now)));
        registered = true;
      } catch (e) {
        left(messageOf(e));
      }
    }
    return registered;
  }

  /** Lets go of every found deposit that ended with its money still on the account, but one the
   *  buyer asked back: its record is deleted, so the next daily read finds the money again and
   *  values it anew. Never the one on screen, nor one whose job sent anything on or can still
   *  move: the worker's blob is read anew, and a read that fails deletes nothing. */
  async function dropUnsentFoundDeposits(): Promise<void> {
    if (sandboxed.value) return;
    const ended = topUps.value.filter(
      (record) => endedUnsent(record) && requestRefKey(record.ref) !== foreground.value,
    );
    if (ended.length === 0) return;
    const jobs = await readStoredJobs();
    for (const { ref } of ended) {
      const job = jobs[workerSessionId(ref)];
      if (job !== undefined && !stoppedUnsent(job)) continue;
      await remove(ref);
      devLog("requests", `found deposit ${requestRefKey(ref)} let go: nothing was sent`);
    }
  }

  /** Reconcile step 6: the worker is handed every open request it lost, off screen only. The
   *  pass waits for the worker's heartbeat once, up to `WORKER_READY_MS`, and skips every send
   *  when it never comes. A job it has no record of, or one that gave up a deposit now back,
   *  gets the request's stored hand-off as it is; a job it expired after the buyer paid gets it
   *  with a fresh deadline, because the worker keeps the hand-off's own; a legacy record without
   *  a hand-off builds one hosted world to obtain it, stores it and lets the world go. A found
   *  deposit is sent on screen too, since no world of its own hands it over, and only ever with
   *  the hand-off its record carries. Nothing here observes the record: the worker's answer
   *  arrives with the next job read. A failure is noted on the entry and the next reconcile tries
   *  again. */
  async function handOffLostRequests(now: number): Promise<void> {
    if (sandboxed.value) return;
    if (!isHosted()) return;
    const lost = records.value.flatMap((record) => {
      const reason = lostHandoff(record);
      const ownWorld =
        requestRefKey(record.ref) === foreground.value && !isFoundDeposit(record.ref);
      return reason === null || ownWorld ? [] : [{ record, reason }];
    });
    if (lost.length === 0) return;
    const [
      { getStorageWorkerManager },
      { createHostedCoinageWorld, ensureChainSubmitGrant },
      { sendWithdrawHandoff },
    ] = await Promise.all([
      import("~~/lib/worker-rpc"),
      import("~~/lib/coinage-live"),
      import("~~/lib/withdraw-live"),
    ]);
    const worker = getStorageWorkerManager();
    // One wait per pass, so a worker that is down costs the pass one bound, not one per record.
    const readyBy = Date.now() + WORKER_READY_MS;
    while (!worker.isAvailable() && Date.now() < readyBy) {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    if (!worker.isAvailable()) {
      devLog(
        "requests",
        `worker not running; ${lost.length} hand-off(s) wait for the next pass`,
        undefined,
        "warn",
      );
      for (const { record } of lost) {
        patchEntry(requestRefKey(record.ref), (current) => ({
          ...current,
          handoffError: WORKER_NOT_RUNNING,
        }));
      }
      return;
    }
    // The worker submits on the user's behalf; the grant is requested before the first send.
    await ensureChainSubmitGrant();

    async function obtainHandoff(record: TopUpRecord): Promise<WorkerHandoffPayload> {
      const { ref } = record;
      const amount = toCashBase(record.amountHuman);
      if (amount === null) throw new Error(`'${record.amountHuman}' is not a CASH amount`);
      // The world is rebuilt on the tier the record froze at quote time; this store decides no
      // tier, since the deposit it recovers was quoted for one already.
      const world = await createHostedCoinageWorld({
        amount,
        tradeN: ref.tradeN,
        sourceId: effectiveSourceId(ref) as SourceId,
        route: conversionRouteOf(record),
      });
      try {
        const handoff = await world.handoffPayload();
        await setHandoff(ref, handoff);
        return handoff;
      } finally {
        world.dispose();
      }
    }
    // Worlds are built one at a time; a failed build never blocks the next.
    let building: Promise<unknown> = Promise.resolve();
    function buildHandoff(record: TopUpRecord): Promise<WorkerHandoffPayload> {
      const run = () => obtainHandoff(record);
      const next = building.then(run, run);
      building = next.catch(() => {});
      return next;
    }

    await Promise.all(
      lost.map(async ({ record, reason }) => {
        const { ref } = record;
        const key = requestRefKey(ref);
        const sessionId = workerSessionId(ref);
        try {
          if (isWithdrawal(record)) {
            // The withdrawal's record always carries its hand-off; an expired job gets a fresh
            // payment window, since the worker keeps the hand-off's own.
            const payload =
              reason === "expired"
                ? { ...record.handoff, paymentExpiresAt: now + PAYMENT_WINDOW_MS }
                : record.handoff;
            await sendWithdrawHandoff(worker, sessionId, payload);
          } else {
            if (record.handoff === undefined && isFoundDeposit(ref)) {
              throw new Error("the found deposit kept no hand-off");
            }
            const stored = record.handoff ?? (await buildHandoff(record));
            const payload =
              reason === "expired" ? withFreshDepositWindow(stored, record.route, now) : stored;
            await sendHandoff(worker, sessionId, payload);
          }
          patchEntry(key, ({ handoffError: _cleared, ...sent }) => sent);
        } catch (e) {
          const handoffError = messageOf(e);
          devLog("requests", `hand-off for ${key} failed: ${handoffError}`, undefined, "warn");
          patchEntry(key, (current) => ({ ...current, handoffError }));
        }
      }),
    );
  }

  // The job poll: one read of the worker's blobs while the page is visible and a request is at
  // rank 0–3, every JOB_POLL_MS, or every JOB_POLL_CLAIMING_MS while a top-up's claim is in flight.
  let jobPollTimer: { handle: ReturnType<typeof setInterval>; everyMs: number } | null = null;
  let jobPollTick: Promise<void> | null = null;
  const anyWorkerDriven = (): boolean => records.value.some(isWorkerDriven);
  const anyClaiming = (): boolean =>
    records.value.some((record) => isTopUp(record) && claimingOf(record));
  const jobPollEveryMs = (): number => (anyClaiming() ? JOB_POLL_CLAIMING_MS : JOB_POLL_MS);
  const pageVisible = (): boolean =>
    typeof document === "undefined" || document.visibilityState !== "hidden";

  /** Runs the poll at the interval the records call for, replacing one running at another. */
  function startJobPoll(): void {
    if (sandboxed.value) return;
    const everyMs = jobPollEveryMs();
    if (jobPollTimer?.everyMs === everyMs) return;
    stopJobPoll();
    jobPollTimer = { handle: setInterval(() => void pollJobs(), everyMs), everyMs };
  }
  function stopJobPoll(): void {
    if (jobPollTimer === null) return;
    clearInterval(jobPollTimer.handle);
    jobPollTimer = null;
  }
  /** While a withdrawal is the worker's to move, each poll round first nudges the worker into a
   *  pass, as the top-up's loop does. Never throws: the poll reads the blobs either way. */
  async function nudgeWithdrawWorker(): Promise<void> {
    if (!records.value.some((record) => isWithdrawal(record) && isWorkerDriven(record))) return;
    try {
      const [{ getStorageWorkerManager }, { nudgeWithdrawTicks }] = await Promise.all([
        import("~~/lib/worker-rpc"),
        import("~~/lib/withdraw-live"),
      ]);
      nudgeWithdrawTicks(getStorageWorkerManager());
    } catch (e: unknown) {
      devLog("requests", `worker nudge failed: ${messageOf(e)}`, undefined, "warn");
    }
  }
  /** One tick. Single-flight: a tick arriving while the previous one runs joins it, one while
   *  hidden is skipped, and one that finds no request at rank 0–3 stops the poll. */
  function pollJobs(): Promise<void> {
    if (jobPollTick !== null) return jobPollTick;
    if (!anyWorkerDriven()) {
      stopJobPoll();
      return Promise.resolve();
    }
    if (!pageVisible()) return Promise.resolve();
    jobPollTick = nudgeWithdrawWorker()
      .then(() => observeWorkerJobs(requestsNow()))
      .then(() => undefined)
      .catch((e: unknown) => {
        devLog("requests", `job poll failed: ${messageOf(e)}`, undefined, "warn");
      })
      .finally(() => {
        jobPollTick = null;
        if (!anyWorkerDriven()) stopJobPoll();
      });
    return jobPollTick;
  }
  /** The poll runs while a request is at rank 0–3, and not otherwise. */
  function syncJobPoll(): void {
    if (anyWorkerDriven()) startJobPoll();
    else stopJobPoll();
  }

  // The second hand behind `freshness`: it runs while the page is visible and an unfinished
  // record exists.
  const anyUnfinished = (): boolean => records.value.some((record) => !isFinished(record));
  let tickTimer: ReturnType<typeof setInterval> | null = null;
  function syncTick(): void {
    if (pageVisible() && anyUnfinished()) {
      if (tickTimer !== null) return;
      tick.value = requestsNow();
      tickTimer = setInterval(() => {
        tick.value = requestsNow();
      }, 1_000);
    } else if (tickTimer !== null) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
  }
  // The last open record can finish between the sync points, as when the poll settles it.
  watch(anyUnfinished, () => syncTick());
  // A record the worker moves can appear between the sync points too, as when a withdrawal is
  // created: the poll starts with it, and stops itself once nothing is left to follow. A claim
  // starts or is credited between them as well, and the poll's interval follows.
  watch([anyWorkerDriven, jobPollEveryMs], () => syncJobPoll());

  /** Hidden: the job poll, the deposit watch, the provider and payment polls and the second hand
   *  stop. The foreground clock keeps running so the deposit still expires on time. */
  function pausePolls(): void {
    stopJobPoll();
    stopDepositWatch();
    meldPoll?.pause();
    pauseSalePoll();
    stopPaymentPoll();
    if (tickTimer !== null) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
  }
  /** Visible again: whatever paused starts where it left off, the polls with a read now. */
  function resumePolls(): void {
    syncJobPoll();
    syncDepositWatch();
    syncTick();
    meldPoll?.resume();
    salePoll?.resume();
    syncPaymentPoll();
  }

  /** Back from a background stint long enough that nothing read before it can be trusted: every
   *  row is cached until this pass confirms it. The chain clients are dropped too; the first
   *  world built after a long stint failed on stale ones, and the clients re-dial on use. The
   *  polls resume only once the clients are gone, so the deposit watch subscribes on a fresh
   *  one rather than one about to be destroyed. */
  async function returnFromBackground(): Promise<void> {
    sessionEpoch.value = requestsNow();
    stopDepositWatch();
    void reconcile("visible");
    if (isHosted()) {
      const { evictChains } = await import("~~/lib/host-chain");
      evictChains();
    }
    resumePolls();
  }

  /** Follows the webview's lifecycle: pending writes land when the page hides, the polls pause,
   *  and a return after `HIDDEN_RESET_MS` reconciles. Returns the function that detaches. */
  function attachLifecycle(targets: { document: DocumentLike; window: WindowLike }): () => void {
    let hiddenAt: number | null = null;
    const onVisibilityChange = (): void => {
      if (targets.document.visibilityState === "hidden") {
        hiddenAt = requestsNow();
        void flush();
        pausePolls();
        return;
      }
      const away = hiddenAt === null ? 0 : requestsNow() - hiddenAt;
      hiddenAt = null;
      if (away > HIDDEN_RESET_MS) void returnFromBackground();
      else resumePolls();
    };
    const onPageHide = (): void => {
      void flush();
    };
    // A bfcache restore is a background stint of unknown length.
    const onPageShow = (event: { persisted?: boolean }): void => {
      if (event.persisted === true) void returnFromBackground();
    };
    targets.document.addEventListener("visibilitychange", onVisibilityChange);
    targets.window.addEventListener("pagehide", onPageHide);
    targets.window.addEventListener("pageshow", onPageShow);
    return () => {
      targets.document.removeEventListener("visibilitychange", onVisibilityChange);
      targets.window.removeEventListener("pagehide", onPageHide);
      targets.window.removeEventListener("pageshow", onPageShow);
    };
  }

  let reconciling: Promise<void> | null = null;
  let reconcileAgain = false;
  /** Brings memory up to date with the host store, then with the worker's jobs, then lets the
   *  clock expire what it must. Single-flight: a caller arriving mid-run makes it run once more,
   *  as a refresh, to catch what landed mid-pass without repeating the boot-only reads. */
  function reconcile(reason: string): Promise<void> {
    if (sandboxed.value) return Promise.resolve();
    if (reconciling) {
      reconcileAgain = true;
      return reconciling;
    }
    reconcilingNow.value = true;
    reconciling = (async () => {
      try {
        await reconcileOnce(reason);
        while (reconcileAgain) {
          reconcileAgain = false;
          await reconcileOnce("refresh");
        }
      } finally {
        reconciling = null;
        reconcilingNow.value = false;
        // A pass that failed before the host step still lets the list paint.
        hostReadDone.value = true;
      }
    })();
    return reconciling;
  }

  async function reconcileOnce(reason: string): Promise<void> {
    let store: KeyedStorage;
    try {
      store = await getRecordStorage();
    } catch (e) {
      storage.value = "unavailable";
      devLog(
        "requests",
        `reconcile (${reason}): record storage unavailable: ${messageOf(e)}`,
        undefined,
        "warn",
      );
      return;
    }
    storage.value = "ok";
    let indexed: RequestRef[] | null;
    try {
      indexed = parseRequestIndex(await store.read(REQUEST_INDEX_KEY));
    } catch (e) {
      // The memory refs are still read; the index itself is left as it is.
      indexed = null;
      devLog(
        "requests",
        `reconcile (${reason}): index read failed: ${messageOf(e)}`,
        undefined,
        "warn",
      );
    }
    const now = requestsNow();
    let changed = false;

    function noteReadError(key: RequestKey, e: unknown): void {
      const readError = messageOf(e);
      devLog("requests", `record read failed for ${key} (kept): ${readError}`, undefined, "warn");
      patchEntry(key, (current) => ({ ...current, readError }));
    }

    async function readOne(ref: RequestRef): Promise<void> {
      const key = requestRefKey(ref);
      const entry = entries.value[key];
      // Finished is terminal: history costs no read once it is in memory.
      if (entry !== undefined && isFinished(entry.record)) {
        if (entry.pendingWrite) scheduleWrite(key);
        return;
      }
      let raw: string | null;
      try {
        raw = await store.read(requestKey(ref));
      } catch (e) {
        noteReadError(key, e);
        return;
      }
      if (raw === null) {
        // The host lost the record, or never got it: memory's copy is written back.
        if (entries.value[key] !== undefined) {
          patchEntry(key, (current) => ({ ...current, pendingWrite: true }));
          scheduleWrite(key);
        }
        return;
      }
      let stored: unknown;
      try {
        stored = JSON.parse(raw);
      } catch (e) {
        noteReadError(key, e);
        return;
      }
      const host = migrateRecord(stored, ref, now);
      if (host === null) return; // unusable, and never pruned
      await enqueue(key, async () => {
        const current = entries.value[key];
        if (current === undefined || host.rev > current.record.rev) {
          setEntry(key, { record: host, pendingWrite: false });
          changed = true;
          return;
        }
        const { readError: _cleared, ...read } = current;
        if (host.rev < current.record.rev) {
          // A write that failed last session: memory is ahead of the host.
          setEntry(key, { ...read, pendingWrite: true });
          scheduleWrite(key);
        } else if (current.readError !== undefined) {
          setEntry(key, read);
        }
      });
    }

    const refs = new Map<RequestKey, RequestRef>();
    for (const ref of indexed ?? []) refs.set(requestRefKey(ref), ref);
    for (const record of records.value) {
      const key = requestRefKey(record.ref);
      if (!refs.has(key)) refs.set(key, record.ref);
    }
    await inParallel([...refs.values()], READ_PARALLELISM, readOne);
    if (changed) writeMirror();
    hostReadDone.value = true;

    if (indexed !== null) {
      const listed = new Set(indexed.map(requestRefKey));
      const missing = records.value
        .map((record) => record.ref)
        .filter((ref) => !listed.has(requestRefKey(ref)));
      if (missing.length > 0) {
        await mutateIndex((current) => [...current, ...missing]).catch((e: unknown) => {
          devLog(
            "requests",
            `reconcile (${reason}): index append failed: ${messageOf(e)}`,
            undefined,
            "warn",
          );
        });
      }
    }

    let blobs: WorkerBlobs = { jobs: {}, withdrawJobs: {} };
    try {
      blobs = await observeWorkerJobs(now);
    } catch (e) {
      devLog(
        "requests",
        `reconcile (${reason}): worker jobs step failed: ${messageOf(e)}`,
        undefined,
        "warn",
      );
    }

    // The clock before the reads and the drivers: a record it expires here gets its chain read in
    // this pass and is not handed off.
    await Promise.all(
      records.value
        .filter((record) => rankOf(record) === 0)
        .map((record) => observe(record.ref, { source: "clock", at: now })),
    );

    try {
      await dropUnsentFoundDeposits();
    } catch (e) {
      devLog(
        "requests",
        `reconcile (${reason}): found deposits step failed: ${messageOf(e)}`,
        undefined,
        "warn",
      );
    }

    try {
      await readChain(reason, now, blobs.jobs);
    } catch (e) {
      devLog(
        "requests",
        `reconcile (${reason}): chain step failed: ${messageOf(e)}`,
        undefined,
        "warn",
      );
    }

    try {
      await readWithdrawKeys(reason, now, blobs);
    } catch (e) {
      devLog(
        "requests",
        `reconcile (${reason}): key step failed: ${messageOf(e)}`,
        undefined,
        "warn",
      );
    }

    try {
      await readBackgroundMeldStatuses();
    } catch (e) {
      devLog(
        "requests",
        `reconcile (${reason}): provider step failed: ${messageOf(e)}`,
        undefined,
        "warn",
      );
    }

    try {
      await readBackgroundSaleStatuses();
    } catch (e) {
      devLog(
        "requests",
        `reconcile (${reason}): sale step failed: ${messageOf(e)}`,
        undefined,
        "warn",
      );
    }

    try {
      await readPaymentStatuses();
    } catch (e) {
      devLog(
        "requests",
        `reconcile (${reason}): host step failed: ${messageOf(e)}`,
        undefined,
        "warn",
      );
    }

    try {
      await handOffLostRequests(now);
    } catch (e) {
      devLog(
        "requests",
        `reconcile (${reason}): hand-off step failed: ${messageOf(e)}`,
        undefined,
        "warn",
      );
    }
    syncJobPoll();
    syncTick();

    // Last, so that no other step waits on the day's read. What it registers is handed to the
    // worker by the pass that follows.
    try {
      const found = await readFinishedTopUps(reason, now);
      if (found !== null && (await registerFoundDeposits(found, now))) reconcileAgain = true;
    } catch (e) {
      devLog(
        "requests",
        `reconcile (${reason}): finished top-ups step failed: ${messageOf(e)}`,
        undefined,
        "warn",
      );
    }
  }

  /** Demo builds only, once per session: every poll and watch stops, memory is emptied, the
   *  records live in a throwaway store with no mirror or adapter, and nothing reads the chain,
   *  the worker or the provider or hands the worker a request again until a reload. */
  function enterSandbox(): void {
    if (sandboxEntered) return;
    sandboxEntered = true;
    sandboxed.value = true;
    stopJobPoll();
    stopMeldPoll();
    stopSalePoll();
    stopPaymentPoll();
    stopDepositWatch();
    entries.value = {};
    setRecordStorage(createMemoryKeyedStorage());
    setMirrorStorage(null);
    setMeldStatusClientFactory(() => null);
  }

  /**
   * Empties the sandbox, so a preview scene starts from no records rather than inheriting the
   * ones the scene before it seeded.
   *
   * A no-op until something has entered the sandbox: nothing else may drop records wholesale.
   * Gated on the same module-level latch as the storage it swaps, not on this store's own flag —
   * a second store over an already-sandboxed module holds the deck's records too.
   */
  function clearSandbox(): void {
    if (!sandboxEntered) return;
    entries.value = {};
    setRecordStorage(createMemoryKeyedStorage());
  }

  return {
    entries,
    records,
    openRecords,
    topUps,
    openTopUps,
    withdrawals,
    openWithdrawals,
    sandboxed,
    enterSandbox,
    clearSandbox,
    hydrated,
    hostReadDone,
    storage,
    sessionEpoch,
    reconcilingNow,
    tick,
    freshness,
    get,
    has,
    hasTrace,
    create,
    observe,
    flag,
    setHandoff,
    remove,
    foreground,
    foregroundEntry,
    foregroundRecord,
    foregroundWithdrawal,
    setForeground,
    transientError,
    setTransientError,
    fundingNotice,
    phase,
    fundsSeen,
    restartDepositWatch,
    fundingStep,
    fundingError,
    claimStage,
    claimedBase,
    registeredBase,
    claiming,
    handoffRefused,
    awaitingDeposit,
    topUpTimelineOf,
    withdrawalTimelineOf,
    foregroundTimeline,
    meldStage,
    railSeen,
    meldFailureMessage,
    meldFailureCode,
    meldRefunded,
    meldSubmitted,
    meldReturned,
    depositSkipped,
    meldHandedOff,
    meldAwaitingBuyer,
    leave,
    cancel,
    stopJob,
    retry,
    requestRecoveryPayment,
    pickRecoveryToken,
    markMeldSubmitted,
    markDepositSkipped,
    cancelWithdrawal,
    retryWithdrawal,
    switchWithdrawalToPool,
    markPaymentRequested,
    observePaymentStatus,
    startMeldPoll,
    stopMeldPoll,
    startSalePoll,
    stopSalePoll,
    observeSaleStatus,
    startPaymentPoll,
    stopPaymentPoll,
    startForegroundClock,
    stopForegroundClock,
    startDepositWatch,
    stopDepositWatch,
    hydrateFromMirror,
    writeMirror,
    reconcile,
    startJobPoll,
    stopJobPoll,
    pausePolls,
    resumePolls,
    attachLifecycle,
    flush,
  };
});
