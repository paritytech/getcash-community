// The top-up transition table: how one observation moves a request record. Pure, and returns the
// same object when nothing changes. The rules are the design's 3.1 (legal transitions) and 3.2
// (ownership and precedence).

import type { FailureStep, PaymentState } from "@getsome/core";
import {
  CONVERTING_STEP_ORDER,
  DEPOSIT_EXPIRED_REASON,
  FUNDING_HELD_REASON,
  FUNDING_PAUSED_REASON,
  PROVISIONAL_REVERT_MS,
  SIGHTING_DROPPED_AFTER_MS,
  buyerPaid,
  depositGone,
  directDepositGate,
  paymentWatchUntil,
  isConvertingStep,
  isDirectDeposit,
  isTerminal,
  pausedOnPrice,
  priceWaitSinceOf,
  rankOf,
  seenOnBurner,
  type ConvertingStep,
  type DepositMismatchState,
  type DepositSeenVia,
  type HostPayment,
  type Observation,
  type RailState,
  type RequestFailure,
  type TopUpRecord,
  type RequestStatus,
  type WorkerJobView,
  type WorkerRecoveryView,
} from "../model";
import {
  burnerFinal,
  burnerSighted,
  burnerSightingRetracted,
  statusObserved,
  workerObserved,
} from "../facts";
import { mergeRail, railFromSwapStatus, stageRank } from "../rail";

type Witnesses = TopUpRecord["witnesses"];
type Assurance = Extract<RequestStatus, { kind: "deposit-seen" }>["assurance"];
type ChainObservation = Extract<Observation, { source: "chain"; burnerNative: string }>;
type UserObservation = Extract<Observation, { source: "user" }>;
type HostObservation = Extract<Observation, { source: "host" }>;
type ProviderResult = Extract<Observation, { source: "provider"; result: unknown }>;
/** The fields a positive money observation clears from a record it resurrects, the mismatch a
 *  Polkadot deposit drops once it is settled one way or the other, the mark of a found deposit
 *  that asks first, which goes once the buyer continues, and the early claim word and the claim's
 *  amount a retry drops. */
type ClearedField =
  | "cancelledAt"
  | "failureReason"
  | "failure"
  | "depositMismatch"
  | "asksFirst"
  | "creditedAt"
  | "claimAmount"
  | "depositDroppedAt";

const EXPIRED_FAILURE: RequestFailure = {
  kind: "expired",
  step: "deposit",
  message: DEPOSIT_EXPIRED_REASON,
  recoverable: false,
};

export function applyTopUp(record: TopUpRecord, observation: Observation): TopUpRecord {
  const next = apply(record, observation);
  if (next === record) return record;
  const kept = isTerminal(record.status) ? settledOnly(record, next) : next;
  return { ...kept, updatedAt: observation.at };
}

function apply(record: TopUpRecord, observation: Observation): TopUpRecord {
  switch (observation.source) {
    case "core":
      return "state" in observation
        ? applyCoreState(record, observation.at, observation.state)
        : applyCoreClaim(record, observation.claim.claimed);
    case "worker":
      return "job" in observation ? applyWorker(record, observation.at, observation.job) : record;
    case "provider":
      if ("result" in observation) return applyProviderResult(record, observation);
      if ("gone" in observation) {
        return applyProviderGone(record, observation.at, observation.message);
      }
      // A sale's order belongs to a withdrawal.
      if ("sale" in observation) return record;
      return applyProviderUnreachable(record, observation.at);
    case "chain":
      return "burnerNative" in observation ? applyChain(record, observation) : record;
    case "clock":
      return applyClock(record, observation.at);
    case "user":
      return applyUser(record, observation);
    case "host":
      return applyHost(record, observation);
  }
}

/** Settled is terminal: of what an observation changed, only the witnesses, the rail, a missing
 *  `claimed` and `confirmedAt` are kept. */
function settledOnly(record: TopUpRecord, next: TopUpRecord): TopUpRecord {
  return {
    ...record,
    witnesses: next.witnesses,
    rail: next.rail,
    ...(record.claimed === undefined && next.claimed !== undefined
      ? { claimed: next.claimed }
      : {}),
    ...(next.confirmedAt === undefined ? {} : { confirmedAt: next.confirmedAt }),
  };
}

function witnessed(record: TopUpRecord, patch: Partial<Witnesses>): TopUpRecord {
  return { ...record, witnesses: { ...record.witnesses, ...patch } };
}

