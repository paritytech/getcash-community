// The hand-off step: a reconcile hands the worker every open request it lost, from the record's
// stored payload, and builds a world only for a record that never stored one.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { migrateRecord } from "../app/funding/requests/migrate";
import {
  DEFAULT_DEPOSIT_WINDOW_MS,
  DEPOSIT_EXPIRED_REASON,
  JOB_POLL_MS,
  setRequestsClock,
  WORKER_READY_MS,
  type Observation,
  type RequestRecord,
  type WorkerHandoffPayload,
} from "../app/funding/requests/model";
import {
  createMemoryKeyedStorage,
  MIRROR_KEY,
  REQUEST_INDEX_KEY,
  requestKey,
  setMirrorStorage,
  setRecordStorage,
  WORKER_JOBS_KEY,
  type KeyedStorage,
  type WebStorageLike,
} from "../app/funding/requests/storage";
import { useFlowStore } from "../app/stores/flow";
import { useRequestsStore } from "../app/stores/requests";
import { useSessionStore, type ActiveFlowRecord } from "../app/stores/session";
import { directScene, SCENES } from "../app/utils/dev-preview";
import {
  requestRefKey,
  requestRefOf,
  serializeRequestIndex,
  type RequestRef,
} from "../app/utils/request-index";
import {
  awaitingDepositCryptoRecord,
  FIXTURE_NOW,
  fixtureWorkerJobs,
  fundedCryptoRecord,
  submittedCardRecord,
  type WorkerJobRecord,
} from "./fixtures/requests";

// The hand-off step runs hosted only. Outside the Polkadot App the worker manager and the hosted
// world are stand-ins: the manager records its calls, the world factory counts its builds.
const { worker, manager, worlds, createWorld, LEGACY_HANDOFF } = vi.hoisted(() => {
  const worker = {
    available: true,
    /** How many times the driver asked for the heartbeat. */
    checks: 0,
    calls: [] as { api: string; payload: unknown }[],
  };
  const manager = {
    isAvailable: () => {
      worker.checks += 1;
      return worker.available;
    },
    call: async (api: string, payload?: unknown) => {
      worker.calls.push({ api, payload });
    },
    dispose() {},
  };
  /** What the one world a legacy record builds hands over. */
  const LEGACY_HANDOFF = {
    label: "onramp:eph:dot-assethub:3",
    burnerAddress: "14uAyRtbeRsrgERPLETm72yFPKW3oi3m4RX93arNwGQhsduC",
    depositExpiresAt: 0,
    settleAmount: "25000000",
    underlyingAssetId: 1337,
    peopleParaId: 1004,
    assetHubGenesis: `0x${"aa".repeat(32)}`,
    peopleGenesis: `0x${"bb".repeat(32)}`,
    remoteFeeBuffer: "500000000",
    keepNativeForFees: "100000000",
  };
  const worlds = {
    builds: [] as { amount: bigint; tradeN?: number; sourceId?: string }[],
    disposed: 0,
    /** The session each built world carries; null builds one with no flow slot. */
    session: null as object | null,
    /** The burners the deposit watch subscribed to. */
    watched: [] as string[],
    /** What one read of a direct deposit's account finds, null when the read fails; the accounts
     *  read, and what happens while one is. */
    account: { held: 1n, stray: null } as {
      held: bigint;
      stray: { asset: string; amount: bigint } | null;
    } | null,
    read: [] as string[],
    duringRead: null as (() => Promise<void>) | null,
  };
  const createWorld = async (args: { amount: bigint; tradeN?: number; sourceId?: string }) => {
    worlds.builds.push(args);
    return {
      handoffPayload: async () => LEGACY_HANDOFF,
      dispose() {
        worlds.disposed += 1;
      },
      session: worlds.session ?? { peek: () => null },
    };
  };
  return { worker, manager, worlds, createWorld, LEGACY_HANDOFF };
});
vi.mock("../lib/host-account", () => ({ isHosted: () => true }));
vi.mock("../lib/worker-rpc", () => ({ getStorageWorkerManager: () => manager }));
vi.mock("../lib/coinage-live", () => {
  /** Records the burner the deposit watch subscribed to, by source and trade number. */
  const watchBurner = async (sourceId: string, tradeN: number) => {
    worlds.watched.push(`${sourceId}:${tradeN}`);
    return () => {};
  };
  return {
    chooseHostedRoute: async () => ({ tier: "pool" }),
    createHostedCoinageWorld: createWorld,
    ensureChainSubmitGrant: async () => {},
    readDirectTradeBurner: async (sourceId: string, tradeN: number) => {
      worlds.read.push(`${sourceId}:${tradeN}`);
      await worlds.duringRead?.();
      if (worlds.account === null) throw new Error("the chain did not answer");
      return worlds.account;
    },
    watchTradeBurner: watchBurner,
    watchDirectTradeBurner: watchBurner,
  };
});

