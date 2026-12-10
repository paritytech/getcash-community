// The top-up transition table through the reducer: one `it` per transition of the design's table.

import { describe, expect, it } from "vitest";
import type { PaymentState, SwapStatusResult } from "@getsome/core";
import { migrateRecord } from "../app/funding/requests/migrate";
import {
  buyerPaid,
  DEPOSIT_EXPIRED_REASON,
  depositGone,
  FUNDING_HELD_REASON,
  FUNDING_PAUSED_REASON,
  paymentWatchUntil,
  PROVISIONAL_REVERT_MS,
  type DepositSeenVia,
  type Observation,
  type RequestRecord,
  type TopUpRecord,
  type WorkerJobView,
} from "../app/funding/requests/model";
import { reduce } from "../app/funding/requests/reducer";
import { DIRECT_RESEND_AFTER_MS, directDepositDropped } from "../app/funding/requests/views";
import { polkadotMilestones } from "../app/funding/timeline/polkadot";
import type { ActiveFlowRecord } from "../app/stores/session";
import { requestRefOf, type RequestRef } from "../app/utils/request-index";
import {
  awaitingDepositCryptoRecord,
  cancelledCryptoRecord,
  failedCryptoRecord,
  FIXTURE_NOW,
  settledCardRecord,
  submittedCardRecord,
} from "./fixtures/requests";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** Minutes after the fixture instant; every fixture event lies before it. */
const at = (minutes: number) => FIXTURE_NOW + minutes * MINUTE;

const CRYPTO_REF = requestRefOf("dot-assethub", 3);
const CARD_REF = requestRefOf("meld-card", 2);
const FUNDS = "250000000000";
const SHORTFALL = "shortfall: the deposit is below the swap minimum";
const DECLINED = "Your bank declined the payment. Check your card details or try another card.";
const declined: SwapStatusResult = {
  status: "failed",
  depositFailure: { reason: { code: "declined", message: DECLINED }, kind: "deposit-rejected" },
};

/** A fixture as the reducer first sees it: migrated at the fixture instant. */
function migrated(record: ActiveFlowRecord, ref: RequestRef): RequestRecord {
  const result = migrateRecord(record, ref, FIXTURE_NOW);
  if (result === null) throw new Error("fixture did not migrate");
  return result;
}
const awaiting = () => migrated(awaitingDepositCryptoRecord, CRYPTO_REF);
const card = () => migrated(submittedCardRecord, CARD_REF);

/** A job as the store extracts it from the worker's blob. */
const job = (overrides: Partial<WorkerJobView> = {}): WorkerJobView => ({
  phase: "await-native",
  done: false,
  fundsSeenAt: null,
  lastTickAt: null,
  claim: null,
  ...overrides,
});
const worker = (time: number, view: WorkerJobView | null): Observation => ({
  source: "worker",
  at: time,
  job: view,
});
/** The worker's swap step, one minute after it saw the funds. */
const workerSwap = (seenAt: number): Observation =>
  worker(seenAt + MINUTE, job({ phase: "swap", fundsSeenAt: seenAt, lastTickAt: seenAt + MINUTE }));
const chain = (
  time: number,
  burnerNative: string,
  finality: "best" | "finalized",
  block?: number,
): Observation => ({
  source: "chain",
  at: time,
  burnerNative,
  finality,
  ...(block === undefined ? {} : { block }),
  via: "probe",
});
const clock = (time: number): Observation => ({ source: "clock", at: time });
const meld = (time: number, result: SwapStatusResult): Observation => ({
  source: "provider",
  at: time,
  provider: "meld",
  result,
});
const cancel = (time: number, depositExpiresAt = 0): Observation => ({
  source: "user",
  at: time,
  event: "cancelled",
  depositExpiresAt,
});
const coreDone = (time: number): Observation => ({
  source: "core",
  at: time,
  state: { phase: "done", sourceId: "dot-assethub", result: { id: 3, sourceId: "dot-assethub" } },
});

/** A crypto request the worker is converting: the deposit seen at +1, the swap step at +2. */
const converting = () => reduce(awaiting(), workerSwap(at(1)));
/** The worker's job once the funding leg is done and the host drives the claim. */
const claimingJob = (time: number, claim: NonNullable<WorkerJobView["claim"]>): WorkerJobView =>
  job({ phase: "done", done: true, fundsSeenAt: at(1), lastTickAt: time, claim });
const CLAIM = { amount: "25250000", credited: "0" };
/** A crypto request whose claim the host reported in a block: registered at +3, read in a block
 *  at +4. */
const credited = () =>
  reduce(
    reduce(
      converting(),
      worker(at(3), claimingJob(at(3), { ...CLAIM, phase: "claiming", at: at(3) })),
    ),
    worker(
      at(4),
      claimingJob(at(4), { ...CLAIM, phase: "claiming", status: "claimed", at: at(3) }),
    ),
  );