function without(record: TopUpRecord, fields: readonly ClearedField[]): TopUpRecord {
  const copy = { ...record };
  for (const field of fields) delete copy[field];
  return copy;
}

/** Money read on the account again: a sighting the app took back no longer stands as gone. */
const undropped = (record: TopUpRecord): TopUpRecord =>
  record.depositDroppedAt === undefined ? record : without(record, ["depositDroppedAt"]);

const earliest = (funded: number | undefined, at: number): number =>
  funded === undefined ? at : Math.min(funded, at);

/** The leg a record leaves when it fails at `rank`; `rankOf` reads it back. Core's own step
 *  speaks about the core flow's legs and cannot stand in for it. */
const stepLeft = (rank: number): FailureStep =>
  rank >= 3 ? "mint" : rank === 2 ? "swap" : "deposit";

/** A side exit is left only by money (resurrection) or by the user; a failure or expiry
 *  observation never turns one side exit into another. */
const atSideExit = (record: TopUpRecord): boolean =>
  record.status.kind === "failed" ||
  record.status.kind === "expired" ||
  record.status.kind === "cancelled";

/** A positive money observation: moves a rank-0 record (or a side exit left from rank 0) to
 *  deposit-seen, and firms up a provisional sighting. Never touches a record past rank 1. Money
 *  on the burner itself (the worker, a chain read, the pre-cancel read) is also recorded as the
 *  burner sighting. */
function moneySeen(
  record: TopUpRecord,
  at: number,
  assurance: Assurance,
  via: DepositSeenVia,
): TopUpRecord {
  // The provider's word that the buyer paid says nothing new about a deposit that left.
  if (!seenOnBurner(via) && depositGone(record)) return record;
  const { status } = record;
  if (status.kind === "deposit-seen") {
    if (status.assurance !== "provisional" || assurance !== "finalized") return record;
    return { ...record, status: { ...status, assurance }, funded: earliest(record.funded, at) };
  }
  if (rankOf(record) !== 0) return record;
  const seen: TopUpRecord = {
    ...without(record, ["cancelledAt", "failureReason", "failure"]),
    status: { kind: "deposit-seen", at, assurance, via },
    funded: earliest(record.funded, at),
  };
  return seenOnBurner(via) ? burnerSighted(seen, at) : seen;
}

/** The deposit left the best chain, after the worker took it: its sightings go, and a request
 *  waits for it again, from the claim too, which the worker says only while it holds no claim.
 *  Not one the app read final on the account, which no fork takes, nor one the app's latest read
 *  of the account at the best block found there after `since`, which is the deposit back. `since`
 *  is the later of when it left and the worker's last read of the account empty, or for a sighting
 *  the worker never counted, a minute before that read. */
function depositLeft(record: TopUpRecord, since: number): TopUpRecord {
  if (record.observedAt?.["final-on-burner"] !== undefined) return record;
  const latest = record.witnesses.chain?.best;
  if (latest !== undefined && BigInt(latest.burnerNative) > 0n && latest.at > since) return record;
  const { depositInBlock: _taken, ...rest } = burnerSightingRetracted(record);
  const { kind } = record.status;
  return kind === "deposit-seen" || kind === "converting" || kind === "claiming"
    ? { ...rest, status: { kind: "awaiting-deposit" } }
    : rest;
}

/** The app's own sighting of the deposit on the account, which the worker never counted and so
 *  never reports gone, taken back as `depositLeft` takes back one it did: when the account read
 *  empty at `since`, after the sighting, and nothing the app read there since says otherwise. */
function sightingDropped(record: TopUpRecord, since: number): TopUpRecord {
  const { status } = record;
  if (status.kind !== "deposit-seen" || status.via !== "chain" || status.at > since) return record;
  const dropped = depositLeft(record, since);
  return dropped.status.kind === "awaiting-deposit"
    ? { ...dropped, depositDroppedAt: status.at }
    : record;
}

function failed(record: TopUpRecord, at: number, failure: RequestFailure): TopUpRecord {
  const status: RequestStatus = { kind: "failed", at, recoverable: failure.recoverable };
  return { ...record, status, failure, failureReason: failure.message };
}

