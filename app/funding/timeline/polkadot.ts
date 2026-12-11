// The part of the timeline every route shares: Received and the Polkadot milestones, phases 3 to
// 6, their texts, and the failures past the provider's part.

import { cashAmount } from "../../utils/cash";
import {
  depositLeftAtOf,
  FUNDING_PAUSED_REASON,
  isDirectDeposit,
  pausedOnPrice,
  priceWaitStampOf,
  type TopUpRecord,
} from "../requests/model";
import { mintedOf } from "../requests/views";
import { CLOSE, depositBack, TRY_AGAIN, type PartFailure } from "./failure";
import { earlierFact, factAt } from "./observed";
import { delay, normal, type ProviderPhaseIndex, type TextState, type TimelineText } from "./route";
import type {
  Fact,
  MilestoneIndex,
  PhaseIndex,
  PhaseInput,
  PhasePart,
  ReachedMilestones,
} from "./types";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;

/** The shares, as weights, and the initial expected times of the shared parts. */
const PARTS = {
  /** Its `T` is the route's. */
  seen: { weight: 1 },
  prepare: { weight: 1, expectedMs: 6 * SECOND },
  include: { weight: 2, expectedMs: 12 * SECOND },
  move: { weight: 1, expectedMs: 90 * SECOND },
  register: { weight: 1, expectedMs: 10 * SECOND },
  detect: { weight: 1, expectedMs: 10 * SECOND },
  claim: { weight: 1, expectedMs: 10 * SECOND },
} as const satisfies Record<string, Partial<PhasePart>>;

/** The evidence past which a shared phase is late. Initial values: measure them. */
const LATE = {
  /** Phase 3: fresh reads this long in total after Sent without seeing the funds. */
  unseenMs: 5 * MINUTE,
  /** Phase 3: the deposit left the best chain this long ago and is not back. */
  leftMs: 60 * MINUTE,
  /** Phases 4 to 6: the worker's working time since it took the deposit, since the conversion,
   *  and since it registered the claim. */
  convertWorkedMs: 2 * MINUTE,
  moveWorkedMs: 5 * MINUTE,
  claimWorkedMs: 2 * MINUTE,
} as const;

export type PolkadotPhaseIndex = Exclude<PhaseIndex, ProviderPhaseIndex>;

const isPolkadotPhase = (index: number): index is PolkadotPhaseIndex =>
  Number.isInteger(index) && index >= 2 && index <= 5;

/** A phase of the shared part, from the view's own index. */
export function polkadotPhaseOf(index: number): PolkadotPhaseIndex {
  if (!isPolkadotPhase(index)) throw new RangeError(`Phase ${index} is not a Polkadot phase`);
  return index;
}

type PolkadotMilestones = Pick<ReachedMilestones, "received" | "converted" | "moved" | "added">;

function workerOf(record: TopUpRecord) {
  const worker = record.witnesses.worker;
  return worker?.known ? worker : undefined;
}

/** A settled claim is final on the Host, so it was claimed in a block before. */
const settledAt = ({ status, settledAt }: TopUpRecord): number | undefined =>
  status.kind === "settled" ? (settledAt ?? status.at) : undefined;

/** Received is the deposit as the worker took it, at Asset Hub's best block, or held it for the
 *  pool's price, or the app's own read of it final, whichever came first. Added is the Host's
 *  claim in a block. */
export function polkadotMilestones(record: TopUpRecord): PolkadotMilestones {
  const byWorker = earlierFact(
    factAt(workerOf(record)?.fundsSeenAt ?? undefined),
    factAt(priceWaitStampOf(record)),
  );
  return {
    received: earlierFact(byWorker, factAt(record.observedAt?.["final-on-burner"])),
    converted: factAt(record.converted?.at),
    moved: factAt(record.observedAt?.["cash-on-people"]),
    added: factAt(record.creditedAt ?? settledAt(record)),
  };
}

