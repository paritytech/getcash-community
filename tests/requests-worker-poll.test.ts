// One worker poll: the store reads the worker's job blob in one place, every open request follows
// its job within a tick, and a job the surface never recorded becomes a record.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { projectCryptoTopUps } from "../app/funding/crypto-top-ups";
import { migrateRecord } from "../app/funding/requests/migrate";
import {
  JOB_POLL_CLAIMING_MS,
  JOB_POLL_MS,
  setRequestsClock,
  type RequestRecord,
} from "../app/funding/requests/model";
import {
  createMemoryKeyedStorage,
  REQUEST_INDEX_KEY,
  requestKey,
  setMirrorStorage,
  setRecordStorage,
  WORKER_JOBS_KEY,
  type KeyedStorage,
  type WebStorageLike,
} from "../app/funding/requests/storage";
import { useRequestsStore } from "../app/stores/requests";
import type { ActiveFlowRecord } from "../app/stores/session";
import {
  parseRequestIndex,
  requestRefKey,
  requestRefOf,
  sameRequestRef,
  serializeRequestIndex,
  type RequestRef,
} from "../app/utils/request-index";
import { workerSessionId } from "../lib/coinage";
import {
  awaitingDepositCryptoRecord,
  FIXTURE_NOW,
  fixtureRecords,
  fixtureWorkerJobs,
  fixtureWorkerJobsBlob,
  fundedCryptoRecord,
  settledCardRecord,
  submittedCardRecord,
  type WorkerJobRecord,
} from "./fixtures/requests";

// Request telemetry as it is, its journey start watched: only the places that start a request on
// this page open a journey, never the store.
const { requestCreated } = vi.hoisted(() => ({ requestCreated: vi.fn() }));
vi.mock("../app/funding/requests/telemetry", async (importOriginal) => {
  const real = await importOriginal<typeof import("../app/funding/requests/telemetry")>();
  requestCreated.mockImplementation(real.requestCreated);
  return { ...real, requestCreated };
});

/** The ref a fixture is stored under: its own source id and trade number. */
const refOf = (record: ActiveFlowRecord): RequestRef =>
  requestRefOf(record.sourceId, record.tradeN!);

const migrated = (record: ActiveFlowRecord, ref: RequestRef): RequestRecord => {
  const result = migrateRecord(record, ref, FIXTURE_NOW);
  if (result === null) throw new Error("fixture did not migrate");
  return result;
};

function fakeWebStorage(): WebStorageLike {
  const entries = new Map<string, string>();
  return {
    getItem: (key) => entries.get(key) ?? null,
    setItem: (key, value) => {
      entries.set(key, value);
    },
    removeItem: (key) => {
      entries.delete(key);
    },
  };
}

/** A memory record storage that counts the reads of the worker's blob. */
function countingStorage() {
  const inner = createMemoryKeyedStorage();
  let blobReads = 0;
  const storage: KeyedStorage = {
    read: (key) => {
      if (key === WORKER_JOBS_KEY) blobReads += 1;
      return inner.read(key);
    },
    write: (key, value) => inner.write(key, value),
    clear: (key) => inner.clear(key),
  };
  return { storage, blobReads: () => blobReads };
}

let host: ReturnType<typeof countingStorage>;
/** The store's clock; the poll tests move it along with the timers. */
let now: number;

/** Stores the records under their keys, lists them in the index, and stores the worker's blob:
 *  the fixture jobs unless a test narrows them. */
async function seed(
  records: readonly ActiveFlowRecord[],
  jobsBlob = fixtureWorkerJobsBlob,
): Promise<void> {
  for (const record of records) {
    await host.storage.write(requestKey(refOf(record)), JSON.stringify(record));
  }
  await host.storage.write(REQUEST_INDEX_KEY, serializeRequestIndex(records.map(refOf)));
  await host.storage.write(WORKER_JOBS_KEY, jobsBlob);
}

/** Replaces the worker's blob, as the worker does on its own tick. */
function writeJobs(jobs: Record<string, WorkerJobRecord>): Promise<void> {
  return host.storage.write(WORKER_JOBS_KEY, JSON.stringify(jobs));
}

async function stored(ref: RequestRef): Promise<Record<string, unknown> | null> {
  const raw = await host.storage.read(requestKey(ref));
  return raw === null ? null : (JSON.parse(raw) as Record<string, unknown>);
}