function expired(record: TopUpRecord, at: number): TopUpRecord {
  const status: RequestStatus = { kind: "expired", at };
  return { ...record, status, failure: EXPIRED_FAILURE, failureReason: DEPOSIT_EXPIRED_REASON };
}

function settled(record: TopUpRecord, at: number): TopUpRecord {
  return { ...record, status: { kind: "settled", at }, settledAt: at };
}

function claiming(record: TopUpRecord, at: number): TopUpRecord {
  return { ...record, status: { kind: "claiming", at } };
}

function converting(record: TopUpRecord, at: number, step: ConvertingStep): TopUpRecord {
  return { ...record, status: { kind: "converting", at, step } };
}

/** The Cash is in People's trap and the worker is getting it back: the record keeps what the
 *  worker reports of the trap and the claim's fee, beside the purse's payment of it once asked,
 *  and stands at `recovering` from when the page first saw the trap. */
function recovering(record: TopUpRecord, at: number, view: WorkerRecoveryView): TopUpRecord {
  const step = view.phase === "claiming" ? "claiming" : "funding";
  const current = record.status;
  const status: RequestStatus =
    current.kind === "recovering"
      ? current.step === step
        ? current
        : { ...current, step }
      : { kind: "recovering", at, step };
  const { phase: _phase, ...facts } = view;
  const { payment, depositToken } = record.recovery ?? {};
  const recovery: TopUpRecord["recovery"] = {
    ...facts,
    ...(payment === undefined ? {} : { payment }),
    ...(depositToken === undefined ? {} : { depositToken }),
  };
  // The worker reports the same facts every tick for as long as the trap stands: unchanged, the
  // record is the same, so the poll is a witness and not a write.
  if (status === current && sameRecovery(record.recovery, recovery)) return record;
  return { ...record, status, recovery };
}

/** Whether two recoveries carry the same facts and the same payment. */
function sameRecovery(
  current: TopUpRecord["recovery"],
  next: NonNullable<TopUpRecord["recovery"]>,
): boolean {
  if (current === undefined) return false;
  const keys = new Set([...Object.keys(current), ...Object.keys(next)]);
  for (const key of keys) {
    const a = current[key as keyof typeof current];
    const b = next[key as keyof typeof next];
    if (a === b) continue;
    // Rebuilt by every poll, so compared by content.
    if (
      (key === "minimums" || key === "depositUnused") &&
      JSON.stringify(a) === JSON.stringify(b)
    ) {
      continue;
    }
    return false;
  }
  return true;
}

function sameDeposit(
  current: TopUpRecord["deposit"],
  opened: NonNullable<TopUpRecord["deposit"]>,
): boolean {
  return (
    current !== undefined &&
    current.address === opened.address &&
    current.amount === opened.amount &&
    current.formatted === opened.formatted &&
    current.assetSymbol === opened.assetSymbol &&
    current.expiresAt === opened.expiresAt
  );
}

function applyCoreState(record: TopUpRecord, at: number, state: PaymentState): TopUpRecord {
  const next = witnessed(record, { core: { phase: state.phase, at } });
  switch (state.phase) {
    case "awaiting-deposit": {
      const { deposit } = state;
      const opened: TopUpRecord["deposit"] = {
        address: deposit.address,
        amount: deposit.amount.toString(),
        formatted: deposit.formatted,
        assetSymbol: deposit.assetSymbol,
        expiresAt: deposit.expiresAt,
      };
      const depositExpiresAt = deposit.expiresAt > 0 ? deposit.expiresAt : record.depositExpiresAt;
      // Core repeats this state on every reopen; the same deposit is the witness alone.
      if (
        sameDeposit(record.deposit, opened) &&
        record.depositAddress === deposit.address &&
        record.depositExpiresAt === depositExpiresAt
      ) {
        return next;
      }
      return {
        ...next,
        deposit: opened,
        depositAddress: deposit.address,
        ...(depositExpiresAt === undefined ? {} : { depositExpiresAt }),
      };
    }
    case "swapping": {
      let seen = next;
      // Core's view of the rail counts only while no provider poll has reported.
      if (seen.witnesses.provider === undefined) {
        const rail = mergeRail(
          seen.rail,
          railFromSwapStatus(seen.rail.provider, { status: state.swap }, at),
        );
        seen = statusObserved({ ...seen, rail }, state.swap, at);
        if (rail.stage !== "failed" && stageRank(rail.stage) >= stageRank("received")) {
          seen = moneySeen(seen, at, "provisional", "core");
        }
      }
      return seen;
    }
    case "funded":
    case "working":
      return rankOf(next) < 3 ? claiming(next, at) : next;
    case "done":
      return next.status.kind === "settled" ? next : settled(next, at);
    case "failed": {
      // Core's window says nothing of a deposit that left with a fork: the worker waits for it
      // from when it left, and ends the request itself.
      const windowClosed = state.failure.kind === "stale" || state.failure.kind === "expired";
      if (windowClosed && depositGone(record)) return next;
      const failure: RequestFailure = { ...state.failure, step: stepLeft(rankOf(record)) };
      const detailed: TopUpRecord = { ...next, failure, failureReason: failure.message };
      // A non-recoverable failure past deposit-seen only updates the detail: the money leg is
      // the worker's to fail.
      if (atSideExit(record) || (rankOf(record) > 1 && !state.failure.recoverable)) {
        return detailed;
      }
      return failed(detailed, at, failure);
    }
    default:
      return next;
  }
}