const MINUTE = 60_000;
const NOT_RUNNING = "the funding worker is not running on this host; the purchase cannot start";

/** The ref a fixture is stored under: its own source id and trade number. */
const refOf = (record: ActiveFlowRecord): RequestRef =>
  requestRefOf(record.sourceId, record.tradeN!);

const migrated = (record: ActiveFlowRecord): RequestRecord => {
  const result = migrateRecord(record, refOf(record), FIXTURE_NOW);
  if (result === null) throw new Error("fixture did not migrate");
  return result;
};

/** The hand-off a request stored when it started: the fields the worker keeps on its job. */
function handoffOf(job: WorkerJobRecord): WorkerHandoffPayload {
  return {
    label: job.label,
    burnerAddress: job.burnerAddress,
    depositExpiresAt: job.depositExpiresAt ?? 0,
    settleAmount: job.settleAmount,
    underlyingAssetId: job.underlyingAssetId,
    peopleParaId: job.peopleParaId,
    assetHubGenesis: job.assetHubGenesis,
    peopleGenesis: job.peopleGenesis,
    remoteFeeBuffer: job.remoteFeeBuffer,
    keepNativeForFees: job.keepNativeForFees,
  };
}

/** A `startFunding` call as the manager records it. */
const startFunding = (sessionId: string, payload: WorkerHandoffPayload) => ({
  api: "startFunding",
  payload: { sessionId, ...payload },
});

/** A memory record storage that counts its writes. */
function countingStorage() {
  const inner = createMemoryKeyedStorage();
  let writes = 0;
  const storage: KeyedStorage = {
    read: (key) => inner.read(key),
    write: (key, value) => {
      writes += 1;
      return inner.write(key, value);
    },
    clear: (key) => inner.clear(key),
  };
  return { storage, totalWrites: () => writes };
}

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

const AWAITING_REF = refOf(awaitingDepositCryptoRecord);
const FUNDED_REF = refOf(fundedCryptoRecord);
const SUBMITTED_REF = refOf(submittedCardRecord);
const AWAITING_JOB = fixtureWorkerJobs["dot-assethub:3"]!;
const AWAITING_HANDOFF = handoffOf(AWAITING_JOB);
const FUNDED_HANDOFF = handoffOf(fixtureWorkerJobs["dot-assethub:4"]!);
/** The worker's job for the submitted card request, as armed at its start. */
const CARD_JOB: WorkerJobRecord = {
  ...AWAITING_JOB,
  sessionId: "meld-card:2",
  label: "onramp:eph:meld-card:2",
  settleAmount: "50000000",
  depositExpiresAt: submittedCardRecord.startedAt + 30 * MINUTE,
  createdAt: submittedCardRecord.startedAt,
  armedAt: submittedCardRecord.startedAt,
};
const CARD_HANDOFF = handoffOf(CARD_JOB);
/** The same job once its window closed before the funds landed. */
const EXPIRED_CARD_JOB: WorkerJobRecord = {
  ...CARD_JOB,
  phase: "failed",
  failure: "expired",
  lastTickAt: FIXTURE_NOW - MINUTE,
};

let host: KeyedStorage;

/** Stores the records as today's writers do and lists them in the index. */
async function seed(records: readonly ActiveFlowRecord[]): Promise<void> {
  for (const record of records) {
    await host.write(requestKey(refOf(record)), JSON.stringify(record));
  }
  await host.write(REQUEST_INDEX_KEY, serializeRequestIndex(records.map(refOf)));
}

/** Replaces the worker's blob, as the worker does on its own tick. */
function writeJobs(jobs: Record<string, WorkerJobRecord>): Promise<void> {
  return host.write(WORKER_JOBS_KEY, JSON.stringify(jobs));
}

async function stored(ref: RequestRef): Promise<Record<string, unknown> | null> {
  const raw = await host.read(requestKey(ref));
  return raw === null ? null : (JSON.parse(raw) as Record<string, unknown>);
}

const realSetTimeout = setTimeout;
/** Yields to the real event loop until the driver asks for the heartbeat: the store reaches its
 *  wait through dynamic imports, which the fake clock does not cover. */
async function untilHeartbeatWait(): Promise<void> {
  while (worker.checks === 0) await new Promise((resolve) => realSetTimeout(resolve, 0));
}
/** Yields to the real event loop until `predicate` holds, bounded; a poll tick's blob read and
 *  observation are promise chains the fake clock does not cover. */