/** Moves the store's clock and the fake timers on by `ms` together. */
async function elapse(ms: number): Promise<void> {
  now += ms;
  await vi.advanceTimersByTimeAsync(ms);
}

const AWAITING_REF = refOf(awaitingDepositCryptoRecord);
/** The worker's job for the awaiting crypto request: armed, no deposit yet. */
const AWAITING_JOB = fixtureWorkerJobs["dot-assethub:3"]!;
/** A blob with that one job, so nothing else gets a record. */
const AWAITING_JOB_BLOB = JSON.stringify({ "dot-assethub:3": AWAITING_JOB });
const FUNDED_REF = refOf(fundedCryptoRecord);
/** The worker's job for the funded crypto request: converting. */
const FUNDED_JOB = fixtureWorkerJobs["dot-assethub:4"]!;

/** `job` once the worker converted the deposit, with `claim` as the worker records it. */
function doneJob(
  job: WorkerJobRecord,
  at: number,
  claim: NonNullable<WorkerJobRecord["claim"]>,
): WorkerJobRecord {
  return {
    ...job,
    phase: "done",
    done: true,
    lastTickAt: at,
    state: {
      ...job.state,
      swapSubmitted: true,
      xcmSubmitted: true,
      fundsSeenAt: job.state.fundsSeenAt ?? at - 60_000,
    },
    claim,
  };
}

/** Boots the store over the awaiting request and has the worker convert it and register its
 *  claim, read on the poll's next regular tick: from here the claim is in flight. Returns the store
 *  and the blob reads so far. */
async function bootIntoClaim(): Promise<{
  requests: ReturnType<typeof useRequestsStore>;
  reads: number;
}> {
  vi.useFakeTimers();
  await seed([awaitingDepositCryptoRecord], AWAITING_JOB_BLOB);
  const requests = useRequestsStore();
  await requests.reconcile("boot");
  await requests.flush();
  const readsAtBoot = host.blobReads();

  const registeredAt = FIXTURE_NOW + JOB_POLL_MS / 2;
  await writeJobs({
    "dot-assethub:3": doneJob(AWAITING_JOB, registeredAt, {
      phase: "claiming",
      amount: "25250000",
      at: registeredAt,
      attempts: 1,
    }),
  });
  await elapse(JOB_POLL_MS);
  expect(host.blobReads()).toBe(readsAtBoot + 1);
  expect(requests.get(AWAITING_REF)).toMatchObject({ status: { kind: "claiming" } });
  expect(requests.get(AWAITING_REF)).not.toHaveProperty("creditedAt");
  return { requests, reads: readsAtBoot + 1 };
}