function applyCoreClaim(record: TopUpRecord, claimed: string | undefined): TopUpRecord {
  return claimed !== undefined && record.claimed === undefined ? { ...record, claimed } : record;
}

/** A claim's amount, or undefined when the worker recorded none. */
function claimedAmount(amount: string | undefined): string | undefined {
  return amount !== undefined && amount !== "" && BigInt(amount) > 0n ? amount : undefined;
}

function workerWitness(job: WorkerJobView, at: number): Witnesses["worker"] {
  return {
    known: true,
    phase: job.phase,
    done: job.done,
    fundsSeenAt: job.fundsSeenAt,
    ...(job.depositLeftAt === undefined ? {} : { depositLeftAt: job.depositLeftAt }),
    ...(job.priceWaitSince === undefined ? {} : { priceWaitSince: job.priceWaitSince }),
    lastTickAt: job.lastTickAt,
    at,
    ...(job.workedMs === undefined ? {} : { workedMs: job.workedMs }),
    ...(job.claim?.workedMs === undefined ? {} : { claimWorkedMs: job.claim.workedMs }),
    ...(job.failure === undefined ? {} : { failure: job.failure }),
    ...(job.claim === null ? {} : { claimPhase: job.claim.phase }),
    ...(job.claim?.status === undefined ? {} : { claimStatus: job.claim.status }),
    ...(job.claim?.credited === undefined ? {} : { claimCredited: job.claim.credited }),
    ...(job.psmRefusals === undefined ? {} : { psmRefusals: job.psmRefusals }),
    ...(job.txs === undefined ? {} : { txs: job.txs }),
  };
}