async function until(predicate: () => boolean): Promise<void> {
  for (let turns = 0; turns < 200 && !predicate(); turns++) {
    await new Promise((resolve) => realSetTimeout(resolve, 0));
  }
}

/** The worker's job as the reducer reads it, mid-swap or failed on a shortfall. */
const workerSwap = (time: number, fundsSeenAt: number): Observation => ({
  source: "worker",
  at: time,
  job: { phase: "swap", done: false, fundsSeenAt, lastTickAt: time, claim: null },
});
const workerFailed = (time: number, fundsSeenAt: number): Observation => ({
  source: "worker",
  at: time,
  job: {
    phase: "failed",
    done: false,
    failure: "shortfall",
    lastError: "shortfall: the deposit is below the swap minimum",
    fundsSeenAt,
    lastTickAt: time,
    claim: null,
  },
});

describe("requests store: the hand-off step", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    host = createMemoryKeyedStorage();
    setRecordStorage(host);
    setMirrorStorage(fakeWebStorage());
    setRequestsClock(() => FIXTURE_NOW);
    worker.available = true;
    worker.checks = 0;
    worker.calls.length = 0;
    worlds.builds.length = 0;
    worlds.disposed = 0;
    worlds.session = null;
    worlds.account = { held: 1n, stray: null };
    worlds.read.length = 0;
    worlds.duringRead = null;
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

  /** The worker's word, kept on the record, that it gave the deposit up as lost. */
  const LOST_WORKER = {
    known: true,
    phase: "failed",
    done: false,
    fundsSeenAt: null,
    depositLeftAt: FIXTURE_NOW - 24 * 60 * MINUTE,
    lastTickAt: FIXTURE_NOW - MINUTE,
    at: FIXTURE_NOW - MINUTE,
    failure: "deposit-lost",
  } as const;
  /** A top-up that ended with its deposit gone: a direct one expires, a provider's fails as lost. */
  function endedLost(record: RequestRecord): RequestRecord {
    const at = FIXTURE_NOW - MINUTE;
    const witnesses = { ...record.witnesses, worker: LOST_WORKER };
    return record.ref.sourceId === "dot-assethub"
      ? {
          ...record,
          witnesses,
          status: { kind: "expired", at },
          failure: { kind: "expired", step: "deposit", message: "expired", recoverable: false },
        }
      : {
          ...record,
          witnesses,
          status: { kind: "failed", at, recoverable: false },
          failure: { kind: "deposit-lost", step: "deposit", message: "lost", recoverable: false },
        };
  }

  it.each([
    ["a direct deposit", AWAITING_REF, "dot-assethub:3", AWAITING_HANDOFF],
    ["a card payment", SUBMITTED_REF, "meld-card:2", CARD_HANDOFF],
  ] as const)(
    "re-sends the stored hand-off when %s that ended with its deposit gone lands late, and not before",
    async (_, ref, sessionId, handoff) => {
      const requests = useRequestsStore();
      const base = ref === AWAITING_REF ? awaitingDepositCryptoRecord : submittedCardRecord;
      await requests.create(ref, endedLost({ ...migrated(base), handoff }));
      // An empty read changes nothing and sends nothing.
      await requests.observe(ref, {
        source: "chain",
        at: FIXTURE_NOW,
        burnerNative: "0",
        finality: "best",
        via: "probe",
      });
      expect(worker.calls).toEqual([]);

      await requests.observe(ref, {
        source: "chain",
        at: FIXTURE_NOW + MINUTE,
        burnerNative: "250000000000",
        finality: "best",
        via: "probe",
      });
      await until(() => worker.calls.length > 0);
      expect(requests.get(ref)?.status.kind).toBe("deposit-seen");
      expect(worker.calls).toEqual([startFunding(sessionId, handoff)]);
    },
  );

  it("keeps watching the account of a top-up on screen that ended with its deposit gone, and not one that failed otherwise", async () => {
    const requests = useRequestsStore();
    worlds.watched.length = 0;
    await requests.create(AWAITING_REF, {
      ...migrated(awaitingDepositCryptoRecord),
      status: { kind: "failed", at: FIXTURE_NOW - MINUTE, recoverable: false },
      failure: { kind: "mint", step: "deposit", message: "failed", recoverable: false },
    });
    requests.setForeground(AWAITING_REF);
    await until(() => worlds.watched.length > 0);
    expect(worlds.watched).toEqual([]);

    requests.leave();
    await requests.create(FUNDED_REF, {
      ...endedLost(migrated(awaitingDepositCryptoRecord)),
      ref: FUNDED_REF,
    });
    requests.setForeground(FUNDED_REF);
    await until(() => worlds.watched.length > 0);
    expect(worlds.watched).toEqual(["dot-assethub:4"]);
  });

  it("re-sends the stored payload for a job the worker does not know", async () => {
    const requests = useRequestsStore();
    // Two open requests off screen, each with the hand-off it started with, and the one on
    // screen, whose own world hands it over. The worker's blob has none of them.
    await requests.create(AWAITING_REF, {
      ...migrated(awaitingDepositCryptoRecord),
      handoff: AWAITING_HANDOFF,
    });
    await requests.create(FUNDED_REF, { ...migrated(fundedCryptoRecord), handoff: FUNDED_HANDOFF });
    await requests.create(SUBMITTED_REF, {
      ...migrated(submittedCardRecord),
      handoff: CARD_HANDOFF,
    });
    requests.setForeground(SUBMITTED_REF);

    await requests.reconcile("boot");

    expect(worker.calls).toEqual([
      startFunding("dot-assethub:3", AWAITING_HANDOFF),
      startFunding("dot-assethub:4", FUNDED_HANDOFF),
    ]);
    expect(worlds.builds).toEqual([]);
    // A re-send is not an observation: the record waits for the next read of the worker's jobs.
    expect(requests.get(AWAITING_REF)).toMatchObject({
      rev: 0,
      status: { kind: "awaiting-deposit" },
      witnesses: { worker: { known: false, at: FIXTURE_NOW } },
    });
    expect(requests.entries[requestRefKey(AWAITING_REF)]).not.toHaveProperty("handoffError");
  });

  it("does not send for a known job", async () => {
    const requests = useRequestsStore();
    await requests.create(AWAITING_REF, {
      ...migrated(awaitingDepositCryptoRecord),
      handoff: AWAITING_HANDOFF,
    });
    await writeJobs({ "dot-assethub:3": AWAITING_JOB });

    await requests.reconcile("boot");

    expect(worker.calls).toEqual([]);
    expect(worlds.builds).toEqual([]);
    expect(requests.get(AWAITING_REF)?.witnesses.worker).toMatchObject({
      known: true,
      phase: "await-native",
    });
  });

  it("re-sends with a fresh deadline for an expired job whose rail says paid", async () => {
    const requests = useRequestsStore();
    const paidAt = submittedCardRecord.meldSubmittedAt!;
    // The provider reported the payment, so the request no longer expires; the worker's own
    // window closed before the funds landed.
    await requests.create(SUBMITTED_REF, {
      ...migrated(submittedCardRecord),
      handoff: CARD_HANDOFF,
      status: { kind: "deposit-seen", at: paidAt, assurance: "provisional", via: "rail" },
      rail: { provider: "meld", status: "receiving", stage: "received", updatedAt: paidAt },
    });
    await writeJobs({ "meld-card:2": EXPIRED_CARD_JOB });

    await requests.reconcile("boot");

    expect(worker.calls).toEqual([
      startFunding("meld-card:2", {
        ...CARD_HANDOFF,
        depositExpiresAt: FIXTURE_NOW + DEFAULT_DEPOSIT_WINDOW_MS,
      }),
    ]);
    // The stored hand-off keeps its own deadline; the record waits for the worker's next verdict.
    expect(requests.get(SUBMITTED_REF)).toMatchObject({
      rev: 0,
      status: { kind: "deposit-seen" },
      handoff: CARD_HANDOFF,
      witnesses: { worker: { known: true, phase: "failed", failure: "expired" } },
    });
  });

  it("re-sends the stored hand-off for a job that gave up a deposit as lost once it is back, and not before", async () => {
    const requests = useRequestsStore();
    const leftAt = FIXTURE_NOW - 2 * MINUTE;
    const lostJob: WorkerJobRecord = {
      ...AWAITING_JOB,
      phase: "failed",
      failure: "deposit-lost",
      lastTickAt: FIXTURE_NOW - MINUTE,
      state: { ...AWAITING_JOB.state, fundsSeenAt: null, depositLeftAt: leftAt },
    };
    // Still lost, a direct deposit that expired for it: nothing to hand over.
    await requests.create(AWAITING_REF, {
      ...migrated(awaitingDepositCryptoRecord),
      handoff: AWAITING_HANDOFF,
      status: { kind: "expired", at: leftAt },
      failure: { kind: "expired", step: "deposit", message: "expired", recoverable: false },
    });
    // Back on the account, and the send when it landed never reached the worker.
    await requests.create(FUNDED_REF, {
      ...migrated(awaitingDepositCryptoRecord),
      ref: FUNDED_REF,
      handoff: FUNDED_HANDOFF,
      status: { kind: "deposit-seen", at: FIXTURE_NOW, assurance: "provisional", via: "chain" },
      observedAt: { "on-burner": FIXTURE_NOW },
      witnesses: { chain: { best: { burnerNative: "250000000000", at: FIXTURE_NOW } } },
    });
    await writeJobs({ "dot-assethub:3": lostJob, "dot-assethub:4": lostJob });

    await requests.reconcile("boot");

    expect(worker.calls).toEqual([startFunding("dot-assethub:4", FUNDED_HANDOFF)]);
    expect(requests.get(FUNDED_REF)?.status.kind).toBe("deposit-seen");
  });

  it("takes back a sighting the worker's later read of the account did not find", async () => {
    const requests = useRequestsStore();
    const leftAt = FIXTURE_NOW - 3 * MINUTE;
    // The app saw the deposit back at -2; the worker read the account empty at -1.
    await requests.create(AWAITING_REF, {
      ...migrated(awaitingDepositCryptoRecord),
      handoff: AWAITING_HANDOFF,
      status: {
        kind: "deposit-seen",
        at: FIXTURE_NOW - 2 * MINUTE,
        assurance: "provisional",
        via: "chain",
      },
      observedAt: { "on-burner": FIXTURE_NOW - 2 * MINUTE },
      witnesses: {
        chain: { best: { burnerNative: "250000000000", at: FIXTURE_NOW - 2 * MINUTE } },
      },
    });
    await writeJobs({
      "dot-assethub:3": {
        ...AWAITING_JOB,
        lastTickAt: FIXTURE_NOW - MINUTE,
        state: {
          ...AWAITING_JOB.state,
          fundsSeenAt: null,
          depositLeftAt: leftAt,
          emptyReadAt: FIXTURE_NOW - MINUTE,
        },
      },
    });

    await requests.reconcile("boot");

    expect(requests.get(AWAITING_REF)?.status).toEqual({ kind: "awaiting-deposit" });
  });

  it("gives back a sighting it took when the worker's latest read found money on the account", async () => {
    const requests = useRequestsStore();
    await requests.create(AWAITING_REF, {
      ...migrated(awaitingDepositCryptoRecord),
      handoff: AWAITING_HANDOFF,
      depositDroppedAt: FIXTURE_NOW - 3 * MINUTE,
    });
    await writeJobs({
      "dot-assethub:3": {
        ...AWAITING_JOB,
        lastTickAt: FIXTURE_NOW - MINUTE,
        state: {
          ...AWAITING_JOB.state,
          fundsSeenAt: null,
          emptyReadAt: FIXTURE_NOW - 2 * MINUTE,
          heldReadAt: FIXTURE_NOW - MINUTE,
        },
      },
    });

    await requests.reconcile("boot");

    expect(requests.get(AWAITING_REF)).not.toHaveProperty("depositDroppedAt");
  });

  it("builds one world for a legacy record, persists the payload, disposes the world", async () => {
    // Stored as today's record: no hand-off on it, and no job in the worker's blob.
    await seed([awaitingDepositCryptoRecord]);
    const requests = useRequestsStore();

    await requests.reconcile("boot");

    expect(worlds.builds).toEqual([
      { amount: 25_000_000n, tradeN: 3, sourceId: "dot-assethub", route: { tier: "pool" } },
    ]);
    expect(worlds.disposed).toBe(1);
    expect(worker.calls).toEqual([startFunding("dot-assethub:3", LEGACY_HANDOFF)]);
    // The payload is on the record with a rev bump, and reaches the host with the coalesced write.
    expect(requests.get(AWAITING_REF)).toMatchObject({ rev: 1, handoff: LEGACY_HANDOFF });
    await requests.flush();
    expect(await stored(AWAITING_REF)).toMatchObject({
      schema: 2,
      rev: 1,
      handoff: LEGACY_HANDOFF,
    });
  });

  it("rebuilds a record that lost its hand-off on the tier the record froze", async () => {
    const PSM = { tier: "psm", external: "USDT", feeRate: 5_000 } as const;
    const requests = useRequestsStore();
    // The record kept the tier it was quoted on but not its hand-off: the world is built for
    // that tier, read off the record, with nothing asked of the chain.
    await requests.create(AWAITING_REF, {
      ...migrated(awaitingDepositCryptoRecord),
      conversion: PSM,
    });

    await requests.reconcile("boot");

    expect(worlds.builds).toEqual([
      { amount: 25_000_000n, tradeN: 3, sourceId: "dot-assethub", route: PSM },
    ]);
    expect(worker.calls).toEqual([startFunding("dot-assethub:3", LEGACY_HANDOFF)]);
  });

  it("retry re-sends a direct deposit's hand-off on a fresh window and restarts the job poll", async () => {
    vi.useFakeTimers();
    const requests = useRequestsStore();
    await requests.create(AWAITING_REF, {
      ...migrated(awaitingDepositCryptoRecord),
      handoff: AWAITING_HANDOFF,
    });
    // The worker saw the deposit, then failed the swap on a shortfall; its blob says the same.
    const seenAt = FIXTURE_NOW - 2 * MINUTE;
    const failedAt = FIXTURE_NOW - MINUTE;
    const FAILED_JOB: WorkerJobRecord = {
      ...AWAITING_JOB,
      phase: "failed",
      failure: "shortfall",
      lastError: "shortfall: the deposit is below the swap minimum",
      lastTickAt: failedAt,
      state: { ...AWAITING_JOB.state, fundsSeenAt: seenAt },
    };
    await requests.observe(AWAITING_REF, workerSwap(seenAt, seenAt));
    await requests.observe(AWAITING_REF, workerFailed(failedAt, seenAt));
    expect(requests.get(AWAITING_REF)?.status).toEqual({
      kind: "failed",
      at: failedAt,
      recoverable: true,
    });
    await writeJobs({ "dot-assethub:3": FAILED_JOB });
    requests.stopJobPoll();

    // The stored hand-off goes to the worker with a deposit window that opens now, and the record
    // is back in the conversion.
    const resent = startFunding("dot-assethub:3", {
      ...AWAITING_HANDOFF,
      depositExpiresAt: FIXTURE_NOW + DEFAULT_DEPOSIT_WINDOW_MS,
    });
    expect(await requests.retry(AWAITING_REF)).toBe(true);
    expect(worker.calls).toEqual([resent]);
    expect(requests.get(AWAITING_REF)).toMatchObject({
      status: { kind: "converting", at: FIXTURE_NOW, step: "swap" },
    });
    expect(requests.get(AWAITING_REF)?.failure).toBeUndefined();
    expect(requests.entries[requestRefKey(AWAITING_REF)]).not.toHaveProperty("handoffError");
    // The poll runs again: the worker's re-armed job reaches the record on the next tick.
    await writeJobs({
      "dot-assethub:3": {
        ...AWAITING_JOB,
        phase: "swap",
        lastTickAt: FIXTURE_NOW,
        state: { ...AWAITING_JOB.state, fundsSeenAt: seenAt },
      },
    });
    await vi.advanceTimersByTimeAsync(JOB_POLL_MS);
    await until(() => {
      const witness = requests.get(AWAITING_REF)?.witnesses.worker;
      return witness?.known === true && witness.phase === "swap";
    });
    expect(requests.get(AWAITING_REF)?.witnesses.worker).toMatchObject({
      known: true,
      phase: "swap",
      lastTickAt: FIXTURE_NOW,
    });

    // The worker is down: the retry gives up after WORKER_READY_MS, sends nothing, and the
    // record stays failed with the entry noting why.
    requests.stopJobPoll();
    await requests.observe(AWAITING_REF, workerFailed(FIXTURE_NOW, seenAt));
    expect(requests.get(AWAITING_REF)?.status.kind).toBe("failed");
    await writeJobs({ "dot-assethub:3": FAILED_JOB });
    worker.available = false;
    worker.checks = 0;
    const retried = requests.retry(AWAITING_REF);
    await untilHeartbeatWait();
    await vi.advanceTimersByTimeAsync(WORKER_READY_MS + 500);
    expect(await retried).toBe(false);
    expect(worker.calls).toEqual([resent]);
    expect(requests.get(AWAITING_REF)?.status.kind).toBe("failed");
    expect(requests.entries[requestRefKey(AWAITING_REF)]?.handoffError).toBe(NOT_RUNNING);
    expect(console.warn).toHaveBeenCalledWith(
      `[requests] retry for dot-assethub#3 could not re-arm the worker: ${NOT_RUNNING}`,
    );
  });

  /** A job that ran out of time converting a deposit it saw, with nothing sent on. */
  const TIMED_OUT = {
    ...AWAITING_JOB,
    phase: "failed",
    failure: "timeout",
    lastTickAt: FIXTURE_NOW - MINUTE,
    state: { ...AWAITING_JOB.state, fundsSeenAt: FIXTURE_NOW - 2 * MINUTE },
  } satisfies WorkerJobRecord;
  const IN_A_BLOCK = { ...TIMED_OUT, state: { ...TIMED_OUT.state, xcmSubmitted: true } };
  const PREPARED = { ...TIMED_OUT, conversion: { preparedAt: TIMED_OUT.lastTickAt } };
  const EMPTY = { held: 0n, stray: null };
  const PICKED = { held: 1n, stray: null };
  const DOTUSD = { held: 0n, stray: { asset: "dotUSD", amount: 1n } };

  const writeJob = (ref: RequestRef, job: object): Promise<void> =>
    host.write(WORKER_JOBS_KEY, JSON.stringify({ [`${ref.sourceId}:${ref.tradeN}`]: job }));

  /** The request, failed in its conversion as `TIMED_OUT` says, with `job` in the worker's blob. */
  async function timedOut(ref: RequestRef, job: object): Promise<void> {
    const requests = useRequestsStore();
    const direct = ref === AWAITING_REF;
    await requests.create(ref, {
      ...migrated(direct ? awaitingDepositCryptoRecord : submittedCardRecord),
      handoff: direct ? AWAITING_HANDOFF : CARD_HANDOFF,
    });
    const { fundsSeenAt } = TIMED_OUT.state;
    await requests.observe(ref, workerSwap(fundsSeenAt, fundsSeenAt));
    await requests.observe(ref, {
      source: "worker",
      at: TIMED_OUT.lastTickAt,
      job: { ...TIMED_OUT, fundsSeenAt, claim: null },
    });
    expect(requests.get(ref)?.status).toMatchObject({ kind: "failed", recoverable: true });
    await writeJob(ref, job);
  }

  it("retry ends a direct deposit taken back with nothing sent on, and re-sends nothing", async () => {
    const requests = useRequestsStore();
    worlds.account = EMPTY;
    await timedOut(AWAITING_REF, TIMED_OUT);

    expect(await requests.retry(AWAITING_REF)).toBe(false);
    expect(worker.calls).toEqual([]);
    expect(requests.get(AWAITING_REF)).toMatchObject({
      status: { kind: "expired", at: FIXTURE_NOW },
      failureReason: DEPOSIT_EXPIRED_REASON,
    });
  });

  it.each([
    ["with the picked token on the account", AWAITING_REF, PICKED, TIMED_OUT, null, 1],
    ["with another direct token on the account", AWAITING_REF, DOTUSD, TIMED_OUT, null, 1],
    ["when the account could not be read", AWAITING_REF, null, TIMED_OUT, null, 1],
    [
      "when the job sent on while the account was read",
      AWAITING_REF,
      EMPTY,
      TIMED_OUT,
      PREPARED,
      1,
    ],
    ["unread when the job's conversion is in a block", AWAITING_REF, EMPTY, IN_A_BLOCK, null, 0],
    ["unread when the job prepared a submit", AWAITING_REF, EMPTY, PREPARED, null, 0],
    ["a card payment unread", SUBMITTED_REF, EMPTY, TIMED_OUT, null, 0],
  ] as const)("retry re-sends %s", async (_, ref, account, job, jobAfterRead, reads) => {
    const requests = useRequestsStore();
    worlds.account = account;
    await timedOut(ref, job);
    if (jobAfterRead !== null) worlds.duringRead = () => writeJob(ref, jobAfterRead);

    expect(await requests.retry(ref)).toBe(true);
    expect(worlds.read).toHaveLength(reads);
    expect(worker.calls.map(({ api }) => api)).toEqual(["startFunding"]);
    expect(requests.get(ref)?.status).toEqual({
      kind: "converting",
      at: FIXTURE_NOW,
      step: "swap",
    });
  });

  it("waits for the heartbeat and gives up after WORKER_READY_MS", async () => {
    vi.useFakeTimers();
    worker.available = false;
    const requests = useRequestsStore();
    await requests.create(AWAITING_REF, {
      ...migrated(awaitingDepositCryptoRecord),
      handoff: AWAITING_HANDOFF,
    });

    const reconciled = requests.reconcile("boot");
    await untilHeartbeatWait();
    await vi.advanceTimersByTimeAsync(WORKER_READY_MS + 500);
    await reconciled;

    expect(worker.calls).toEqual([]);
    expect(requests.entries[requestRefKey(AWAITING_REF)]?.handoffError).toBe(NOT_RUNNING);
    // The failure is the entry's note alone: the record is untouched, and the next reconcile
    // tries again.
    expect(requests.get(AWAITING_REF)).toMatchObject({
      rev: 0,
      status: { kind: "awaiting-deposit" },
      witnesses: { worker: { known: false, at: FIXTURE_NOW } },
    });
  });

  it("waits for the heartbeat once per pass when the worker is down", async () => {
    vi.useFakeTimers();
    worker.available = false;
    const requests = useRequestsStore();
    await requests.create(AWAITING_REF, {
      ...migrated(awaitingDepositCryptoRecord),
      handoff: AWAITING_HANDOFF,
    });
    await requests.create(FUNDED_REF, {
      ...migrated(fundedCryptoRecord),
      handoff: FUNDED_HANDOFF,
    });

    const reconciled = requests.reconcile("refresh");
    await untilHeartbeatWait();
    // One bound covers both records: the pass is done after a single wait, not one per record.
    await vi.advanceTimersByTimeAsync(WORKER_READY_MS + 500);
    const doneAfterOneWait = await Promise.race([
      reconciled.then(() => true),
      new Promise<boolean>((resolve) => realSetTimeout(() => resolve(false), 0)),
    ]);
    expect(doneAfterOneWait).toBe(true);

    expect(worker.calls).toEqual([]);
    expect(requests.entries[requestRefKey(AWAITING_REF)]?.handoffError).toBe(NOT_RUNNING);
    expect(requests.entries[requestRefKey(FUNDED_REF)]?.handoffError).toBe(NOT_RUNNING);
    const skipped = vi
      .mocked(console.warn)
      .mock.calls.filter(([line]) => String(line).startsWith("[requests] worker not running"));
    expect(skipped).toEqual([
      ["[requests] worker not running; 2 hand-off(s) wait for the next pass"],
    ]);
  });

  it("a re-open superseded while its resume waits returns false and leaves the newer one on screen", async () => {
    const requests = useRequestsStore();
    const session = useSessionStore();
    await requests.create(AWAITING_REF, {
      ...migrated(awaitingDepositCryptoRecord),
      handoff: AWAITING_HANDOFF,
    });
    await requests.create(FUNDED_REF, { ...migrated(fundedCryptoRecord), handoff: FUNDED_HANDOFF });
    let release = () => {};
    const resumes = [new Promise<void>((resolve) => (release = resolve))];
    worlds.session = {
      ready: Promise.resolve(),
      peek: () => ({}),
      subscribe: () => ({ unsubscribe() {} }),
      resume: () => resumes.shift() ?? Promise.resolve(),
      getState: () => ({ phase: "working" }),
    };

    // The first open waits on a claim in flight; the second takes the screen meanwhile.
    const first = session.openRequest(AWAITING_REF);
    await until(() => resumes.length === 0);
    expect(await session.openRequest(FUNDED_REF)).toBe(true);
    release();

    expect(await first).toBe(false);
    expect(requests.foregroundRecord?.ref).toEqual(FUNDED_REF);
    expect(worlds.disposed).toBe(1);
    // Joins the background passes both opens started.
    await requests.reconcile("refresh");
  });

  it("the preview deck writes nothing durable and hands nothing to the worker", async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    const counting = countingStorage();
    setRecordStorage(counting.storage);
    const mirror = fakeWebStorage();
    setMirrorStorage(mirror);
    const requests = useRequestsStore();
    // A real request off screen the worker has no job for: the next pass would hand it off.
    await requests.create(AWAITING_REF, {
      ...migrated(awaitingDepositCryptoRecord),
      handoff: AWAITING_HANDOFF,
    });
    const writesBefore = counting.totalWrites();
    const mirrorBefore = mirror.getItem(MIRROR_KEY);
    expect(mirrorBefore).toContain(`"${requestRefKey(AWAITING_REF)}"`);

    // Read after every scene, not once at the end: a scene starts from an empty sandbox, so the
    // last one in the ring need not have seeded anything of its own.
    const tradeNumbers = new Set<number>();
    for (let n = 0; n < SCENES.length; n++) {
      await directScene(1);
      for (const record of requests.openRecords) tradeNumbers.add(record.ref.tradeN);
    }
    await requests.reconcile("boot");

    expect(requests.sandboxed).toBe(true);
    expect(counting.totalWrites()).toBe(writesBefore);
    expect(mirror.getItem(MIRROR_KEY)).toBe(mirrorBefore);
    expect(worker.calls).toEqual([]);
    expect(worlds.builds).toEqual([]);
    // Memory holds the deck's own requests alone; the real one is back on the next reload.
    expect(tradeNumbers.size).toBeGreaterThan(0);
    expect([...tradeNumbers].every((tradeN) => tradeN >= 900)).toBe(true);
    expect(requests.has(AWAITING_REF)).toBe(false);
  });
});