/** The deposit on the burner in a best block: the app's own read of the burner saw it, with the
 *  time of that read, or the worker followed it into a block. A provider's word is not enough. */
export function depositOnBurner(record: TopUpRecord): Fact | undefined {
  const seenAt = record.observedAt?.["on-burner"];
  if (seenAt !== undefined) return { at: seenAt };
  return record.depositInBlock === undefined ? undefined : {};
}

/** The deposit reached the account and a fork took it back: it was sent, and is awaited again
 *  from when it left. */
export function depositLeftOf(record: TopUpRecord): Fact | undefined {
  const leftAt = depositLeftAtOf(record);
  return leftAt === undefined ? undefined : { at: leftAt };
}

const psmRefused = (record: TopUpRecord): boolean => (workerOf(record)?.psmRefusals ?? 0) > 0;

/** The deposit left the best chain long enough ago to say so: a fork took it, and it has not come
 *  back in the time a provider's transfer is normally sent again. */
function leftLong(record: TopUpRecord, now: number): boolean {
  const leftAt = depositLeftAtOf(record);
  return leftAt !== undefined && now - leftAt > LATE.leftMs;
}

const DEPOSIT_DROPPED =
  "The network dropped your deposit and it hasn't come back yet. We'll keep watching and continue automatically.";

const PRICE_MOVED = "Prices moved. Trying to match your quoted price.";
/** Why a found deposit that asks first waits: the pool gives a deposit of its size too little. */
export const LARGE_DEPOSIT = "This deposit is large for the market.";

/** The worker worked more than `limitMs` since `since`, both on its working-time clock. */
function workedPast(record: TopUpRecord, since: number | undefined, limitMs: number): boolean {
  const worked = workerOf(record)?.workedMs;
  return worked !== undefined && since !== undefined && worked - since > limitMs;
}

/** What phases 3 to 6 read besides the record. */
export interface PolkadotPhaseContext {
  /** The expected time `T` of phase 3's Seen part, the route's. */
  readonly seenExpectedMs: number;
  /** How long this session's reads were fresh, in total, while the funds the provider sent were
   *  not seen. */
  readonly sentUnseenMs: number;
  /** The conversion has waited on the pool's price long enough to say so. */
  readonly priceMoved: boolean;
  readonly now: number;
}

export function polkadotPhase(
  record: TopUpRecord,
  index: PolkadotPhaseIndex,
  { seenExpectedMs, sentUnseenMs, priceMoved, now }: PolkadotPhaseContext,
): PhaseInput {
  switch (index) {
    case 2: {
      // Nothing waits for the deposit to be final: the worker takes it at the best block.
      const seen = depositOnBurner(record) !== undefined;
      return {
        parts: [{ ...PARTS.seen, expectedMs: seenExpectedMs, completed: seen ? {} : undefined }],
        delayed: !seen && (sentUnseenMs > LATE.unseenMs || leftLong(record, now)),
      };
    }
    case 3:
      return {
        parts: [
          { ...PARTS.prepare, completed: factAt(record.conversionPreparedAt) },
          PARTS.include,
        ],
        // The worker's working time starts when it takes the deposit.
        delayed: priceMoved || psmRefused(record) || workedPast(record, 0, LATE.convertWorkedMs),
      };
    case 4:
      return {
        parts: [PARTS.move],
        delayed: workedPast(record, record.converted?.workedMs, LATE.moveWorkedMs),
      };
    case 5:
      return {
        parts: [
          { ...PARTS.register, completed: factAt(record.claimRegisteredAt) },
          { ...PARTS.detect, completed: factAt(record.observedAt?.["host-claiming"]) },
          PARTS.claim,
        ],
        delayed: (workerOf(record)?.claimWorkedMs ?? 0) > LATE.claimWorkedMs,
      };
  }
}

/** The worker's last tick, which moves phases 3 to 6. */
export const workerTickAt = (record: TopUpRecord): number | undefined =>
  workerOf(record)?.lastTickAt ?? undefined;