function applyWorker(record: TopUpRecord, at: number, job: WorkerJobView | null): TopUpRecord {
  if (job === null) return witnessed(record, { worker: { known: false, at } });
  const witnessAt = Math.max(at, job.lastTickAt ?? 0, job.claim?.at ?? 0);
  let next: TopUpRecord = workerObserved(
    { ...witnessed(record, { worker: workerWitness(job, witnessAt) }), confirmedAt: at },
    job,
    at,
  );
  // A job that saw funds is a money observation whatever its phase says. It stands as final: the
  // worker acts on it, at the best block, and says so when a fork takes it away again. A sighting
  // of the deposit on the account counts as it back only when it is newer than the worker's own
  // last read of the account empty. Older, a fork took that block too.
  if (job.depositLeftAt !== undefined) {
    next = depositLeft(next, Math.max(job.depositLeftAt, job.emptyReadAt ?? 0));
  }
  // The worker reports gone only a deposit it counted. One it never did, the app's sighting
  // alone, goes when the worker's latest read found the account empty a minute after it, past
  // any lag between their views of the chain; and is back when its latest read found money
  // there, of any amount, as the worker counts a deposit back.
  const { emptyReadAt, heldReadAt } = job;
  const readEmpty =
    emptyReadAt !== undefined && (heldReadAt === undefined || emptyReadAt > heldReadAt);
  if (job.fundsSeenAt === null && readEmpty) {
    next = sightingDropped(next, emptyReadAt - SIGHTING_DROPPED_AFTER_MS);
  }
  if (heldReadAt !== undefined && !readEmpty) next = undropped(next);
  // A sighting from before the buyer took the deposit back is of money no longer there.
  if (job.fundsSeenAt !== null && job.fundsSeenAt > (next.depositTakenBackAt ?? 0)) {
    next = moneySeen(undropped(next), job.fundsSeenAt, "finalized", "worker");
  }
  // The host's early word: every mint is in a block. Kept through a reorg or a further attempt;
  // only a retry after a failure drops it.
  const { claim } = job;
  if (
    job.phase !== "failed" &&
    claim?.phase === "claiming" &&
    claim.status === "claimed" &&
    next.creditedAt === undefined
  ) {
    next = { ...next, creditedAt: claim.at };
  }
  // What the claim in flight is registered for: a later attempt's amount replaces it.
  const registered =
    job.phase !== "failed" && (claim?.phase === "registering" || claim?.phase === "claiming")
      ? claimedAmount(claim.amount)
      : undefined;
  if (registered !== undefined && registered !== next.claimAmount) {
    next = { ...next, claimAmount: registered };
  }
  const rank = rankOf(next);
  if (job.claim?.phase === "claimed") {
    const claimed = claimedAmount(job.claim.amount ?? job.claim.credited);
    if (next.status.kind === "settled") {
      return claimed !== undefined && next.claimed === undefined ? { ...next, claimed } : next;
    }
    return settled(claimed === undefined ? next : { ...next, claimed }, job.claim.at);
  }
  if (job.phase === "failed") {
    if (atSideExit(next)) return next;
    if (job.failure === "claim" && rank >= 1) {
      // The host would not settle the claim: the conversion is done, so the exit keeps the
      // claim's rank whatever the record had reached.
      return failed(next, at, {
        kind: "mint",
        step: "mint",
        message: job.lastError ?? "the claim failed",
        recoverable: true,
      });
    }
    if ((job.failure === "shortfall" || job.failure === "timeout") && rank >= 1) {
      // The worker has the deposit in hand, so the exit keeps at least the conversion's rank.
      return failed(next, at, {
        kind: "mint",
        step: rank >= 3 ? "mint" : "swap",
        message: job.lastError ?? "funding failed in the background",
        recoverable: true,
      });
    }
    if (job.failure === "held" && rank >= 1) {
      // The PSM refused the mint three times over and the worker stopped with the deposit still
      // on the burner: recoverable, since a re-sent hand-off re-arms the
      // job with a fresh refusal count. The buyer reads the app's own words, not the chain's.
      return failed(next, at, {
        kind: "mint",
        step: rank >= 3 ? "mint" : "swap",
        message: FUNDING_HELD_REASON,
        recoverable: true,
      });
    }
    if (pausedOnPrice(next)) {
      // The wait on the price stopped with the deposit still on the burner: recoverable, since a
      // re-sent hand-off re-arms the job to go on waiting. The buyer reads the app's own words.
      return failed(next, at, {
        kind: "mint",
        step: rank >= 3 ? "mint" : "swap",
        message: FUNDING_PAUSED_REASON,
        recoverable: true,
      });
    }
    if (job.failure === "expired" && rank === 0 && !buyerPaid(next)) {
      return expired(next, at);
    }
    // The deposit came, left the best chain and did not come back: the request ends however the
    // provider counts it paid. Not once the deposit was seen on the account again since, which
    // the hand-off the app then sends re-arms the job for. A direct deposit is the buyer's own
    // transfer, which nothing sends again: its request was asking for a new one, and expires.
    // The worker never counted a deposit the app took back, so its window closes as expired.
    const lost =
      job.failure === "deposit-lost" ||
      (job.failure === "expired" && next.depositDroppedAt !== undefined);
    if (lost && rank === 0 && next.observedAt?.["on-burner"] === undefined) {
      if (isDirectDeposit(next)) return expired(next, at);
      // An expired job's own words name its window, not the deposit that left.
      const said = job.failure === "deposit-lost" ? job.lastError : undefined;
      return failed(next, at, {
        kind: "deposit-lost",
        step: "deposit",
        message: said ?? "the deposit did not come back",
        recoverable: false,
      });
    }
    return next;
  }
  // The trap, until the claim lands: then the job is done as any other.
  if (job.recovery !== undefined && !job.done && rank < 3) {
    return recovering(next, at, job.recovery);
  }
  if (job.done) return rank < 3 ? claiming(next, at) : next;
  if (job.fundsSeenAt !== null && isConvertingStep(job.phase)) {
    const { status } = next;
    const laterStep =
      status.kind === "converting" &&
      CONVERTING_STEP_ORDER[job.phase] > CONVERTING_STEP_ORDER[status.step];
    if (rank < 2 || laterStep) return converting(next, at, job.phase);
  }
  return next;
}