describe("request reducer: top-up transitions", () => {
  it("start record then worker swap → converting(swap)", () => {
    const record = reduce(awaiting(), workerSwap(at(1)));
    expect(record.status).toEqual({ kind: "converting", at: at(2), step: "swap" });
    expect(record.funded).toBe(at(1));
    expect(record.witnesses.worker).toEqual({
      known: true,
      phase: "swap",
      done: false,
      fundsSeenAt: at(1),
      lastTickAt: at(2),
      at: at(2),
    });
    expect(record.confirmedAt).toBe(at(2));
    expect(record.updatedAt).toBe(at(2));
  });

  it("worker claimed → settled with claimed amount", () => {
    const claimed = job({
      phase: "done",
      done: true,
      fundsSeenAt: at(1),
      lastTickAt: at(10),
      claim: { phase: "claimed", amount: "25250000", at: at(10) },
    });
    const record = reduce(converting(), worker(at(11), claimed));
    expect(record.status).toEqual({ kind: "settled", at: at(10) });
    expect(record.settledAt).toBe(at(10));
    expect(record.claimed).toBe("25250000");
    expect(record.witnesses.worker).toMatchObject({
      known: true,
      claimPhase: "claimed",
      at: at(11),
    });
  });

  it("core done → settled; later worker claimed only fills claimed", () => {
    const settled = reduce(converting(), coreDone(at(5)));
    expect(settled.status).toEqual({ kind: "settled", at: at(5) });
    expect(settled.settledAt).toBe(at(5));
    expect(settled.claimed).toBeUndefined();
    expect(settled.witnesses.core).toEqual({ phase: "done", at: at(5) });

    const claimed = job({
      phase: "done",
      done: true,
      fundsSeenAt: at(1),
      lastTickAt: at(6),
      claim: { phase: "claimed", amount: "25250000", at: at(6) },
    });
    const later = reduce(settled, worker(at(7), claimed));
    expect(later.status).toEqual({ kind: "settled", at: at(5) });
    expect(later.settledAt).toBe(at(5));
    expect(later.claimed).toBe("25250000");
    expect(later.confirmedAt).toBe(at(7));
    expect(later.updatedAt).toBe(at(7));
  });

  it("a bank transfer expires on the payment watch, not when its pay page lapses", () => {
    const page = FIXTURE_NOW + 24 * 60 * MINUTE;
    // The same request unsent: `buyerPaid` is what otherwise stops the clock, and a buyer who
    // never tapped "I've sent funds" is exactly the one this protects.
    const { meldSubmittedAt: _unsent, ...unsubmitted } = submittedCardRecord;
    const terms = { ...unsubmitted, startedAt: FIXTURE_NOW, depositExpiresAt: page };
    const transfer = migrated(
      { ...terms, sourceId: "meld-bank", tradeN: 4 },
      requestRefOf("meld-bank", 4),
    );
    expect(transfer.route).toBe("bank");

    // Past the page, inside the watch: the money may still be in the post, and the rail is still
    // being asked. Saying "expired" here would contradict a transfer already sent.
    expect(reduce(transfer, clock(page + MINUTE)).status).toEqual({ kind: "awaiting-deposit" });

    // Past the watch, where even the rail can no longer answer: the clock is the backstop.
    const done = reduce(transfer, clock(paymentWatchUntil(transfer) + 1));
    expect(done.status).toMatchObject({ kind: "expired" });
    expect(done.failureReason).toBe(DEPOSIT_EXPIRED_REASON);

    // The card keeps its rail's own deadline: its charge is instant, so a lapsed page is the end.
    const card5 = migrated({ ...terms, tradeN: 5 }, requestRefOf("meld-card", 5));
    expect(reduce(card5, clock(page + MINUTE)).status).toMatchObject({ kind: "expired" });
  });

  it("clock past deadline while rail waiting → expired with DEPOSIT_EXPIRED_REASON", () => {
    const record = awaiting();
    const deadline = awaitingDepositCryptoRecord.depositExpiresAt!;
    expect(record.deadline).toEqual({ depositExpiresAt: deadline, source: "rail" });
    expect(reduce(record, clock(deadline)).status).toEqual({ kind: "awaiting-deposit" });

    const expired = reduce(record, clock(deadline + 1));
    expect(expired.status).toEqual({ kind: "expired", at: deadline + 1 });
    expect(expired.failureReason).toBe(DEPOSIT_EXPIRED_REASON);
    expect(expired.failure).toEqual({
      kind: "expired",
      step: "deposit",
      message: DEPOSIT_EXPIRED_REASON,
      recoverable: false,
    });
    expect(expired.witnesses.clock).toEqual({ at: deadline + 1 });
  });

  it("clock past deadline while rail received → no change", () => {
    const record = awaiting();
    const deadline = awaitingDepositCryptoRecord.depositExpiresAt!;
    const paid: RequestRecord = {
      ...record,
      rail: { ...record.rail, status: "receiving", stage: "received" },
    };
    const ticked = reduce(paid, clock(deadline + 1));
    expect(ticked.status).toEqual({ kind: "awaiting-deposit" });
    expect(ticked.failureReason).toBeUndefined();
    expect(ticked.failure).toBeUndefined();
    expect(ticked.witnesses.clock).toEqual({ at: deadline + 1 });
  });

  it("user cancelled from awaiting-deposit → cancelled; from converting → no change", () => {
    const deadline = awaitingDepositCryptoRecord.depositExpiresAt!;
    const cancelled = reduce(awaiting(), cancel(at(1), deadline));
    expect(cancelled.status).toEqual({ kind: "cancelled", at: at(1) });
    expect(cancelled.cancelledAt).toBe(at(1));
    expect(cancelled.depositExpiresAt).toBe(deadline);
    expect(cancelled.updatedAt).toBe(at(1));

    const busy = converting();
    expect(reduce(busy, cancel(at(3), deadline))).toBe(busy);
  });

  it("provider received → deposit-seen provisional via rail; un-expires an expired record", () => {
    const seen = reduce(card(), meld(at(1), { status: "receiving" }));
    expect(seen.rail).toEqual({
      provider: "meld",
      status: "receiving",
      stage: "received",
      updatedAt: at(1),
    });
    expect(seen.status).toEqual({
      kind: "deposit-seen",
      at: at(1),
      assurance: "provisional",
      via: "rail",
    });
    expect(seen.funded).toBe(at(1));
    expect(seen.witnesses.provider).toEqual({ status: "receiving", at: at(1) });

    const deadline = submittedCardRecord.startedAt + DAY;
    expect(card().deadline).toEqual({ depositExpiresAt: deadline, source: "route" });
    // The buyer's paid stamp keeps a submitted card from expiring; an unsubmitted one does.
    const { meldSubmittedAt: _stamp, ...unsubmitted } = card();
    const expired = reduce(unsubmitted, clock(deadline + 1));
    expect(expired.status).toEqual({ kind: "expired", at: deadline + 1 });
    const revived = reduce(expired, meld(deadline + 2, { status: "receiving" }));
    expect(revived.status).toEqual({
      kind: "deposit-seen",
      at: deadline + 2,
      assurance: "provisional",
      via: "rail",
    });
    expect(revived.failureReason).toBeUndefined();
    expect(revived.failure).toBeUndefined();
  });

  it("provider failed at rank 0 → failed non-recoverable; at rank 2 → rail only", () => {
    const failed = reduce(card(), meld(at(1), declined));
    expect(failed.status).toEqual({ kind: "failed", at: at(1), recoverable: false });
    expect(failed.failure).toEqual({
      kind: "deposit-rejected",
      step: "deposit",
      message: DECLINED,
      recoverable: false,
    });
    expect(failed.failureReason).toBe(DECLINED);
    expect(failed.rail).toEqual({
      provider: "meld",
      status: "failed",
      stage: "failed",
      failure: { kind: "deposit-rejected", message: DECLINED, code: "declined" },
      updatedAt: at(1),
    });

    const busy = reduce(card(), workerSwap(at(1)));
    expect(busy.status).toEqual({ kind: "converting", at: at(2), step: "swap" });
    const railOnly = reduce(busy, meld(at(3), declined));
    expect(railOnly.status).toEqual(busy.status);
    expect(railOnly.failure).toBeUndefined();
    expect(railOnly.failureReason).toBeUndefined();
    expect(railOnly.rail.stage).toBe("failed");
  });

  it("provider received then failed → failed non-recoverable; after a worker sighting the failure is rail only", () => {
    // Meld's sighting is the fiat leg moving; a decline can still follow it, and the record fails.
    const seen = reduce(card(), meld(at(1), { status: "receiving" }));
    expect(seen.status).toMatchObject({ kind: "deposit-seen", via: "rail" });
    const failed = reduce(seen, meld(at(2), declined));
    expect(failed.status).toEqual({ kind: "failed", at: at(2), recoverable: false });
    expect(failed.failure?.step).toBe("deposit");
    expect(failed.failure?.message).toBe(DECLINED);
    expect(failed.failureReason).toBe(DECLINED);
    expect(failed.rail.stage).toBe("failed");

    // The worker has the deposit in hand: the money leg is its to fail, the rail alone records
    // the provider's word.
    const onBurner = reduce(seen, worker(at(2), job({ fundsSeenAt: at(2), lastTickAt: at(2) })));
    expect(onBurner.status).toEqual({
      kind: "deposit-seen",
      at: at(1),
      assurance: "finalized",
      via: "rail",
    });
    const railOnly = reduce(onBurner, meld(at(3), declined));
    expect(railOnly.status).toEqual(onBurner.status);
    expect(railOnly.failure).toBeUndefined();
    expect(railOnly.failureReason).toBeUndefined();
    expect(railOnly.rail.stage).toBe("failed");
  });

  it("chain funds at best → deposit-seen provisional; worker fundsSeenAt upgrades to finalized", () => {
    const provisional = reduce(awaiting(), chain(at(1), FUNDS, "best", 8_000_100));
    expect(provisional.status).toEqual({
      kind: "deposit-seen",
      at: at(1),
      assurance: "provisional",
      via: "chain",
    });
    expect(provisional.funded).toBe(at(1));
    expect(provisional.witnesses.chain).toEqual({
      best: { burnerNative: FUNDS, block: 8_000_100, at: at(1) },
    });
    expect(provisional.confirmedAt).toBe(at(1));

    // The worker saw the funds half a minute before the probe; its tick has not moved on yet.
    const seenAt = at(1) - 30_000;
    const finalized = reduce(
      provisional,
      worker(at(2), job({ fundsSeenAt: seenAt, lastTickAt: at(2) })),
    );
    expect(finalized.status).toEqual({
      kind: "deposit-seen",
      at: at(1),
      assurance: "finalized",
      via: "chain",
    });
    expect(finalized.funded).toBe(seenAt);
  });

  it("chain funds on cancelled/expired/failed(rank 0) → deposit-seen (resurrection)", () => {
    const deadline = awaitingDepositCryptoRecord.depositExpiresAt!;
    const cases: [string, RequestRecord, number][] = [
      ["cancelled", migrated(cancelledCryptoRecord, requestRefOf("dot-assethub", 1)), at(5)],
      ["expired", reduce(awaiting(), clock(deadline + 1)), deadline + 5],
      ["failed", migrated(failedCryptoRecord, requestRefOf("dot-assethub", 2)), at(5)],
    ];
    for (const [name, start, time] of cases) {
      const revived = reduce(start, chain(time, FUNDS, "finalized"));
      expect(revived.status, name).toEqual({
        kind: "deposit-seen",
        at: time,
        assurance: "finalized",
        via: "chain",
      });
      expect(revived.cancelledAt, name).toBeUndefined();
      expect(revived.failureReason, name).toBeUndefined();
      expect(revived.failure, name).toBeUndefined();
      expect(revived.refunded, name).toBeUndefined();
    }
    // The failed fixture had already seen its deposit; the earliest sighting stands.
    const [, failedStart] = cases[2]!;
    expect(reduce(failedStart, chain(at(5), FUNDS, "finalized")).funded).toBe(
      failedCryptoRecord.funded,
    );
  });

  it("chain zero → status unchanged; witness recorded", () => {
    const busy = converting();
    const read = reduce(busy, chain(at(3), "0", "finalized"));
    expect(read.status).toEqual(busy.status);
    expect(read.funded).toBe(busy.funded);
    expect(read.witnesses.chain).toEqual({ finalized: { burnerNative: "0", at: at(3) } });
    expect(read.confirmedAt).toBe(at(3));

    const empty = reduce(awaiting(), chain(at(3), "0", "best"));
    expect(empty.status).toEqual({ kind: "awaiting-deposit" });
    expect(empty.funded).toBeUndefined();
  });

  it("chain zero after PROVISIONAL_REVERT_MS reverts a chain-provisional deposit-seen", () => {
    const provisional = reduce(awaiting(), chain(at(1), FUNDS, "best"));
    const within = reduce(provisional, chain(at(1) + PROVISIONAL_REVERT_MS, "0", "finalized"));
    expect(within.status).toEqual(provisional.status);

    // Only a finalized read can unwind the sighting.
    const bestZero = reduce(provisional, chain(at(1) + PROVISIONAL_REVERT_MS + 1, "0", "best"));
    expect(bestZero.status).toEqual(provisional.status);

    const reverted = reduce(
      provisional,
      chain(at(1) + PROVISIONAL_REVERT_MS + 1, "0", "finalized"),
    );
    expect(reverted.status).toEqual({ kind: "awaiting-deposit" });
    // The sighting was never there, so the record forgets it.
    expect(provisional).toMatchObject({ observedAt: { "on-burner": at(1) } });
    expect(reverted).not.toHaveProperty(["observedAt", "on-burner"]);
    expect(reverted.witnesses.chain?.finalized).toEqual({
      burnerNative: "0",
      at: at(1) + PROVISIONAL_REVERT_MS + 1,
    });
  });

  it("worker phase lower than current rank → no change", () => {
    const arriving = reduce(
      awaiting(),
      worker(at(2), job({ phase: "await-arrival", fundsSeenAt: at(1), lastTickAt: at(2) })),
    );
    expect(arriving.status).toEqual({ kind: "converting", at: at(2), step: "await-arrival" });

    const stale = reduce(
      arriving,
      worker(at(3), job({ phase: "swap", fundsSeenAt: at(1), lastTickAt: at(3) })),
    );
    expect(stale.status).toEqual(arriving.status);
    // The swap and the send are one program, so awaiting the arrival is still the conversion.
    expect(stale.witnesses.worker).toMatchObject({ known: true, phase: "swap", at: at(3) });

    const claiming = reduce(
      arriving,
      worker(at(4), job({ phase: "done", done: true, fundsSeenAt: at(1), lastTickAt: at(4) })),
    );
    expect(claiming.status).toEqual({ kind: "claiming", at: at(4) });
    const behind = reduce(
      claiming,
      worker(at(5), job({ phase: "swap", fundsSeenAt: at(1), lastTickAt: at(5) })),
    );
    expect(behind.status).toEqual(claiming.status);
  });

  it("stale observation (earlier at than the source witness) is dropped", () => {
    const record = reduce(awaiting(), worker(at(2), job({ lastTickAt: at(2) })));
    expect(record.witnesses.worker).toMatchObject({ known: true, at: at(2) });
    expect(reduce(record, workerSwap(at(0)))).toBe(record);

    // A chain read is checked against its own finality only.
    const best = reduce(record, chain(at(3), "0", "best"));
    const finalized = reduce(best, chain(at(2) + 30_000, "0", "finalized"));
    expect(finalized.witnesses.chain).toEqual({
      best: { burnerNative: "0", at: at(3) },
      finalized: { burnerNative: "0", at: at(2) + 30_000 },
    });
    expect(reduce(finalized, chain(at(2), "0", "best"))).toBe(finalized);
  });

  it("settled record: chain funds → conflict witness only", () => {
    const settled = migrated(settledCardRecord, requestRefOf("meld-card", 1));
    const read = reduce(settled, chain(at(1), FUNDS, "finalized"));
    expect(read.status).toEqual(settled.status);
    expect(read.funded).toBe(settledCardRecord.funded);
    expect(read.claimed).toBe(settledCardRecord.claimed);
    expect(read.witnesses.conflict).toEqual({
      source: "chain",
      note: "funds on a settled burner",
      at: at(1),
    });
    expect(read.witnesses.chain).toEqual({ finalized: { burnerNative: FUNDS, at: at(1) } });
    expect(read.confirmedAt).toBe(at(1));
    expect(read.updatedAt).toBe(at(1));
  });

  it("worker shortfall at converting → failed(recoverable); user retry → converting(swap)", () => {
    const shortfall = job({
      phase: "failed",
      failure: "shortfall",
      lastError: SHORTFALL,
      fundsSeenAt: at(1),
      lastTickAt: at(5),
    });
    const failed = reduce(converting(), worker(at(5), shortfall));
    expect(failed.status).toEqual({ kind: "failed", at: at(5), recoverable: true });
    expect(failed.failure).toEqual({
      kind: "mint",
      step: "swap",
      message: SHORTFALL,
      recoverable: true,
    });
    expect(failed.failureReason).toBe(SHORTFALL);

    const retried = reduce(failed, { source: "user", at: at(6), event: "retry" });
    expect(retried.status).toEqual({ kind: "converting", at: at(6), step: "swap" });
    expect(retried.failure).toBeUndefined();
    expect(retried.failureReason).toBeUndefined();
  });

  it("worker held at converting → failed(recoverable) in the app's words; user retry → converting(swap)", () => {
    const held = job({
      phase: "failed",
      failure: "held",
      lastError: "funding held: the PSM refused the mint 3 times, last: Psm.MintingStopped",
      fundsSeenAt: at(1),
      lastTickAt: at(5),
    });
    const failed = reduce(converting(), worker(at(5), held));
    expect(failed.status).toEqual({ kind: "failed", at: at(5), recoverable: true });
    expect(failed.failure).toEqual({
      kind: "mint",
      step: "swap",
      message: FUNDING_HELD_REASON,
      recoverable: true,
    });
    expect(failed.failureReason).toBe(FUNDING_HELD_REASON);
    expect(failed.witnesses.worker).toMatchObject({ known: true, failure: "held" });

    const retried = reduce(failed, { source: "user", at: at(6), event: "retry" });
    expect(retried.status).toEqual({ kind: "converting", at: at(6), step: "swap" });
    expect(retried.failure).toBeUndefined();
    expect(retried.failureReason).toBeUndefined();
  });

  it("counts the user's retries", () => {
    const held = (time: number) =>
      worker(time, job({ phase: "failed", failure: "held", fundsSeenAt: at(1), lastTickAt: time }));
    const retry = (time: number): Observation => ({ source: "user", at: time, event: "retry" });
    const failed = reduce(converting(), held(at(5)));
    expect(failed.retries).toBeUndefined();
    const once = reduce(failed, retry(at(6)));
    expect(once.retries).toBe(1);
    expect(reduce(reduce(once, held(at(7))), retry(at(8))).retries).toBe(2);
  });

  it("worker expired at rank 1 → ignored", () => {
    const seen = reduce(awaiting(), chain(at(1), FUNDS, "finalized"));
    expect(seen.status.kind).toBe("deposit-seen");
    const ignored = reduce(
      seen,
      worker(at(2), job({ phase: "failed", failure: "expired", lastTickAt: at(2) })),
    );
    expect(ignored.status).toEqual(seen.status);
    expect(ignored.failureReason).toBeUndefined();
    expect(ignored.failure).toBeUndefined();
    expect(ignored.witnesses.worker).toMatchObject({
      known: true,
      phase: "failed",
      failure: "expired",
    });
  });

  it.each(["expired", "cancelled"])(
    "worker %s on a wait on the price → failed(recoverable) in the app's words, a direct deposit only",
    (failure) => {
      const stopped = worker(
        at(3),
        job({
          phase: "failed",
          failure,
          lastError: "cancelled by the surface",
          priceWaitSince: at(2),
          lastTickAt: at(3),
        }),
      );
      const paused = reduce(reduce(awaiting(), chain(at(1), FUNDS, "finalized")), stopped);
      expect(paused.status).toEqual({ kind: "failed", at: at(3), recoverable: true });
      expect(paused.failure).toEqual({
        kind: "mint",
        step: "swap",
        message: FUNDING_PAUSED_REASON,
        recoverable: true,
      });
      expect(paused.failureReason).toBe(FUNDING_PAUSED_REASON);

      const retried = reduce(paused, { source: "user", at: at(4), event: "retry" });
      expect(retried.status).toEqual({ kind: "converting", at: at(4), step: "swap" });

      const paid = reduce(card(), chain(at(1), FUNDS, "finalized"));
      const ignored = reduce(paid, stopped);
      expect(ignored.status).toEqual(paid.status);
      expect(ignored.failure).toBeUndefined();
    },
  );

  it("deposit taken back → expired, a failed conversion only; the job's old sighting does not undo it", () => {
    const takenBack: Observation = { source: "user", at: at(4), event: "deposit-taken-back" };
    const held = job({ phase: "failed", failure: "held", fundsSeenAt: at(1), lastTickAt: at(3) });
    const ended = reduce(reduce(converting(), worker(at(3), held)), takenBack);
    expect(ended.status).toEqual({ kind: "expired", at: at(4) });
    expect(ended.failureReason).toBe(DEPOSIT_EXPIRED_REASON);
    expect(reduce(ended, worker(at(5), held)).status).toEqual(ended.status);

    // A deposit the job sees after that is money again.
    const seenAgain = job({ phase: "swap", fundsSeenAt: at(6), lastTickAt: at(7) });
    expect(reduce(ended, worker(at(7), seenAgain)).status.kind).toBe("converting");

    const live = converting();
    expect(reduce(live, takenBack)).toBe(live);
    const unclaimed = job({ phase: "failed", failure: "claim", done: true, fundsSeenAt: at(1) });
    const atTheClaim = reduce(live, worker(at(3), unclaimed));
    expect(atTheClaim.failure?.step).toBe("mint");
    expect(reduce(atTheClaim, takenBack)).toBe(atTheClaim);
  });

  it("worker claim failure → failed(recoverable) at the mint step; user retry → claiming", () => {
    const CLAIM_SHORT = "the host settled the claim short";
    const claiming = reduce(
      converting(),
      worker(at(3), job({ phase: "done", done: true, fundsSeenAt: at(1), lastTickAt: at(3) })),
    );
    expect(claiming.status).toEqual({ kind: "claiming", at: at(3) });

    const failed = reduce(
      claiming,
      worker(
        at(5),
        job({
          phase: "failed",
          failure: "claim",
          lastError: CLAIM_SHORT,
          done: true,
          fundsSeenAt: at(1),
          lastTickAt: at(5),
        }),
      ),
    );
    expect(failed.status).toEqual({ kind: "failed", at: at(5), recoverable: true });
    expect(failed.failure).toEqual({
      kind: "mint",
      step: "mint",
      message: CLAIM_SHORT,
      recoverable: true,
    });
    expect(failed.failureReason).toBe(CLAIM_SHORT);
    expect(failed.witnesses.worker).toMatchObject({
      known: true,
      phase: "failed",
      failure: "claim",
    });

    const retried = reduce(failed, { source: "user", at: at(6), event: "retry" });
    expect(retried.status).toEqual({ kind: "claiming", at: at(6) });
    expect(retried.failure).toBeUndefined();
    expect(retried.failureReason).toBeUndefined();
  });

  it("worker sizing and registering phases leave the record claiming and record the phase", () => {
    const registering = reduce(
      converting(),
      worker(
        at(3),
        job({
          phase: "done",
          done: true,
          fundsSeenAt: at(1),
          lastTickAt: at(3),
          claim: { phase: "registering", credited: "0", at: at(3) },
        }),
      ),
    );
    expect(registering.status).toEqual({ kind: "claiming", at: at(3) });
    expect(registering.claimed).toBeUndefined();
    expect(registering.settledAt).toBeUndefined();
    expect(registering.witnesses.worker).toMatchObject({
      known: true,
      claimPhase: "registering",
    });
    expect(registering.witnesses.worker).not.toHaveProperty("claimStatus");

    const claimed = reduce(
      registering,
      worker(
        at(4),
        job({
          phase: "done",
          done: true,
          fundsSeenAt: at(1),
          lastTickAt: at(4),
          claim: {
            phase: "claimed",
            amount: "20250000",
            credited: "20250000",
            at: at(4),
            status: "settled",
          },
        }),
      ),
    );
    expect(claimed.status).toEqual({ kind: "settled", at: at(4) });
    expect(claimed.settledAt).toBe(at(4));
    expect(claimed.claimed).toBe("20250000");
    expect(claimed.witnesses.worker).toMatchObject({
      known: true,
      claimPhase: "claimed",
      claimStatus: "settled",
    });
  });

  it("the host's early word stamps creditedAt once; the record stays claiming until the final word", () => {
    const registered = reduce(
      converting(),
      worker(at(3), claimingJob(at(3), { ...CLAIM, phase: "claiming", at: at(3) })),
    );
    expect(registered.status).toEqual({ kind: "claiming", at: at(3) });
    expect(registered.creditedAt).toBeUndefined();

    const inBlock = credited();
    expect(inBlock.creditedAt).toBe(at(3));
    expect(inBlock.status).toEqual({ kind: "claiming", at: at(3) });
    expect(inBlock.settledAt).toBeUndefined();
    expect(inBlock.claimed).toBeUndefined();
    expect(inBlock.witnesses.worker).toMatchObject({
      claimPhase: "claiming",
      claimStatus: "claimed",
      at: at(4),
    });

    // The host steps back after a reorg or a restart, or the worker starts a further attempt:
    // the stamp stays and the record keeps being followed.
    const later: NonNullable<WorkerJobView["claim"]>[] = [
      { ...CLAIM, phase: "claiming", status: "claiming", at: at(3) },
      { ...CLAIM, phase: "claiming", status: "detecting", at: at(3) },
      { phase: "sizing", credited: "0", at: 0 },
      { ...CLAIM, phase: "registering", at: at(6) },
      { ...CLAIM, phase: "claiming", status: "claimed", at: at(6) },
    ];
    for (const claim of later) {
      const name = `${claim.phase}/${claim.status ?? "-"}`;
      const stepped = reduce(inBlock, worker(at(7), claimingJob(at(7), claim)));
      expect(stepped.creditedAt, name).toBe(at(3));
      expect(stepped.status, name).toEqual({ kind: "claiming", at: at(3) });
      expect(stepped.settledAt, name).toBeUndefined();
    }

    const settled = reduce(
      inBlock,
      worker(
        at(8),
        claimingJob(at(8), {
          phase: "claimed",
          amount: "25250000",
          credited: "25250000",
          status: "claimed",
          at: at(8),
        }),
      ),
    );
    expect(settled.status).toEqual({ kind: "settled", at: at(8) });
    expect(settled.settledAt).toBe(at(8));
    expect(settled.claimed).toBe("25250000");
    expect(settled.creditedAt).toBe(at(3));
  });

  it("a failure after the host's early word fails the record as it does today; a retry drops the stamp", () => {
    const inBlock = credited();
    const failedJob = (failure: "claim" | "timeout") =>
      job({
        phase: "failed",
        failure,
        lastError: `${failure} failed`,
        done: true,
        fundsSeenAt: at(1),
        lastTickAt: at(8),
        claim: { ...CLAIM, phase: "claiming", status: "claimed", at: at(3) },
      });
    for (const failure of ["claim", "timeout"] as const) {
      const failed = reduce(inBlock, worker(at(8), failedJob(failure)));
      expect(failed.status, failure).toEqual({ kind: "failed", at: at(8), recoverable: true });
      expect(failed.failure, failure).toEqual({
        kind: "mint",
        step: "mint",
        message: `${failure} failed`,
        recoverable: true,
      });
      expect(failed.settledAt, failure).toBeUndefined();
      expect(failed.creditedAt, failure).toBe(at(3));
    }

    const failed = reduce(inBlock, worker(at(8), failedJob("claim")));
    const retried = reduce(failed, { source: "user", at: at(9), event: "retry" });
    expect(retried.status).toEqual({ kind: "claiming", at: at(9) });
    expect(retried.creditedAt).toBeUndefined();
    expect(failed.claimAmount).toBe(CLAIM.amount);
    expect(retried.claimAmount).toBeUndefined();
    // The failed job's claim says nothing of the attempt the retry starts.
    expect(reduce(retried, worker(at(10), failedJob("claim"))).claimAmount).toBeUndefined();

    // A failed job's last host word never stamps a record.
    const registered = reduce(
      converting(),
      worker(at(3), claimingJob(at(3), { ...CLAIM, phase: "claiming", at: at(3) })),
    );
    expect(reduce(registered, worker(at(8), failedJob("claim"))).creditedAt).toBeUndefined();
  });

  it("keeps what the claim in flight is registered for, and a later attempt's amount replaces it", () => {
    const steps: [string, NonNullable<WorkerJobView["claim"]>, string | undefined][] = [
      ["sizing", { phase: "sizing", credited: "0", at: 0 }, undefined],
      ["registering", { ...CLAIM, phase: "registering", at: at(3) }, "25250000"],
      ["claiming", { ...CLAIM, phase: "claiming", at: at(3) }, "25250000"],
      ["next attempt, sizing", { phase: "sizing", credited: "10000000", at: 0 }, "25250000"],
      [
        "next attempt, registering",
        { phase: "registering", amount: "15250000", credited: "10000000", at: at(3) },
        "15250000",
      ],
    ];
    let record = converting();
    steps.forEach(([name, claim, registered], index) => {
      record = reduce(record, worker(at(3 + index), claimingJob(at(3 + index), claim)));
      expect(record.claimAmount, name).toBe(registered);
      expect(record.claimed, name).toBeUndefined();
    });

    const claimed = reduce(
      record,
      worker(
        at(9),
        claimingJob(at(9), {
          phase: "claimed",
          amount: "25250000",
          credited: "25250000",
          at: at(9),
        }),
      ),
    );
    expect(claimed.claimed).toBe("25250000");
    expect(claimed.claimAmount).toBe("15250000");
  });

  it("unchanged observation returns the same object reference", () => {
    const busy = converting();
    expect(reduce(busy, cancel(at(3)))).toBe(busy);
    expect(reduce(busy, { source: "user", at: at(3), event: "retry" })).toBe(busy);

    const submitted = card();
    expect(submitted.meldSubmittedAt).toBe(submittedCardRecord.meldSubmittedAt);
    expect(reduce(submitted, { source: "user", at: at(1), event: "meld-submitted" })).toBe(
      submitted,
    );
  });

  it("a deposit-skipped user event stamps depositSkippedAt once, then is idempotent", () => {
    const record = awaiting();
    expect(record.depositSkippedAt).toBeUndefined();
    const skipped = reduce(record, { source: "user", at: at(1), event: "deposit-skipped" });
    expect(skipped.depositSkippedAt).toBe(at(1));
    // A second press keeps the first stamp and returns the same reference.
    expect(reduce(skipped, { source: "user", at: at(2), event: "deposit-skipped" })).toBe(skipped);
  });

  it("the buyer's return, as the provider reports it, is kept once and is not a payment", () => {
    const { meldSubmittedAt: _stamp, ...unsubmitted } = card();
    const back = (time: number, buyerReturnedAt: number): Observation => ({
      source: "provider",
      provider: "meld",
      at: time,
      result: { status: "waiting" },
      buyerReturnedAt,
    });
    const returned = reduce(unsubmitted, back(at(2), at(1)));
    expect(returned.meldReturnedAt).toBe(at(1));
    expect(returned.meldSubmittedAt).toBeUndefined();
    expect(returned.status).toEqual(unsubmitted.status);
    expect(reduce(returned, back(at(4), at(3))).meldReturnedAt).toBe(at(1));
    // The adapter's clock runs ahead of this device's.
    expect(reduce(unsubmitted, back(at(2), at(9))).meldReturnedAt).toBe(at(2));
  });
});