/** What the texts of phases 3 to 6 read besides the record. */
export type PolkadotTextState = TextState & Pick<PolkadotPhaseContext, "priceMoved">;

export function polkadotText(
  record: TopUpRecord,
  index: PolkadotPhaseIndex,
  { delayed, priceMoved, now }: PolkadotTextState,
): TimelineText {
  switch (index) {
    case 2:
      if (depositOnBurner(record) === undefined && leftLong(record, now)) {
        return { message: delay(DEPOSIT_DROPPED) };
      }
      return {
        message: normal(
          depositOnBurner(record) === undefined
            ? "Your money is arriving"
            : "We've spotted your deposit",
        ),
      };
    case 3:
      if (priceMoved) return { message: delay(record.asksFirst ? LARGE_DEPOSIT : PRICE_MOVED) };
      return {
        message: psmRefused(record)
          ? delay("The conversion paused for a moment and will retry automatically")
          : normal("Converting your money to CASH"),
      };
    case 4:
      return {
        message: delayed
          ? delay("Your CASH is ready and waiting for the network to confirm it")
          : normal("Moving your CASH to your account"),
      };
    case 5:
      return {
        message: normal(
          mintedOf(record) !== undefined
            ? "Adding the rest of your CASH"
            : `Adding ${cashAmount(record.amountHuman)} to your balance`,
        ),
      };
  }
}

const MONEY_SAFE = "Your money is safe, and you won't need to pay again.";

const POLKADOT_FAILURES = {
  held: `We couldn't convert your money to CASH. ${MONEY_SAFE}`,
  conversionTimeout: `Converting your money to CASH took too long. ${MONEY_SAFE}`,
  shortfall: `We received less CASH than expected. ${MONEY_SAFE}`,
  arrivalTimeout: `Moving your CASH to your account took too long. ${MONEY_SAFE}`,
  notClaimed: `We couldn't add CASH to your balance. ${MONEY_SAFE}`,
} as const;

const ADDED: MilestoneIndex = 6;
const MOVED: MilestoneIndex = 5;

type PolkadotCause = keyof typeof POLKADOT_FAILURES | "paused";

/** The cause of a Polkadot part failure, from the worker's failure and the red milestone. A
 *  failure the worker did not name is core's, which fails only the claim. */
function polkadotCause(record: TopUpRecord, failed: number): PolkadotCause {
  if (pausedOnPrice(record)) return "paused";
  switch (workerOf(record)?.failure) {
    case "held":
      return "held";
    case "shortfall":
      return "shortfall";
    case "timeout":
      if (failed === ADDED) return "notClaimed";
      return failed === MOVED ? "arrivalTimeout" : "conversionTimeout";
    default:
      return "notClaimed";
  }
}

/** A direct deposit that is still the token sent, on the top-up's own account: a paused one, or
 *  one already tried again. Past the conversion the money is CASH, so no other cause counts. */
const stillDeposited = (record: TopUpRecord, cause: PolkadotCause): boolean =>
  cause === "paused" ||
  (isDirectDeposit(record) &&
    (record.retries ?? 0) > 0 &&
    (cause === "held" || cause === "conversionTimeout"));

/** The failure of a top-up past the provider's part: the conversion, the move or the claim. Absent
 *  for any other failure. A paused top-up names its token as the way back does. */
export function polkadotFailure(record: TopUpRecord, failed: number): PartFailure | undefined {
  const failure = record.failure;
  if (failure?.kind !== "mint" && failure?.kind !== "under-credit") return undefined;
  const cause = polkadotCause(record, failed);
  const back = depositBack(record);
  const text =
    cause === "paused"
      ? `${FUNDING_PAUSED_REASON} Your ${back.source} is on its own account.`
      : POLKADOT_FAILURES[cause];
  if (!failure.recoverable) return { text, action: CLOSE };
  return {
    text,
    action: TRY_AGAIN,
    ...(stillDeposited(record, cause) ? { fallback: back } : {}),
  };
}