function applyProviderResult(record: TopUpRecord, observation: ProviderResult): TopUpRecord {
  const { at, result, buyerReturnedAt } = observation;
  // The record's own rail keeps its provider; a poll never rewrites it.
  const rail = mergeRail(
    record.rail,
    railFromSwapStatus(record.rail.provider, result, at, observation.delayed),
  );
  const railed = statusObserved(
    rail === record.rail ? record : { ...record, rail },
    result.status,
    at,
  );
  let next = witnessed(railed, { provider: { status: result.status, at } });
  // The adapter's clock, never later than this device's.
  if (buyerReturnedAt !== undefined && next.meldReturnedAt === undefined) {
    next = { ...next, meldReturnedAt: Math.min(buyerReturnedAt, at) };
  }
  if (rail.stage !== "failed" && stageRank(rail.stage) >= stageRank("received")) {
    // The rail reports the buyer paid; a payment reported after the window closed re-opens the
    // request.
    if (next.status.kind === "expired") next = { ...next, status: { kind: "awaiting-deposit" } };
    return moneySeen(next, at, "provisional", "rail");
  }
  // The provider gives up before any money reached the burner: nothing was seen, or only the
  // provider's own side saw it (Meld's "seen" is the fiat leg moving; a decline or a refund can
  // still follow). Money on the burner is the worker's to fail: the rail alone records the word.
  const seenOnlyByProvider =
    next.status.kind === "deposit-seen" &&
    next.status.assurance === "provisional" &&
    (next.status.via === "rail" || next.status.via === "core") &&
    !workerSawFunds(next);
  if (
    rail.stage === "failed" &&
    rail.failure !== undefined &&
    (rankOf(next) === 0 || seenOnlyByProvider) &&
    !atSideExit(next)
  ) {
    return failed(next, at, {
      kind: rail.failure.kind,
      step: "deposit",
      message: rail.failure.message,
      recoverable: false,
    });
  }
  return next;
}

function applyProviderUnreachable(record: TopUpRecord, at: number): TopUpRecord {
  // A poll that cannot confirm the delay must not keep asserting it.
  if (!record.rail.delayed) return record;
  return { ...record, rail: { ...record.rail, delayed: false, updatedAt: at } };
}

function applyProviderGone(record: TopUpRecord, at: number, message: string): TopUpRecord {
  const rail: RailState = {
    ...record.rail,
    status: "failed",
    stage: "failed",
    // The rail could not tell whether the buyer was charged, which is what `unobserved` means
    // everywhere else; the ending is this reducer's own verdict, not one the provider reported.
    failure: { kind: "unknown", message, code: "unobserved" },
    delayed: false,
    updatedAt: at,
  };
  const next = { ...record, rail };
  if (rankOf(next) !== 0 || atSideExit(next)) return next;
  return failed(next, at, { kind: "unknown", step: "deposit", message, recoverable: false });
}

const workerSawFunds = (record: TopUpRecord): boolean => {
  const worker = record.witnesses.worker;
  return worker !== undefined && worker.known && worker.fundsSeenAt !== null;
};

/** The app's read of money on the burner: a money observation, and whatever the status, the
 *  burner sighting and, when the read was final, the deposit final there. */
function moneyOnBurner(record: TopUpRecord, { at, finality, via }: ChainObservation): TopUpRecord {
  const final = finality === "finalized";
  const seen = moneySeen(
    record,
    at,
    final ? "finalized" : "provisional",
    via === "probe" ? "chain" : via,
  );
  const sighted = burnerSighted(seen, at);
  return final ? burnerFinal(sighted, at) : sighted;
}