describe("request reducer: top-up timeline facts", () => {
  type Swap = Extract<PaymentState, { phase: "swapping" }>["swap"];
  const deposit = {
    address: "5Burner",
    amount: 1n,
    formatted: "1",
    assetSymbol: "DOT",
    expiresAt: 0,
  };
  /** Core's view of the rail, as a session reports it before any provider poll has. */
  const swapping = (time: number, swap: Swap): Observation => ({
    source: "core",
    at: time,
    state: { phase: "swapping", sourceId: "dot-assethub", quote: null, deposit, swap },
  });
  const topUp = (record: RequestRecord): TopUpRecord => {
    if (record.kind !== "top-up") throw new Error("not a top-up");
    return record;
  };
  /** Reduces each step's observation and checks the whole facts against everything expected so
   *  far, updated with the step's own: a fact the step does not name must hold. */
  function replay<F extends object>(
    start: RequestRecord,
    factsOf: (record: TopUpRecord) => F,
    steps: readonly (readonly [Observation, Partial<F>])[],
  ): void {
    let record = start;
    let expected: Partial<F> = {};
    for (const [index, [observation, delta]] of steps.entries()) {
      record = reduce(record, observation);
      expected = { ...expected, ...delta };
      expect(factsOf(topUp(record)), `step ${String(index + 1)}`).toEqual(expected);
    }
  }

  it("stamps each provider status at its first read; a later read never moves a stamp", () => {
    const statuses: Swap[] = ["receiving", "swapping", "swapping", "sending", "sent", "complete"];
    const core = statuses.map((status, i) => swapping(at(i + 1), status));
    const meldStatuses: Swap[] = ["waiting", "receiving", "sending", "receiving", "sending"];
    // The second `receiving` is Meld's ERROR after SETTLING.
    const meldReads = meldStatuses.map((status, i) => ({
      ...meld(at(i + 1), { status }),
      delayed: i === 3,
    }));
    const cases: [RequestRecord, Observation[], TopUpRecord["observedAt"]][] = [
      [
        awaiting(),
        core,
        { receiving: at(1), swapping: at(2), sending: at(4), sent: at(5), complete: at(6) },
      ],
      [
        card(),
        [...meldReads, meld(at(6), { status: "complete" })],
        { receiving: at(2), sending: at(3), complete: at(6) },
      ],
    ];
    for (const [start, observations, observedAt] of cases) {
      expect(topUp(observations.reduce(reduce, start)).observedAt).toEqual(observedAt);
    }
  });

  it("keeps the rail's code for a rejected deposit on the failure", () => {
    const failure = {
      kind: "deposit-rejected",
      step: "deposit",
      message: "declined",
      recoverable: false,
      code: "declined",
    } as const;
    const state: PaymentState = { phase: "failed", sourceId: "dot-assethub", failure };
    const record = reduce(awaiting(), { source: "core", at: at(1), state });
    expect(topUp(record).failure?.code).toBe("declined");
  });

  it.each([
    ["Meld", card, meld(at(1), { status: "receiving" }), "rail"],
    ["core", awaiting, swapping(at(1), "receiving"), "core"],
  ] satisfies [string, () => RequestRecord, Observation, DepositSeenVia][])(
    "stamps the app's burner reads after %s saw the deposit; only a final one reaches Received",
    (_, start, providerSaw, via) => {
      const facts = (record: TopUpRecord) => ({
        via: record.status.kind === "deposit-seen" ? record.status.via : undefined,
        observedAt: record.observedAt,
        received: polkadotMilestones(record).received,
      });
      replay(start(), facts, [
        [providerSaw, { via, observedAt: { receiving: at(1) } }],
        [chain(at(2), FUNDS, "best"), { observedAt: { receiving: at(1), "on-burner": at(2) } }],
        [chain(at(3), FUNDS, "best"), {}],
        [
          chain(at(4), FUNDS, "finalized"),
          {
            observedAt: { receiving: at(1), "on-burner": at(2), "final-on-burner": at(4) },
            received: { at: at(4) },
          },
        ],
      ]);
    },
  );

  it("keeps the worker's facts past the deposit, and no later read moves one back", () => {
    const converted = { txHash: "0xaa", block: 12, at: at(3), workedMs: 20_000 };
    const blocks = (block: number, finalizedAtSeen: number, finalized: number, best: number) => ({
      block,
      finalizedAtSeen,
      finalized,
      best,
    });
    const read = (time: number, overrides: Partial<WorkerJobView>): Observation =>
      worker(time, job({ phase: "swap", fundsSeenAt: at(1), lastTickAt: time, ...overrides }));
    const claim = (time: number, status: string): Partial<WorkerJobView> => ({
      phase: "done",
      done: true,
      claim: { phase: "claiming", status, registeredAt: time, at: time },
    });
    const facts = (record: TopUpRecord) => ({
      depositInBlock: record.depositInBlock,
      conversionPreparedAt: record.conversionPreparedAt,
      converted: record.converted,
      claimRegisteredAt: record.claimRegisteredAt,
      observedAt: record.observedAt,
    });
    replay(awaiting(), facts, [
      [
        read(at(2), { depositSeen: blocks(10, 8, 9, 11), conversion: { preparedAt: at(2) } }),
        {
          depositInBlock: blocks(10, 8, 9, 11),
          conversionPreparedAt: at(2),
          observedAt: { "on-burner": at(1) },
        },
      ],
      [
        read(at(3), {
          depositSeen: blocks(11, 9, 10, 13),
          conversion: { preparedAt: at(3), converted },
        }),
        { depositInBlock: blocks(10, 8, 10, 13), converted },
      ],
      // Lower finalized and best blocks move nothing back. A conversion sent again after a fork
      // replaces the first.
      [
        read(at(4), {
          ...claim(at(4), "detecting"),
          depositSeen: blocks(10, 8, 9, 12),
          conversion: { preparedAt: at(2), converted: { ...converted, txHash: "0xbb" } },
        }),
        {
          converted: { ...converted, txHash: "0xbb" },
          claimRegisteredAt: at(4),
          observedAt: { "on-burner": at(1), "cash-on-people": at(4) },
        },
      ],
      [
        read(at(5), claim(at(5), "claiming")),
        { observedAt: { "on-burner": at(1), "cash-on-people": at(4), "host-claiming": at(5) } },
      ],
      [worker(at(6), null), {}],
    ]);
  });
});