describe("requests store: the worker poll", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    host = countingStorage();
    setRecordStorage(host.storage);
    setMirrorStorage(fakeWebStorage());
    now = FIXTURE_NOW;
    setRequestsClock(() => now);
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(async () => {
    // Neither a poll nor a coalesced write may outlive its test.
    const requests = useRequestsStore();
    requests.stopJobPoll();
    await requests.flush();
    vi.useRealTimers();
    vi.restoreAllMocks();
    setRequestsClock(Date.now);
    setMirrorStorage(null);
  });

  it("reconcile settles a record whose job is claimed", async () => {
    // The surface last wrote the card request before the worker claimed it.
    const { settledAt: _settledAt, claimed: _claimed, ...claimedWhileClosed } = settledCardRecord;
    await seed(
      fixtureRecords.map((record) => (record === settledCardRecord ? claimedWhileClosed : record)),
    );
    const requests = useRequestsStore();
    await requests.reconcile("boot");

    const ref = refOf(settledCardRecord);
    const claim = fixtureWorkerJobs["meld-card:1"]!.claim!;
    expect(requests.get(ref)).toMatchObject({
      rev: 1,
      status: { kind: "settled", at: claim.at },
      settledAt: claim.at,
      claimed: claim.amount,
      confirmedAt: FIXTURE_NOW,
      witnesses: {
        worker: { known: true, phase: "done", done: true, claimPhase: "claimed", at: FIXTURE_NOW },
      },
    });
    // Settled is critical: on the host before the reconcile resolves.
    expect(await stored(ref)).toMatchObject({
      rev: 1,
      status: { kind: "settled", at: claim.at },
      settledAt: claim.at,
      claimed: claim.amount,
    });
    expect(requests.openRecords.find((record) => sameRequestRef(record.ref, ref))?.settledAt).toBe(
      claim.at,
    );
  });

  it("poll moves a record to converting when the job reports swap", async () => {
    vi.useFakeTimers();
    await seed([awaitingDepositCryptoRecord], AWAITING_JOB_BLOB);
    const requests = useRequestsStore();
    await requests.reconcile("boot");
    expect(requests.get(AWAITING_REF)?.status).toEqual({ kind: "awaiting-deposit" });
    const readsAtBoot = host.blobReads();

    // The worker saw the deposit and started the swap between two ticks.
    const seenAt = FIXTURE_NOW + JOB_POLL_MS / 2;
    await writeJobs({
      "dot-assethub:3": {
        ...AWAITING_JOB,
        phase: "swap",
        lastTickAt: seenAt + JOB_POLL_MS / 4,
        state: { ...AWAITING_JOB.state, swapSubmitted: true, fundsSeenAt: seenAt },
      },
    });
    now = FIXTURE_NOW + JOB_POLL_MS;
    await vi.advanceTimersByTimeAsync(JOB_POLL_MS);

    expect(host.blobReads()).toBe(readsAtBoot + 1);
    expect(requests.get(AWAITING_REF)).toMatchObject({
      status: { kind: "converting", at: now, step: "swap" },
      funded: seenAt,
      confirmedAt: now,
      witnesses: { worker: { known: true, phase: "swap", fundsSeenAt: seenAt, at: now } },
    });
    // The deposit's first sighting is critical: on the host as soon as the tick lands it.
    expect(await stored(AWAITING_REF)).toMatchObject({
      status: { kind: "converting", at: now, step: "swap" },
      funded: seenAt,
    });
  });

  it("poll carries the worker's facts past the deposit and drops a malformed one", async () => {
    vi.useFakeTimers();
    await seed([awaitingDepositCryptoRecord], AWAITING_JOB_BLOB);
    const requests = useRequestsStore();
    await requests.reconcile("boot");

    const tickAt = FIXTURE_NOW + 3_000;
    const job = doneJob(AWAITING_JOB, tickAt, {
      phase: "claiming",
      amount: "25250000",
      at: tickAt,
      attempts: 1,
    });
    // The worker's blob as it stores it, with a conversion block that is not a number.
    await host.storage.write(
      WORKER_JOBS_KEY,
      JSON.stringify({
        "dot-assethub:3": {
          ...job,
          state: { ...job.state, psmRefusals: 2, workedMs: 45_000 },
          claim: { ...job.claim, registeredAt: tickAt, workedMs: 6_000, credited: "10000000" },
          depositSeen: { block: 10, finalizedAtSeen: 8, finalized: 10, best: 12 },
          priceWaitSince: tickAt - 1_000,
          conversion: {
            preparedAt: tickAt,
            converted: { txHash: "0xaa", block: "12", at: tickAt, workedMs: 30_000 },
          },
        },
      }),
    );
    await elapse(JOB_POLL_MS);

    const record = requests.get(AWAITING_REF);
    expect(record).toMatchObject({
      depositInBlock: { block: 10, finalizedAtSeen: 8, finalized: 10, best: 12 },
      conversionPreparedAt: tickAt,
      claimRegisteredAt: tickAt,
      witnesses: {
        worker: {
          psmRefusals: 2,
          priceWaitSince: tickAt - 1_000,
          claimCredited: "10000000",
          workedMs: 45_000,
          claimWorkedMs: 6_000,
        },
      },
    });
    expect(record).not.toHaveProperty("converted");
  });

  it("a job without a record creates a record with the job's amount and deadline", async () => {
    await seed(fixtureRecords);
    const requests = useRequestsStore();
    requestCreated.mockClear();
    await requests.reconcile("boot");
    // started on an earlier open: no journey
    expect(requestCreated).not.toHaveBeenCalled();

    const job = fixtureWorkerJobs["dot-assethub:9"]!;
    const ref = requestRefOf("dot-assethub", 9);
    const record = requests.get(ref);
    expect(record).toMatchObject({
      schema: 2,
      kind: "top-up",
      ref,
      amountHuman: "12",
      chain: "Polkadot",
      asset: "DOT",
      startedAt: job.createdAt,
      depositAddress: job.burnerAddress,
      tradeN: 9,
      sourceId: "dot-assethub",
      route: "crypto",
      deadline: { depositExpiresAt: job.depositExpiresAt, source: "rail" },
      handoff: {
        label: "onramp:eph:dot-assethub:9",
        burnerAddress: job.burnerAddress,
        depositExpiresAt: job.depositExpiresAt,
        settleAmount: "12000000",
        underlyingAssetId: job.underlyingAssetId,
        peopleParaId: job.peopleParaId,
        assetHubGenesis: job.assetHubGenesis,
        peopleGenesis: job.peopleGenesis,
        remoteFeeBuffer: job.remoteFeeBuffer,
        keepNativeForFees: job.keepNativeForFees,
      },
      status: { kind: "awaiting-deposit" },
      rail: { provider: "manual", status: "waiting", stage: "waiting", updatedAt: job.createdAt },
      witnesses: {
        worker: { known: true, phase: "await-native", fundsSeenAt: null },
        clock: { at: FIXTURE_NOW },
      },
      confirmedAt: FIXTURE_NOW,
    });
    expect(record).not.toHaveProperty("deposit");
    expect(record).not.toHaveProperty("sourceAmount");

    // Written to the host and listed in the index, like a record the surface wrote itself.
    expect(await stored(ref)).toMatchObject({
      schema: 2,
      ref,
      amountHuman: "12",
      startedAt: job.createdAt,
    });
    const index = parseRequestIndex(await host.storage.read(REQUEST_INDEX_KEY));
    expect(index.some((listed) => sameRequestRef(listed, ref))).toBe(true);
    expect(requests.openRecords.map((record) => requestRefKey(record.ref))).toEqual([
      "dot-assethub#9",
      "dot-assethub#4",
      "dot-assethub#3",
      "meld-card#2",
      "dot-assethub#2",
      "meld-card#1",
      "#7",
    ]);

    // The list renders it with generic labels: the source id's own chain and coin, no quote.
    const row = projectCryptoTopUps(requests.openRecords, FIXTURE_NOW).find(
      (topUp) => topUp.id === "crypto:dot-assethub#9",
    );
    expect(row).toMatchObject({
      amount: "12",
      route: "crypto",
      startedAt: job.createdAt,
      details: {
        network: { label: "Polkadot" },
        token: { label: "DOT" },
        depositAddress: job.burnerAddress,
      },
    });
    expect(row).not.toHaveProperty("quote");
  });

  it("a top-up with a round follows the job under its own id, beside the first on its key", async () => {
    const round = { ...AWAITING_REF, round: 1 };
    expect(workerSessionId(AWAITING_REF)).toBe("dot-assethub:3");
    expect(workerSessionId({ tradeN: 3 })).toBe("dot-assethub:3");
    expect(workerSessionId(round)).toBe("dot-assethub:3/1");
    const claim = { phase: "claimed" as const, amount: "25250000", at: FIXTURE_NOW, attempts: 1 };
    await seed(
      [awaitingDepositCryptoRecord],
      JSON.stringify({
        "dot-assethub:3": AWAITING_JOB,
        "dot-assethub:3/1": doneJob(AWAITING_JOB, FIXTURE_NOW, claim),
        // A withdrawal's leftover job names no top-up.
        "wd:dot-assethub:3/residue": AWAITING_JOB,
      }),
    );
    const requests = useRequestsStore();
    await requests.reconcile("boot");

    expect(requests.get(round)).toMatchObject({ ref: round, status: { kind: "settled" } });
    expect(requests.get(AWAITING_REF)).toMatchObject({ status: { kind: "awaiting-deposit" } });
    expect(await stored(round)).toMatchObject({ ref: round, claimed: claim.amount });
    expect(await stored(AWAITING_REF)).not.toHaveProperty("claimed");
    expect(parseRequestIndex(await host.storage.read(REQUEST_INDEX_KEY))).toEqual([
      round,
      AWAITING_REF,
    ]);
  });

  it("a found deposit's job with no record comes back as one, on any account", async () => {
    const found = requestRefOf("meld-card", 3, 1);
    await seed(
      [],
      JSON.stringify({
        "meld-card:3/1": {
          ...AWAITING_JOB,
          sessionId: "meld-card:3/1",
          label: "onramp:eph:meld-card:3",
          tier: "psm",
          external: "USDT",
          feeRate: 0,
          claimIdOffset: 1_000_000,
        },
      }),
    );
    const requests = useRequestsStore();
    await requests.reconcile("boot");

    expect(requests.get(found)).toMatchObject({
      ref: found,
      chain: "Polkadot",
      asset: "USDT",
      route: "crypto",
      rail: { provider: "manual" },
      handoff: { label: "onramp:eph:meld-card:3", tier: "psm", claimIdOffset: 1_000_000 },
    });
  });

  it("poll stops when every entry is settled", async () => {
    vi.useFakeTimers();
    await seed([awaitingDepositCryptoRecord], AWAITING_JOB_BLOB);
    const requests = useRequestsStore();
    await requests.reconcile("boot");
    await requests.flush();
    // Once the coalesced writes have landed, the job poll and the second hand are the only timers.
    expect(vi.getTimerCount()).toBe(2);
    const readsAtBoot = host.blobReads();

    // The worker claims the request before the next tick.
    const claimedAt = FIXTURE_NOW + 4_000;
    await writeJobs({
      "dot-assethub:3": {
        ...AWAITING_JOB,
        phase: "done",
        done: true,
        lastTickAt: claimedAt,
        state: {
          ...AWAITING_JOB.state,
          swapSubmitted: true,
          xcmSubmitted: true,
          fundsSeenAt: FIXTURE_NOW + 2_000,
        },
        claim: { phase: "claimed", amount: "25250000", at: claimedAt, attempts: 1 },
      },
    });
    now = FIXTURE_NOW + JOB_POLL_MS;
    await vi.advanceTimersByTimeAsync(JOB_POLL_MS);
    expect(host.blobReads()).toBe(readsAtBoot + 1);
    expect(requests.get(AWAITING_REF)).toMatchObject({
      status: { kind: "settled", at: claimedAt },
      claimed: "25250000",
    });
    await requests.flush();
    expect(vi.getTimerCount()).toBe(0);

    // Nothing left at rank 0–3: no tick reads the blob again.
    now += 2 * JOB_POLL_MS;
    await vi.advanceTimersByTimeAsync(2 * JOB_POLL_MS);
    expect(host.blobReads()).toBe(readsAtBoot + 1);

    // A reconcile over settled entries reads the blob once and leaves the poll stopped.
    await requests.reconcile("refresh");
    await requests.flush();
    expect(host.blobReads()).toBe(readsAtBoot + 2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("poll reads the blob every second while a top-up's claim is in flight", async () => {
    const { requests, reads } = await bootIntoClaim();
    // The claim's own timer took the regular one's place: the poll and the second hand, no more.
    expect(vi.getTimerCount()).toBe(2);

    await elapse(JOB_POLL_CLAIMING_MS);
    expect(host.blobReads()).toBe(reads + 1);
    await elapse(JOB_POLL_CLAIMING_MS);
    expect(host.blobReads()).toBe(reads + 2);
    // Through the instant a stale regular timer would have fired: one read a second, no extra.
    await elapse(4 * JOB_POLL_CLAIMING_MS);
    expect(host.blobReads()).toBe(reads + 6);
    expect(vi.getTimerCount()).toBe(2);
    expect(requests.get(AWAITING_REF)).toMatchObject({ status: { kind: "claiming" } });
  });

  it("poll goes back to its regular pace once the host's early word is on the record", async () => {
    const { requests, reads } = await bootIntoClaim();

    // The host reports the claim in a block: credited, while the record stays `claiming`.
    const creditedAt = now + 500;
    await writeJobs({
      "dot-assethub:3": doneJob(AWAITING_JOB, creditedAt, {
        phase: "claiming",
        amount: "25250000",
        at: creditedAt,
        attempts: 1,
        status: "claimed",
      }),
    });
    await elapse(JOB_POLL_CLAIMING_MS);
    expect(host.blobReads()).toBe(reads + 1);
    expect(requests.get(AWAITING_REF)).toMatchObject({ status: { kind: "claiming" }, creditedAt });

    // One read per regular tick from here, on one timer.
    await elapse(JOB_POLL_MS - JOB_POLL_CLAIMING_MS);
    expect(host.blobReads()).toBe(reads + 1);
    await elapse(JOB_POLL_CLAIMING_MS);
    expect(host.blobReads()).toBe(reads + 2);
    await requests.flush();
    expect(vi.getTimerCount()).toBe(2);
  });

  it("poll goes back to its regular pace once the claiming request settles and another is still followed", async () => {
    vi.useFakeTimers();
    await seed(
      [awaitingDepositCryptoRecord, fundedCryptoRecord],
      JSON.stringify({ "dot-assethub:3": AWAITING_JOB, "dot-assethub:4": FUNDED_JOB }),
    );
    const requests = useRequestsStore();
    await requests.reconcile("boot");
    await requests.flush();
    const readsAtBoot = host.blobReads();

    // The funded request's claim is registered: the poll reads every second.
    const registeredAt = FIXTURE_NOW + JOB_POLL_MS / 2;
    const claim = { phase: "claiming" as const, amount: "40000000", at: registeredAt, attempts: 1 };
    await writeJobs({
      "dot-assethub:3": AWAITING_JOB,
      "dot-assethub:4": doneJob(FUNDED_JOB, registeredAt, claim),
    });
    await elapse(JOB_POLL_MS);
    expect(host.blobReads()).toBe(readsAtBoot + 1);
    expect(requests.get(FUNDED_REF)).toMatchObject({ status: { kind: "claiming" } });
    await elapse(JOB_POLL_CLAIMING_MS);
    expect(host.blobReads()).toBe(readsAtBoot + 2);

    // The worker's final word settles it; the awaiting request keeps the poll running, at the regular pace.
    const settledAt = now + 500;
    await writeJobs({
      "dot-assethub:3": AWAITING_JOB,
      "dot-assethub:4": doneJob(FUNDED_JOB, settledAt, {
        ...claim,
        phase: "claimed",
        at: settledAt,
        status: "claimed",
      }),
    });
    await elapse(JOB_POLL_CLAIMING_MS);
    expect(host.blobReads()).toBe(readsAtBoot + 3);
    expect(requests.get(FUNDED_REF)).toMatchObject({ status: { kind: "settled", at: settledAt } });
    await elapse(JOB_POLL_MS - JOB_POLL_CLAIMING_MS);
    expect(host.blobReads()).toBe(readsAtBoot + 3);
    await elapse(JOB_POLL_CLAIMING_MS);
    expect(host.blobReads()).toBe(readsAtBoot + 4);
    await requests.flush();
    expect(vi.getTimerCount()).toBe(2);
  });

  it("a hidden page pauses the claim's poll, and a return resumes it at the same pace", async () => {
    const { requests, reads } = await bootIntoClaim();

    requests.pausePolls();
    await requests.flush();
    expect(vi.getTimerCount()).toBe(0);
    await elapse(3 * JOB_POLL_CLAIMING_MS);
    expect(host.blobReads()).toBe(reads);

    requests.resumePolls();
    await elapse(JOB_POLL_CLAIMING_MS);
    expect(host.blobReads()).toBe(reads + 1);
    expect(vi.getTimerCount()).toBe(2);
  });

  it("known:false leaves the record unchanged and records the witness", async () => {
    // The blob holds no job for the submitted card request.
    await seed(fixtureRecords);
    const requests = useRequestsStore();
    await requests.reconcile("boot");

    const ref = refOf(submittedCardRecord);
    // The witness lives in memory only: no rev bump, nothing pending, nothing written.
    expect(requests.get(ref)).toEqual({
      ...migrated(submittedCardRecord, ref),
      witnesses: { worker: { known: false, at: FIXTURE_NOW }, clock: { at: FIXTURE_NOW } },
    });
    expect(requests.get(ref)?.rev).toBe(0);
    expect(requests.get(ref)).not.toHaveProperty("confirmedAt");
    expect(requests.entries[requestRefKey(ref)]?.pendingWrite).toBe(false);
    expect(await stored(ref)).toEqual(submittedCardRecord);
    await requests.flush();
    expect(await stored(ref)).toEqual(submittedCardRecord);
  });
});