function applyChain(record: TopUpRecord, observation: ChainObservation): TopUpRecord {
  const { at, burnerNative, finality, block } = observation;
  const reading = { burnerNative, ...(block === undefined ? {} : { block }), at };
  const read: TopUpRecord = {
    ...witnessed(record, { chain: { ...record.witnesses.chain, [finality]: reading } }),
    confirmedAt: at,
  };
  // Money on the account again, of any amount, as the worker counts it back.
  const next = BigInt(burnerNative) > 0n ? undropped(read) : read;
  if (isDirectDeposit(next) && next.deposit !== undefined) {
    if (next.status.kind === "awaiting-deposit") return applyDirectReading(next, observation);
    // An ended one is not brought back by a balance short of the gate: the worker would not
    // convert it, and the journey offers the way to take it back. One whose deposit a fork took
    // records what the buyer sent since, which its ending offers back only when it is there.
    const ended = next.status.kind === "expired" || next.status.kind === "cancelled";
    if (ended && BigInt(burnerNative) < directDepositGate(next)) {
      return depositGone(next) ? applyDirectReading(next, observation) : next;
    }
  }
  if (BigInt(burnerNative) > 0n) {
    if (next.status.kind === "settled") {
      return witnessed(next, {
        conflict: { source: "chain", note: "funds on a settled burner", at },
      });
    }
    return moneyOnBurner(next, observation);
  }
  // A zero read is never a money observation; a finalized one can only unwind a chain-provisional
  // sighting that nothing else has confirmed within the revert window.
  const { status } = next;
  if (
    finality === "finalized" &&
    status.kind === "deposit-seen" &&
    status.assurance === "provisional" &&
    status.via === "chain" &&
    at - status.at > PROVISIONAL_REVERT_MS &&
    !workerSawFunds(next)
  ) {
    return burnerSightingRetracted({ ...next, status: { kind: "awaiting-deposit" } });
  }
  return next;
}

/**
 * A reading of a Polkadot deposit's account while the request waits. The buyer sends it from any
 * wallet, so nothing but the amount says whether it is the deposit: the request moves on once the
 * picked token reaches what the worker converts at, and not before. A balance in another token
 * is recorded first, since that is the one the buyer has to act on; less of the picked token is
 * recorded when there is nothing else. A reading from the deposit watch that finds nothing at
 * all clears a mismatch, since the buyer took the funds back; any other reading leaves it.
 */
function applyDirectReading(record: TopUpRecord, observation: ChainObservation): TopUpRecord {
  const { at, burnerNative, stray } = observation;
  const held = BigInt(burnerNative);
  if (held > 0n && held >= directDepositGate(record)) {
    return without(moneyOnBurner(record, observation), ["depositMismatch"]);
  }
  const found: Omit<DepositMismatchState, "at"> | null =
    stray && BigInt(stray.amount) > 0n
      ? { kind: "token", asset: stray.asset, amount: stray.amount }
      : held > 0n
        ? { kind: "short", asset: record.deposit!.assetSymbol, amount: held.toString() }
        : null;
  if (found === null) return stray === undefined ? record : without(record, ["depositMismatch"]);
  const current = record.depositMismatch;
  const same =
    current?.kind === found.kind &&
    current.asset === found.asset &&
    current.amount === found.amount;
  return same ? record : { ...record, depositMismatch: { ...found, at } };
}

function applyClock(record: TopUpRecord, at: number): TopUpRecord {
  const next = witnessed(record, { clock: { at } });
  const { status, deadline } = next;
  const expirable =
    (status.kind === "awaiting-deposit" ||
      (status.kind === "deposit-seen" &&
        status.assurance === "provisional" &&
        status.via === "chain")) &&
    !depositGone(next);
  /**
   * The bank transfer's clock is the payment watch, not its pay page.
   *
   * A page that closed says the buyer can no longer *start* paying; it says nothing about a
   * transfer already sent, which takes days to land. The rail concludes `expired` itself inside
   * that watch — "it was asked, it answered, no payment existed" — so on this route the local
   * clock is only the backstop for when even the rail can no longer say, and it never contradicts
   * money still in the post. Every other route keeps its rail's own deadline.
   */
  const expiresAt = next.route === "bank" ? paymentWatchUntil(next) : deadline.depositExpiresAt;
  if (expirable && !buyerPaid(next) && expiresAt !== null && at > expiresAt) {
    return expired(next, at);
  }
  return next;
}