describe("request reducer: a deposit a fork took", () => {
  const SEEN_IN_BLOCK = { block: 105, finalizedAtSeen: 100, finalized: 100, best: 105 };
  /** The worker took the deposit at +1, followed it into block 105 and converts it. */
  const taken = () =>
    reduce(
      awaiting(),
      worker(
        at(2),
        job({ phase: "swap", fundsSeenAt: at(1), lastTickAt: at(2), depositSeen: SEEN_IN_BLOCK }),
      ),
    );
  /** The worker's word at `time` that the deposit it took left the best chain at `leftAt`. */
  const left = (time: number, leftAt: number, overrides: Partial<WorkerJobView> = {}) =>
    worker(time, job({ depositLeftAt: leftAt, lastTickAt: time, ...overrides }));

  it("goes back to awaiting the deposit, its sightings dropped, when the worker says it left the best chain", () => {
    const sighted = reduce(taken(), chain(at(2), FUNDS, "best", 105));
    expect(sighted.status.kind).toBe("converting");
    expect(sighted.observedAt?.["on-burner"]).toBeDefined();
    expect(sighted.depositInBlock).toBeDefined();

    const record = reduce(sighted, left(at(3), at(3)));
    expect(record.status).toEqual({ kind: "awaiting-deposit" });
    expect(record.observedAt?.["on-burner"]).toBeUndefined();
    expect(record.depositInBlock).toBeUndefined();
    expect(polkadotMilestones(record as TopUpRecord).received).toBeUndefined();
    expect(record.witnesses.worker).toMatchObject({ fundsSeenAt: null, depositLeftAt: at(3) });

    // Back in a best block: the worker takes it again.
    const back = reduce(record, workerSwap(at(4)));
    expect(back.status).toMatchObject({ kind: "converting", step: "swap" });
    expect(back.witnesses.worker).not.toHaveProperty("depositLeftAt");
  });

  it("keeps a deposit the app read final on the account: no fork takes it", () => {
    const final = reduce(taken(), chain(at(2), FUNDS, "finalized", 105));
    const record = reduce(final, left(at(3), at(3)));
    expect(record.status.kind).toBe("converting");
    expect(record.observedAt?.["final-on-burner"]).toBe(at(2));
  });

  it("ends a lost deposit even when the provider counts it paid, and opens it again when the deposit lands", () => {
    const paid = card();
    expect(paid.status.kind).toBe("awaiting-deposit");
    const lost = reduce(
      reduce(paid, left(at(3), at(3))),
      left(at(4), at(3), { phase: "failed", failure: "deposit-lost" }),
    );
    expect(lost.status).toEqual({ kind: "failed", at: at(4), recoverable: false });
    expect(lost.failure).toMatchObject({ kind: "deposit-lost", step: "deposit" });

    // It lands late: seen on the account, and a worker still reporting the loss does not end it
    // again before the re-sent hand-off re-arms it.
    const landed = reduce(lost, chain(at(5), FUNDS, "best"));
    expect(landed.status.kind).toBe("deposit-seen");
    expect(landed.failure).toBeUndefined();
    const stale = reduce(landed, left(at(6), at(3), { phase: "failed", failure: "deposit-lost" }));
    expect(stale.status.kind).toBe("deposit-seen");
  });

  it("lets no provider word bring back a deposit that left or was lost: only the account shows it back", () => {
    const paid = reduce(card(), meld(at(1), { status: "receiving" }));
    const gone = reduce(reduce(paid, workerSwap(at(1))), left(at(3), at(3)));
    expect(gone.status).toEqual({ kind: "awaiting-deposit" });
    expect(reduce(gone, meld(at(4), { status: "receiving" })).status.kind).toBe("awaiting-deposit");

    const lost = reduce(gone, left(at(5), at(3), { phase: "failed", failure: "deposit-lost" }));
    expect(reduce(lost, meld(at(6), { status: "receiving" })).status.kind).toBe("failed");
    // Nor once the worker's job is gone from its storage.
    const unknown = reduce(lost, worker(at(6), null));
    expect(reduce(unknown, meld(at(7), { status: "receiving" })).status.kind).toBe("failed");
  });

  describe("a sighting of the deposit back on the account", () => {
    /** The deposit left at +3; the app then saw it on the account at +4. */
    const sightedAfterLeaving = () =>
      reduce(reduce(taken(), left(at(3), at(3))), chain(at(4), FUNDS, "best"));

    it("stands until the worker reads the account again", () => {
      const sighted = sightedAfterLeaving();
      expect(sighted.status.kind).toBe("deposit-seen");
      // The worker's last read was before the sighting: nothing new.
      expect(reduce(sighted, left(at(4), at(3), { emptyReadAt: at(3) })).status.kind).toBe(
        "deposit-seen",
      );
    });

    it("goes when the worker read the account empty after it: a second fork took it too", () => {
      const back = reduce(sightedAfterLeaving(), left(at(5), at(3), { emptyReadAt: at(5) }));
      expect(back.status).toEqual({ kind: "awaiting-deposit" });
      expect(back.observedAt?.["on-burner"]).toBeUndefined();
    });

    it("stands when the app read the deposit again after the worker's empty read, though it first saw it before", () => {
      // Seen at +4, dropped again at +4.5, back in a later block at +6; the worker read the
      // account empty at +5.
      const dropped = reduce(sightedAfterLeaving(), chain(at(4.5), "0", "best"));
      const again = reduce(dropped, chain(at(6), FUNDS, "best"));
      expect(again.observedAt?.["on-burner"]).toBe(at(4));
      const kept = reduce(again, left(at(6.5), at(3), { emptyReadAt: at(5) }));
      expect(kept.status.kind).toBe("deposit-seen");
    });

    it("goes when the app's own latest read found the account empty too, however recent", () => {
      const dropped = reduce(sightedAfterLeaving(), chain(at(5.5), "0", "best"));
      const gone = reduce(dropped, left(at(6), at(3), { emptyReadAt: at(5) }));
      expect(gone.status).toEqual({ kind: "awaiting-deposit" });
    });

    it("goes when the worker gave the deposit up as lost after it, and the request ends", () => {
      const lost = left(at(5) + DAY, at(3), {
        phase: "failed",
        failure: "deposit-lost",
        emptyReadAt: at(5) + DAY,
        lastError: "the deposit left the best chain and did not come back",
      });
      expect(reduce(sightedAfterLeaving(), lost).status.kind).toBe("expired");
    });
  });

  describe("a sighting the worker never counted", () => {
    /** A direct deposit of FUNDS the app saw on the account at +1, before the worker read it. */
    const spotted = () => {
      const deposit = { address: "5Burner", amount: FUNDS, formatted: "25", assetSymbol: "DOT" };
      const direct = { ...awaiting(), deposit: { ...deposit, expiresAt: 0 } } as TopUpRecord;
      return reduce(direct, chain(at(1), FUNDS, "best"));
    };
    /** The worker's job read at `time`, its latest tick having read the account empty at `readAt`. */
    const readEmpty = (time: number, readAt: number, overrides: Partial<WorkerJobView> = {}) =>
      worker(time, job({ emptyReadAt: readAt, lastTickAt: readAt, ...overrides }));
    const dropped = () => reduce(spotted(), readEmpty(at(2.5), at(2.2))) as TopUpRecord;

    it("goes back to waiting, as a deposit that left, when the worker read the account empty a minute after it", () => {
      expect(spotted().status).toMatchObject({ kind: "deposit-seen", via: "chain" });
      const record = dropped();
      expect(record.status).toEqual({ kind: "awaiting-deposit" });
      expect(record.observedAt?.["on-burner"]).toBeUndefined();
      expect(record.depositDroppedAt).toBe(at(1));
      expect(depositGone(record)).toBe(true);
    });

    it("stands while the worker's empty read is within a minute of it: the worker's view may lag the app's", () => {
      expect(reduce(spotted(), readEmpty(at(2), at(1.5))).status.kind).toBe("deposit-seen");
    });

    it("stands when the worker's latest read found money there again, short of what it converts at", () => {
      const short = readEmpty(at(2.5), at(2.2), { heldReadAt: at(2.4), lastTickAt: at(2.4) });
      expect(reduce(spotted(), short).status.kind).toBe("deposit-seen");
    });

    it("keeps the block the worker first read money in away while taken back", () => {
      const first = reduce(spotted(), readEmpty(at(2.5), at(2.2), { depositSeen: SEEN_IN_BLOCK }));
      expect(first.status).toEqual({ kind: "awaiting-deposit" });
      const again = readEmpty(at(3), at(3), { depositSeen: { ...SEEN_IN_BLOCK, best: 107 } });
      const second = reduce(first, again) as TopUpRecord;
      expect(second.depositInBlock).toBeUndefined();
      // Read on the account again, the record follows the worker's block once more.
      const back = reduce(second, chain(at(4), FUNDS, "best"));
      const followed = readEmpty(at(4.5), at(3), {
        heldReadAt: at(4.5),
        lastTickAt: at(4.5),
        depositSeen: SEEN_IN_BLOCK,
      });
      expect(reduce(back, followed).depositInBlock).toBeDefined();
    });

    it("stands on an empty read from before it, though the app's own read found the account empty since", () => {
      const vanished = reduce(spotted(), chain(at(1.2), "0", "best"));
      const before = readEmpty(at(1.5), at(0.5), { lastTickAt: at(0.5) });
      expect(reduce(vanished, before).status.kind).toBe("deposit-seen");
      expect(reduce(vanished, readEmpty(at(2.5), at(2.2))).status.kind).toBe("awaiting-deposit");
    });

    it("leaves a provider's word alone: the money may still be on its way to the account", () => {
      const paid = reduce(card(), meld(at(1), { status: "receiving" }));
      expect(paid.status).toMatchObject({ kind: "deposit-seen", via: "rail" });
      expect(reduce(paid, readEmpty(at(5), at(4.5))).status.kind).toBe("deposit-seen");
    });

    it("leaves alone a deposit the worker counted, which its conversion emptied", () => {
      const swapped = reduce(spotted(), chain(at(1.5), "0", "best"));
      const record = reduce(
        swapped,
        readEmpty(at(3), at(2.5), { phase: "swap", fundsSeenAt: at(1.1) }),
      );
      expect(record.status).toMatchObject({ kind: "converting", step: "swap" });
      expect(record.observedAt?.["on-burner"]).toBe(at(1));
      expect(record).not.toHaveProperty("depositDroppedAt");
    });

    it("is back once money is read on the account again, a short amount as a mismatch", () => {
      const back = reduce(dropped(), chain(at(3), FUNDS, "best"));
      expect(back.status.kind).toBe("deposit-seen");
      expect(back).not.toHaveProperty("depositDroppedAt");
      const short = reduce(dropped(), chain(at(3), "1", "best")) as TopUpRecord;
      expect(short.status.kind).toBe("awaiting-deposit");
      expect(short.depositMismatch).toMatchObject({ kind: "short", amount: "1" });
      expect(short).not.toHaveProperty("depositDroppedAt");
    });

    it("is back once the worker's latest read found money there, of any amount, with the app not reading", () => {
      const held = readEmpty(at(5), at(2.2), { heldReadAt: at(4.8), lastTickAt: at(4.8) });
      const record = reduce(dropped(), held) as TopUpRecord;
      expect(record.status).toEqual({ kind: "awaiting-deposit" });
      expect(record).not.toHaveProperty("depositDroppedAt");
      expect(depositGone(record)).toBe(false);
      expect(directDepositDropped(record, at(1) + DIRECT_RESEND_AFTER_MS)).toBe(false);
    });

    it("is back once the worker counts the deposit", () => {
      expect(dropped().depositDroppedAt).toBe(at(1));
      const counted = reduce(dropped(), workerSwap(at(3)));
      expect(counted.status).toMatchObject({ kind: "converting", step: "swap" });
      expect(counted).not.toHaveProperty("depositDroppedAt");
    });

    it("asks for a direct transfer again ten minutes after the sighting", () => {
      expect(directDepositDropped(dropped(), at(1) + DIRECT_RESEND_AFTER_MS - 1)).toBe(false);
      expect(directDepositDropped(dropped(), at(1) + DIRECT_RESEND_AFTER_MS)).toBe(true);
    });

    it("ends a paid request as lost when the worker's window closes on a deposit it took back", () => {
      expect(buyerPaid(card() as TopUpRecord)).toBe(true);
      const sighted = reduce(card(), chain(at(1), FUNDS, "best"));
      expect(sighted.status).toMatchObject({ kind: "deposit-seen", via: "chain" });
      const gone = reduce(sighted, readEmpty(at(2.5), at(2.2)));
      expect(gone.status).toEqual({ kind: "awaiting-deposit" });
      const window = readEmpty(at(2) + DAY, at(2) + DAY, {
        phase: "failed",
        failure: "expired",
        lastError: "no deposit arrived within the deposit window",
      });
      const ended = reduce(gone, window);
      expect(ended.status).toEqual({ kind: "failed", at: at(2) + DAY, recoverable: false });
      expect(ended.failure).toMatchObject({
        kind: "deposit-lost",
        step: "deposit",
        message: "the deposit did not come back",
      });
      // A paid request whose deposit never showed still waits on the provider, as before.
      const unread = worker(at(2) + DAY, job({ phase: "failed", failure: "expired" }));
      expect(reduce(card(), unread).status.kind).toBe("awaiting-deposit");
    });

    it("is not expired by the clock but by the worker's deposit window, or by the clock once the worker's job is gone", () => {
      const deadline = awaitingDepositCryptoRecord.depositExpiresAt!;
      expect(reduce(dropped(), clock(deadline + 1)).status.kind).toBe("awaiting-deposit");
      const window = readEmpty(deadline + 2, deadline + 1, { phase: "failed", failure: "expired" });
      expect(reduce(dropped(), window).status).toEqual({ kind: "expired", at: deadline + 2 });
      // With the worker's job gone, the clock is all that ends it.
      const unknown = reduce(dropped(), worker(at(3), null));
      expect(reduce(unknown, clock(deadline + 1)).status.kind).toBe("expired");
    });
  });

  it("goes back from the claim when the deposit left before the worker held a claim, and expires a direct one that never comes back", () => {
    const arrived = reduce(
      taken(),
      worker(at(4), job({ phase: "done", done: true, fundsSeenAt: at(1), lastTickAt: at(4) })),
    );
    expect(arrived.status.kind).toBe("claiming");

    const gone = reduce(arrived, left(at(5), at(5)));
    expect(gone.status).toEqual({ kind: "awaiting-deposit" });
    // Nothing sends the buyer's own transfer again: the request that asked for a new one expires.
    const lost = reduce(gone, left(at(6), at(5), { phase: "failed", failure: "deposit-lost" }));
    expect(lost.status).toEqual({ kind: "expired", at: at(6) });
  });

  it("does not expire a request whose deposit left while the worker waits for it to come back", () => {
    const deadline = awaitingDepositCryptoRecord.depositExpiresAt!;
    const gone = reduce(reduce(taken(), left(at(3), at(3))), clock(deadline + 1));
    expect(gone.status).toEqual({ kind: "awaiting-deposit" });
    // Nor does core's own window on a reopen, which knows nothing of the fork.
    const stale: Observation = {
      source: "core",
      at: deadline + 2,
      state: {
        phase: "failed",
        sourceId: "dot-assethub",
        failure: { kind: "stale", message: "stale", recoverable: false },
      } as PaymentState,
    };
    const reopened = reduce(gone, stale);
    expect(reopened.status).toEqual({ kind: "awaiting-deposit" });
    expect(reopened.failure).toBeUndefined();
  });

  it("takes Converted and the arrival back when the worker sends the conversion again in one tick", () => {
    const first = { txHash: "0xabc", block: 106, at: at(3), workedMs: 60_000 };
    const done = reduce(
      taken(),
      worker(
        at(4),
        job({
          phase: "done",
          done: true,
          fundsSeenAt: at(1),
          lastTickAt: at(4),
          conversion: { preparedAt: at(2), converted: first },
        }),
      ),
    );
    expect(done.observedAt?.["cash-on-people"]).toBe(at(4));

    const again = { txHash: "0xdef", block: 108, at: at(5), workedMs: 120_000 };
    const resent = reduce(
      done,
      worker(
        at(5),
        job({
          phase: "await-arrival",
          fundsSeenAt: at(1),
          lastTickAt: at(5),
          conversion: { preparedAt: at(2), converted: again },
        }),
      ),
    );
    expect(resent.converted).toEqual(again);
    expect(resent.observedAt?.["cash-on-people"]).toBeUndefined();
    expect(resent.status.kind).toBe("claiming");
  });

  it("takes Converted and the arrival back when the worker takes the conversion back, and keeps the claim's status", () => {
    const converted = { txHash: "0xabc", block: 106, at: at(3), workedMs: 60_000 };
    const done = reduce(
      taken(),
      worker(
        at(4),
        job({
          phase: "done",
          done: true,
          fundsSeenAt: at(1),
          lastTickAt: at(4),
          conversion: { preparedAt: at(2), converted },
        }),
      ),
    );
    expect(done.status.kind).toBe("claiming");
    expect(done.converted).toEqual(converted);
    expect(done.observedAt?.["cash-on-people"]).toBe(at(4));

    // A fork discarded the conversion's block: the worker sends it again.
    const replaced = reduce(
      done,
      worker(
        at(5),
        job({
          phase: "swap",
          fundsSeenAt: at(1),
          lastTickAt: at(5),
          conversion: { preparedAt: at(2) },
        }),
      ),
    );
    expect(replaced.converted).toBeUndefined();
    expect(replaced.observedAt?.["cash-on-people"]).toBeUndefined();
    expect(replaced.status.kind).toBe("claiming");
  });
});
