// The parts of each withdrawal phase: how long each is expected to take on each rail, and what
// completes them short of the next milestone. Time moves a part until a fact arrives.

import {
  isWithdrawalSideExit,
  SENDING_STEP_ORDER,
  type SendingStep,
  type WithdrawalRailProvider,
  type WithdrawalRecord,
} from "../../funding/requests/model";
import type { PhaseInput, PhasePart } from "../../funding/timeline/types";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

/** The expected time of the XCM from People to Asset Hub, the same leg on every rail. About
 *  twice the 30 s measured on a device, so the line does not wait at its end on a slow block. */
const ARRIVAL_MS = MINUTE;

/** The expected time `T` of each phase per rail, in ms. Initial values: measure them. */
const NOMINAL: Readonly<Record<WithdrawalRailProvider, readonly [number, ...number[]]>> = {
  // The direct rail has no provider: the key's step after the arrival is timed apart.
  direct: [90 * SECOND, ARRIVAL_MS],
  // A payout the provider settles in its own time, a bank's included.
  meld: [90 * SECOND, ARRIVAL_MS, 5 * MINUTE, 10 * MINUTE, HOUR, 23 * HOUR],
};

/** The expected time of the key's step on Asset Hub after the arrival: the PSM tier's redeem, or
 *  the transfer on to the destination. About twice the 10 s the redeem measured on a device. */
const AFTER_ARRIVAL_MS = 20 * SECOND;

/** The expected time of a phase on a rail. A rail with no figure for the phase runs on its last:
 *  the direct rail has no rail leg, yet a failure or a retry can leave a direct record on it. */
export function nominalMs(provider: WithdrawalRailProvider, index: number): number {
  const nominal = NOMINAL[provider];
  return nominal[Math.min(Math.max(index, 0), nominal.length - 1)]!;
}

/** The worker is stuck between ticks, or failed without the record having moved. */
export function workerStuck(record: WithdrawalRecord): boolean {
  const worker = record.witnesses.worker;
  if (worker?.known !== true) return false;
  return (
    worker.lastError !== undefined ||
    (worker.failure !== undefined && !isWithdrawalSideExit(record))
  );
}

/** The worker is at the redeem and the PSM has no room for it: it waits there for a mint. */
export function waitingForRoom(record: WithdrawalRecord): boolean {
  const worker = record.witnesses.worker;
  return worker?.known === true && worker.phase === "redeem" && worker.waitingSince !== undefined;
}

/** The conversion's parts, swap then convert, each complete once the worker is past it and the
 *  current one timed from when the worker reached it. */
function conversionParts(record: WithdrawalRecord, expectedMs: number): PhaseInput["parts"] {
  const { status } = record;
  const step = status.kind === "converting" ? status.step : undefined;
  const startedAt = status.kind === "converting" ? status.at : undefined;
  const part = (name: SendingStep): PhasePart => ({
    weight: 1,
    expectedMs: expectedMs / 2,
    ...(step !== undefined && SENDING_STEP_ORDER[step] > SENDING_STEP_ORDER[name]
      ? { completed: {} }
      : {}),
    ...(step === name && startedAt !== undefined ? { startedAt } : {}),
  });
  return [part("swap"), part("convert")];
}

/** The step the key takes on Asset Hub within the arrival's phase: the redeem on the PSM tier,
 *  the transfer on to the destination on the direct rail's other tiers. A sale's payment to its
 *  provider is the next phase, so its other tiers have none. */
function stepAfterArrival(record: WithdrawalRecord): SendingStep | undefined {
  if (record.handoff.tier === "psm") return "redeem";
  return record.rail.provider === "direct" ? "deliver" : undefined;
}

/** The arrival's parts: the funds reaching Asset Hub, then the step the key takes there, when the
 *  phase has one. Each is timed from when the worker reached its step and takes the share of the
 *  line its expected time does. The arrival is complete once the worker is at that step, or once
 *  the PSM held it there. */
function arrivalParts(record: WithdrawalRecord, expectedMs: number): PhaseInput["parts"] {
  const { status } = record;
  const startedAt = status.kind === "converting" ? status.at : undefined;
  const after = stepAfterArrival(record);
  if (after === undefined) {
    return [{ weight: 1, expectedMs, ...(startedAt === undefined ? {} : { startedAt }) }];
  }
  const afterAt = status.kind === "converting" && status.step === after ? status.at : undefined;
  const arrived = afterAt !== undefined || record.failure?.kind === "held";
  return [
    {
      weight: expectedMs,
      expectedMs,
      ...(arrived ? { completed: {} } : startedAt === undefined ? {} : { startedAt }),
    },
    {
      weight: AFTER_ARRIVAL_MS,
      expectedMs: AFTER_ARRIVAL_MS,
      ...(afterAt === undefined ? {} : { startedAt: afterAt }),
    },
  ];
}

export function withdrawalPhase(record: WithdrawalRecord, index: number): PhaseInput {
  const expectedMs = nominalMs(record.rail.provider, index);
  const stuck = workerStuck(record);
  if (index === 0) return { parts: conversionParts(record, expectedMs), delayed: stuck };
  if (index === 1) {
    return { parts: arrivalParts(record, expectedMs), delayed: stuck || waitingForRoom(record) };
  }
  // The hand-off is timed from the rail leg's start; the later phases from the milestone that
  // opened them, which the facts stamp.
  const { status } = record;
  const startedAt = index === 2 && status.kind === "sending" ? status.at : undefined;
  return {
    parts: [{ weight: 1, expectedMs, ...(startedAt === undefined ? {} : { startedAt }) }],
    delayed: stuck || record.rail.delayed === true,
  };
}