function applyUser(record: TopUpRecord, observation: UserObservation): TopUpRecord {
  const { at } = observation;
  switch (observation.event) {
    case "cancelled": {
      // Rank 0 covers awaiting-deposit, expired and the other side exits left from the deposit.
      if (record.status.kind === "cancelled" || rankOf(record) !== 0) return record;
      const { depositExpiresAt } = observation;
      return {
        ...record,
        status: { kind: "cancelled", at },
        cancelledAt: at,
        ...(depositExpiresAt > 0 ? { depositExpiresAt } : {}),
      };
    }
    case "retry": {
      if (record.status.kind !== "failed" || !record.status.recoverable) return record;
      const worker = record.witnesses.worker;
      const step: ConvertingStep =
        worker?.known && isConvertingStep(worker.phase) ? worker.phase : "swap";
      const status: RequestStatus =
        record.failure?.step === "mint"
          ? { kind: "claiming", at }
          : { kind: "converting", at, step };
      return {
        ...without(record, ["failure", "failureReason", "creditedAt", "claimAmount"]),
        status,
        retries: (record.retries ?? 0) + 1,
      };
    }
    case "meld-submitted":
      return record.meldSubmittedAt === undefined ? { ...record, meldSubmittedAt: at } : record;
    case "deposit-skipped":
      return record.depositSkippedAt === undefined ? { ...record, depositSkippedAt: at } : record;
    case "deposit-accepted": {
      // Only a request still on its deposit, or one whose worker holds the deposit for the price,
      // takes new terms; one that has moved on keeps its own.
      const open =
        record.status.kind === "awaiting-deposit" || priceWaitSinceOf(record) !== undefined;
      if (!open || record.deposit === undefined) return record;
      const { terms } = observation;
      return without(
        {
          ...record,
          amountHuman: terms.amountHuman,
          asset: terms.asset,
          sourceAmount: terms.deposit.formatted,
          sourceSymbol: terms.deposit.assetSymbol,
          deposit: { ...record.deposit, ...terms.deposit },
          conversion: terms.conversion,
          handoff: terms.handoff,
        },
        ["depositMismatch", "asksFirst"],
      );
    }
    case "deposit-taken-back": {
      const { status } = record;
      if (status.kind !== "failed" || !status.recoverable || record.failure?.step !== "swap") {
        return record;
      }
      return { ...expired(record, at), depositTakenBackAt: at };
    }
    case "payment-requested": {
      // The purse is asked for the claim's fee: the attempt, its id and the fee's round are
      // stamped before the host is, as a withdrawal stamps its payment. An attempt the host
      // turned out not to know, or that failed for a reason that was not the host's refusal, is
      // asked again under the same id, and its stamp starts over.
      const { attempt, id } = observation;
      const { recovery } = record;
      if (record.status.kind !== "recovering" || recovery === undefined) return record;
      const current = recovery.payment;
      if (current !== undefined && attempt < current.attempt) return record;
      const askable =
        current?.status === "not-found" ||
        (current?.status === "failed" && current.refusal === "other");
      if (current?.attempt === attempt && current.requestedAt !== undefined && !askable) {
        return record;
      }
      const round = observation.round ?? recovery.round;
      return {
        ...record,
        recovery: { ...recovery, payment: { attempt, requestedAt: at, id, round } },
      };
    }
    case "recovery-token-picked": {
      const { recovery } = record;
      if (record.status.kind !== "recovering" || recovery === undefined) return record;
      if (recovery.depositToken === observation.token) return record;
      return { ...record, recovery: { ...recovery, depositToken: observation.token } };
    }
    case "sale-unfundable":
      return record;
  }
}

/** The host's word on the purse's payment of the claim's fee. It moves nothing: the worker
 *  reports the Cash on the burner and the claim. A refusal is kept for the journey to say so. */
function applyHost(record: TopUpRecord, observation: HostObservation): TopUpRecord {
  const { at, payment } = observation;
  const next = witnessed(record, { host: { status: payment.status, at } });
  const { recovery } = next;
  if (recovery?.payment === undefined || payment.attempt !== recovery.payment.attempt) return next;
  // The host's final word stands: a registration that arrives after it changes nothing.
  const current = recovery.payment.status;
  const final = current === "completed" || current === "failed" || current === "partiallyClaimed";
  if (final && payment.status === "processing") return next;
  const updated: HostPayment = {
    ...recovery.payment,
    status: payment.status,
    updatedAt: at,
    ...(payment.reason === undefined ? {} : { reason: payment.reason }),
    ...(payment.refusal === undefined ? {} : { refusal: payment.refusal }),
    ...(payment.actualClaimed === undefined ? {} : { actualClaimed: payment.actualClaimed }),
  };
  return { ...next, recovery: { ...recovery, payment: updated } };
}
