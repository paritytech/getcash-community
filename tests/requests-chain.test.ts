// The chain step of a reconcile: tombstones and waiting requests nobody watches are read from the
// burner, and the trade numbers between the records and the counter are swept for lost requests.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { nextTick } from "vue";
import { TOKENS, type FlowState } from "@getsome/core";
import { migrateRecord } from "../app/funding/requests/migrate";
import {
  DEPOSIT_WATCH_RETRY_MAX_MS,
  DEPOSIT_WATCH_RETRY_MS,
  HIDDEN_RESET_MS,
  setRequestsClock,
  PAYMENT_WATCH_MS,
  TOMBSTONE_GRACE_MS,
  WORKER_STALE_MS,
  type RequestRecord,
  type WorkerHandoffPayload,
} from "../app/funding/requests/model";
import {
  createMemoryKeyedStorage,
  FOUND_CHECK_KEY,
  PROBED_KEY,
  REQUEST_INDEX_KEY,
  requestKey,
  setMirrorStorage,
  setRecordStorage,
  WORKER_JOBS_KEY,
  type KeyedStorage,
} from "../app/funding/requests/storage";
import { useRequestsStore, type DocumentLike, type WindowLike } from "../app/stores/requests";
import type { ActiveFlowRecord } from "../app/stores/session";
import {
  parseRequestIndex,
  requestRefKey,
  requestRefOf,
  type RequestRef,
} from "../app/utils/request-index";
import type { AccountOnAh } from "../lib/coinage-live";
import { evictChains } from "../lib/host-chain";
import {
  awaitingDepositCryptoRecord,
  cancelledCryptoRecord,
  FIXTURE_NOW,
  fixtureWorkerJobs,
  settledCardRecord,
  type WorkerJobRecord,
} from "./fixtures/requests";

// The chain step runs hosted only. Outside the Polkadot App the chain, the worker and the chain
// clients are stand-ins: burners answer from a table keyed `<sourceId>:<tradeN>`, the manager
// records its calls, and an eviction only logs itself beside the subscriptions.
const { chain, worker, manager, lostRequestHandoff, log } = vi.hoisted(() => {
  const addressOf = (key: string) => `burner-${key}`;
  const chain = {
    /** What a burner read answers: a balance, or the error it throws. Absent means empty. */
    burners: new Map<string, { address: string; free: bigint } | Error>(),
    /** Every burner read, in order. */
    probes: [] as string[],
    /** Called as each burner read answers, by key: a test moves the clock there. */
    onProbe: null as ((key: string) => void) | null,
    /** The tier each burner was last read in, by key. */
    probeTiers: new Map<string, string>(),
    /** Every burner subscription, in order, with the tier it reads the burner in; the test
     *  pushes balances through `onValue`. */
    watchers: [] as {
      key: string;
      tier: string;
      onValue: (free: bigint, finality: "best" | "finalized") => void;
      onError: (e: unknown) => void;
      unsubscribed: boolean;
    }[],
    /** Every subscribe throws this instead of subscribing, until the test clears it. */
    subscribeError: null as Error | null,
    counters: new Map<string, number>(),
    slots: new Map<string, FlowState>(),
    address: addressOf,
    /** What an account's record answers, by address. Absent means closed. */
    accounts: new Map<string, AccountOnAh>(),
    /** The pallet-assets holdings, keyed `<assetId>:<address>`. Absent means none. */
    holdings: new Map<string, bigint>(),
    /** Every batched read, in order, as the keys it asked for. */
    batches: [] as string[][],
    /** Every batched read throws this, until the test clears it. */
    batchError: null as Error | null,
    /** Every pricing of a holding throws this, until the test clears it. */
    valueError: null as Error | null,
    /** The accounts whose holdings cannot be priced. */
    unvalued: new Set<string>(),
    /** What the pool gives for a holding's whole amount, in hundredths of it; all of it when
     *  absent. */
    wholePct: null as bigint | null,
    /** Another direct token every burner read finds beside its own. */
    stray: null as { asset: string; amount: bigint } | null,
  };
  /** Burner subscriptions and chain-client evictions, all or Asset Hub's alone, in order. */
  const log: ("subscribe" | "evict" | "evict asset-hub")[] = [];
  const worker = { available: true, calls: [] as { api: string; payload: unknown }[] };
  const manager = {
    isAvailable: () => worker.available,
    call: async (api: string, payload?: unknown) => {
      worker.calls.push({ api, payload });
    },
    dispose() {},
  };
  /** As the live one: the tier is the slot's, and a slot without one is a pool one. */
  const lostRequestHandoff = (
    sourceId: string,
    tradeN: number,
    address: string,
    slot: FlowState,
  ): WorkerHandoffPayload =>
    ({
      label: `onramp:eph:${sourceId}:${tradeN}`,
      burnerAddress: address,
      depositExpiresAt: slot.depositExpiresAt ?? 0,
      settleAmount: slot.handoffAmount ?? "0",
      underlyingAssetId: 1337,
      peopleParaId: 1004,
      assetHubGenesis: `0x${"aa".repeat(32)}`,
      peopleGenesis: `0x${"bb".repeat(32)}`,
      remoteFeeBuffer: "500000000",
      keepNativeForFees: slot.conversion?.tier === "psm" ? "0" : "100000000",
      ...(slot.conversion ?? { tier: "pool" }),
    }) as WorkerHandoffPayload;
  return { chain, worker, manager, lostRequestHandoff, log };
});
vi.mock("../lib/host-account", () => ({ isHosted: () => true }));
vi.mock("../lib/worker-rpc", () => ({ getStorageWorkerManager: () => manager }));
// Request telemetry as it is, its journey start watched: only the places that start a request on
// this page open a journey, never the store.
const { requestCreated } = vi.hoisted(() => ({ requestCreated: vi.fn() }));
vi.mock("../app/funding/requests/telemetry", async (importOriginal) => {
  const real = await importOriginal<typeof import("../app/funding/requests/telemetry")>();
  requestCreated.mockImplementation(real.requestCreated);
  return { ...real, requestCreated };
});
vi.mock("../lib/coinage-live", () => ({
  probeTradeBurner: async (sourceId: string, tradeN: number, route: { tier: string }) => {
    const key = `${sourceId}:${tradeN}`;
    chain.probes.push(key);
    chain.probeTiers.set(key, route.tier);
    chain.onProbe?.(key);
    const answer = chain.burners.get(key);
    if (answer instanceof Error) throw answer;
    return answer ?? { address: chain.address(key), free: 0n };
  },
  watchTradeBurner: async (
    sourceId: string,
    tradeN: number,
    route: { tier: string },
    onValue: (free: bigint, finality: "best" | "finalized") => void,
    onError: (e: unknown) => void,
  ) => {
    if (chain.subscribeError !== null) throw chain.subscribeError;
    const watcher = {
      key: `${sourceId}:${tradeN}`,
      tier: route.tier,
      onValue,
      onError,
      unsubscribed: false,
    };
    chain.watchers.push(watcher);
    log.push("subscribe");
    return () => {
      watcher.unsubscribed = true;
    };
  },
  readDirectTradeBurner: async (sourceId: string, tradeN: number) => {
    const answer = chain.burners.get(`${sourceId}:${tradeN}`);
    if (answer instanceof Error) throw answer;
    return { held: answer?.free ?? 0n, stray: chain.stray };
  },
  burnerAddressFor: async (sourceId: string, tradeN: number) =>
    chain.address(`${sourceId}:${tradeN}`),
  readHostedTradeCounter: async (sourceId: string) => chain.counters.get(sourceId) ?? 1,
  readFlowSlot: async (sourceId: string, tradeN: number) => {
    const key = `${sourceId}:${tradeN}`;
    return { address: chain.address(key), slot: chain.slots.get(key) ?? null };
  },
  lostRequestHandoff,
  readAccountsOnAh: async (addresses: readonly string[]) => {
    chain.batches.push([...addresses]);
    if (chain.batchError !== null) throw chain.batchError;
    return addresses.map(
      (address) => chain.accounts.get(address) ?? { free: 0n, sufficients: 0, consumers: 0 },
    );
  },
  readAssetBalancesOnAh: async (holdings: readonly { assetId: number; address: string }[]) => {
    const keys = holdings.map(({ assetId, address }) => `${assetId}:${address}`);
    if (keys.length > 0) chain.batches.push(keys);
    if (chain.batchError !== null) throw chain.batchError;
    return keys.map((key) => chain.holdings.get(key) ?? 0n);
  },
  ensureChainSubmitGrant: async () => {},
  chooseHostedRoute: async () => ({ tier: "pool" }),
  quoteHeldDeposit: async (_deposit: unknown, amount: bigint, address: string) => {
    if (chain.valueError !== null) throw chain.valueError;
    if (chain.unvalued.has(address)) throw new Error("people unreachable");
    return {
      route: { tier: "pool" },
      value: { receive: amount, remoteFeeBuffer: 0n, keepNativeForFees: 0n },
    };
  },
  quotePoolOut: async (_route: unknown, amounts: readonly bigint[]) =>
    amounts.length === 2 && chain.wholePct !== null
      ? [(amounts[0]! * chain.wholePct) / 100n, amounts[1]!]
      : [...amounts],
  createHostedCoinageWorld: async () => {
    throw new Error("no world is built here");
  },
}));
vi.mock("../lib/host-chain", () => ({
  ASSET_HUB: { label: "asset-hub" },
  evictChains: vi.fn(() => {
    log.push("evict");
  }),
  evictChain: vi.fn((target: { label: string }) => {
    if (target.label === "asset-hub") log.push("evict asset-hub");
  }),
}));

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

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

/** A cancelled crypto request under another trade number, its window closing at `expiresAt`. */
/** A cancelled record whose pay window closed at `expiresAt`. `startedAt` is what the payment
 *  watch is measured from, so a record meant to be past that watch has to have started before it. */
const tombstone = (tradeN: number, expiresAt: number, startedAt?: number): RequestRecord =>
  migrated({
    ...cancelledCryptoRecord,
    tradeN,
    depositExpiresAt: expiresAt,
    ...(startedAt === undefined ? {} : { startedAt }),
  });

const AWAITING_REF = refOf(awaitingDepositCryptoRecord);
/** A card top-up, paid into the burner by the provider: its burner is read for the free balance
 *  alone, where a Polkadot deposit is read in every direct token. */
const cardRecord: ActiveFlowRecord = { ...awaitingDepositCryptoRecord, sourceId: "meld-card" };
const CARD_REF = refOf(cardRecord);
const AWAITING_JOB = fixtureWorkerJobs["dot-assethub:3"]!;
const AWAITING_HANDOFF = handoffOf(AWAITING_JOB);

let host: KeyedStorage;

/** Replaces the worker's blob, as the worker does on its own tick. */
function writeJobs(jobs: Record<string, WorkerJobRecord>): Promise<void> {
  return host.write(WORKER_JOBS_KEY, JSON.stringify(jobs));
}

async function storedIndex(): Promise<RequestRef[]> {
  return parseRequestIndex(await host.read(REQUEST_INDEX_KEY));
}

/** Lets the deposit watch's subscribe, or an observation it made, run to its end: both are
 *  promise chains behind the store's synchronous calls. */
const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

/** The subscriptions so far, as key and whether each is still live. */
const watchers = () => chain.watchers.map(({ key, unsubscribed }) => ({ key, unsubscribed }));

const realSetTimeout = setTimeout;
/** Yields to the real event loop until `predicate` holds, bounded: the return path reaches the
 *  eviction and the new subscription through dynamic imports. */
async function until(predicate: () => boolean): Promise<void> {
  for (let turns = 0; turns < 200 && !predicate(); turns++) {
    await new Promise((resolve) => realSetTimeout(resolve, 0));
  }
}

type VisibilityListener = () => void;
type PageListener = (event: { persisted?: boolean }) => void;

/** A `document` whose visibility the test sets and whose events it fires. */
function fakeDocument(): DocumentLike & { dispatch(type: "visibilitychange"): void } {
  const listeners = new Map<string, VisibilityListener[]>();
  return {
    visibilityState: "visible",
    addEventListener(type, listener) {
      listeners.set(type, [...(listeners.get(type) ?? []), listener]);
    },
    removeEventListener(type, listener) {
      listeners.set(
        type,
        (listeners.get(type) ?? []).filter((l) => l !== listener),
      );
    },
    dispatch(type) {
      for (const listener of [...(listeners.get(type) ?? [])]) listener();
    },
  };
}

/** A `window` that only records its listeners; no page transition fires here. */
function fakeWindow(): WindowLike {
  const listeners = new Map<string, PageListener[]>();
  return {
    addEventListener(type, listener) {
      listeners.set(type, [...(listeners.get(type) ?? []), listener]);
    },
    removeEventListener(type, listener) {
      listeners.set(
        type,
        (listeners.get(type) ?? []).filter((l) => l !== listener),
      );
    },
  };
}

function hide(doc: ReturnType<typeof fakeDocument>): void {
  doc.visibilityState = "hidden";
  doc.dispatch("visibilitychange");
}
function show(doc: ReturnType<typeof fakeDocument>): void {
  doc.visibilityState = "visible";
  doc.dispatch("visibilitychange");
}

describe("requests store: the chain step", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    host = createMemoryKeyedStorage();
    setRecordStorage(host);
    setMirrorStorage(null);
    setRequestsClock(() => FIXTURE_NOW);
    chain.burners.clear();
    chain.probes.length = 0;
    chain.onProbe = null;
    chain.probeTiers.clear();
    chain.watchers.length = 0;
    chain.subscribeError = null;
    chain.counters.clear();
    chain.slots.clear();
    chain.accounts.clear();
    chain.holdings.clear();
    chain.batches.length = 0;
    chain.batchError = null;
    chain.valueError = null;
    chain.unvalued.clear();
    chain.wholePct = null;
    chain.stray = null;
    worker.available = true;
    worker.calls.length = 0;
    log.length = 0;
    vi.mocked(evictChains).mockClear();
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(async () => {
    // Neither a poll nor a coalesced write may outlive its test.
    const requests = useRequestsStore();
    requests.leave();
    requests.stopJobPoll();
    await requests.flush();
    vi.useRealTimers();
    vi.restoreAllMocks();
    setRequestsClock(Date.now);
  });

  it("tombstone with funds is resurrected; empty past the watch is removed; read failure keeps it", async () => {
    const requests = useRequestsStore();
    const FUNDED_REF = requestRefOf("dot-assethub", 1);
    const EMPTY_REF = requestRefOf("dot-assethub", 2);
    const UNREAD_REF = requestRefOf("dot-assethub", 3);
    await requests.create(FUNDED_REF, tombstone(1, FIXTURE_NOW + 22 * 60 * MINUTE));
    const pastWatch = FIXTURE_NOW - PAYMENT_WATCH_MS - TOMBSTONE_GRACE_MS - MINUTE;
    await requests.create(EMPTY_REF, tombstone(2, pastWatch, pastWatch));
    await requests.create(UNREAD_REF, tombstone(3, FIXTURE_NOW + 22 * 60 * MINUTE));
    chain.burners.set("dot-assethub:1", { address: "burner-1", free: 5_000_000_000n });
    chain.burners.set("dot-assethub:3", new Error("asset hub unreachable"));

    await requests.reconcile("boot");

    expect(chain.probes.sort()).toEqual(["dot-assethub:1", "dot-assethub:2", "dot-assethub:3"]);
    // Money on a cancelled burner: the request is a funded open request again.
    expect(requests.get(FUNDED_REF)).toMatchObject({
      status: { kind: "deposit-seen", via: "chain", assurance: "provisional" },
      witnesses: { chain: { best: { burnerNative: "5000000000", at: FIXTURE_NOW } } },
    });
    expect(requests.get(FUNDED_REF)).not.toHaveProperty("cancelledAt");
    // Confirmed empty past the payment watch: gone from memory, the host and the index.
    expect(requests.entries).not.toHaveProperty(requestRefKey(EMPTY_REF));
    expect(await host.read(requestKey(EMPTY_REF))).toBeNull();
    expect(await storedIndex()).toEqual([UNREAD_REF, FUNDED_REF]);
    // A read that failed proves nothing: the tombstone stays.
    expect(requests.get(UNREAD_REF)).toMatchObject({ status: { kind: "cancelled" } });
    expect(await host.read(requestKey(UNREAD_REF))).not.toBeNull();
  });

  it("waiting entry is read only when the worker is stale or unknown", async () => {
    const requests = useRequestsStore();
    await requests.create(AWAITING_REF, {
      ...migrated(awaitingDepositCryptoRecord),
      handoff: AWAITING_HANDOFF,
    });

    // The worker ticked the job a second ago: it is reading that burner itself.
    await writeJobs({ "dot-assethub:3": { ...AWAITING_JOB, lastTickAt: FIXTURE_NOW - 1_000 } });
    await requests.reconcile("refresh");
    expect(chain.probes).toEqual([]);

    // The job's last tick is older than the stale bound.
    await writeJobs({
      "dot-assethub:3": { ...AWAITING_JOB, lastTickAt: FIXTURE_NOW - WORKER_STALE_MS - 1 },
    });
    await requests.reconcile("refresh");
    expect(chain.probes).toEqual(["dot-assethub:3"]);

    // The worker has no job for the request.
    await writeJobs({});
    await requests.reconcile("refresh");
    expect(chain.probes).toEqual(["dot-assethub:3", "dot-assethub:3"]);

    // The job is fresh, but the worker's own heartbeat is not.
    await writeJobs({ "dot-assethub:3": { ...AWAITING_JOB, lastTickAt: FIXTURE_NOW - 1_000 } });
    worker.available = false;
    await requests.reconcile("refresh");
    expect(chain.probes).toEqual(["dot-assethub:3", "dot-assethub:3", "dot-assethub:3"]);
    // Every read found the burner empty: the record only witnessed them.
    expect(requests.get(AWAITING_REF)).toMatchObject({
      rev: 0,
      status: { kind: "awaiting-deposit" },
      witnesses: { chain: { best: { burnerNative: "0", at: FIXTURE_NOW } } },
    });
  });

  it("stamps a burner read with the time the read started, not the time the pass did", async () => {
    const requests = useRequestsStore();
    let now = FIXTURE_NOW;
    setRequestsClock(() => now);
    const TOMBSTONE_REF = requestRefOf("dot-assethub", 1);
    await requests.create(TOMBSTONE_REF, tombstone(1, FIXTURE_NOW + 22 * 60 * MINUTE));
    await requests.create(AWAITING_REF, {
      ...migrated(awaitingDepositCryptoRecord),
      handoff: AWAITING_HANDOFF,
    });
    // The tombstone's read, first in the pass, takes five minutes to answer, and the
    // awaiting record's own read one more.
    chain.onProbe = (key) => {
      now += key === "dot-assethub:1" ? 5 * MINUTE : MINUTE;
    };

    await requests.reconcile("boot");

    expect(chain.probes).toEqual(["dot-assethub:1", "dot-assethub:3"]);
    expect(requests.get(AWAITING_REF)?.witnesses.chain?.best?.at).toBe(FIXTURE_NOW + 5 * MINUTE);
  });

  it("gap sweep reads a lost number once, records empty, creates a record when funded", async () => {
    const requests = useRequestsStore();
    // Records up to trade 3, the worker's job for 4 (a cancelled request whose tombstone is
    // gone), and a counter that says 5 and 6 were taken too.
    await requests.create(AWAITING_REF, {
      ...migrated(awaitingDepositCryptoRecord),
      handoff: AWAITING_HANDOFF,
    });
    await writeJobs({
      "dot-assethub:3": { ...AWAITING_JOB, lastTickAt: FIXTURE_NOW - 1_000 },
      "dot-assethub:4": {
        ...fixtureWorkerJobs["dot-assethub:4"]!,
        phase: "failed",
        failure: "cancelled",
        done: true,
      },
    });
    chain.counters.set("dot-assethub", 7);
    const LOST_REF = requestRefOf("dot-assethub", 6);
    const startedAt = FIXTURE_NOW - 10 * MINUTE;
    const slot: FlowState = {
      version: 2,
      mode: "handoff",
      sourceId: "dot-assethub",
      recipient: "burner-dot-assethub:6",
      ephemeralAddress: "burner-dot-assethub:6",
      phase: "awaiting-deposit",
      createdAt: startedAt,
      idempotencyKey: "fixture-6",
      payload: "",
      priceEvm: "0",
      handoffAmount: "12000000",
      settlement: { kind: "native" },
      depositAddress: "burner-dot-assethub:6",
      depositAmount: "30000000000",
      depositFormatted: "3 DOT",
      depositAssetSymbol: "DOT",
      depositExpiresAt: startedAt + DAY,
    };
    chain.slots.set("dot-assethub:6", slot);
    chain.burners.set("dot-assethub:6", {
      address: "burner-dot-assethub:6",
      free: 30_000_000_000n,
    });

    requestCreated.mockClear();
    await requests.reconcile("boot");
    // the lost request was started on an earlier open: no journey
    expect(requestCreated).not.toHaveBeenCalled();

    // Every number under the counter without a record or a job, below the records too.
    expect(chain.probes.sort()).toEqual([
      "dot-assethub:1",
      "dot-assethub:2",
      "dot-assethub:5",
      "dot-assethub:6",
    ]);
    // 1, 2 and 5 were empty: noted, so they are not read again for a day.
    const empty = { firstAt: FIXTURE_NOW, lastAt: FIXTURE_NOW };
    expect(JSON.parse((await host.read(PROBED_KEY))!)).toEqual({
      schema: 1,
      "dot-assethub": { "1": empty, "2": empty, "5": empty },
    });
    // 6 holds funds and core's slot knows the amount: a record, funded by the chain's read, and
    // handed to the worker on the same pass.
    const handoff = lostRequestHandoff("dot-assethub", 6, "burner-dot-assethub:6", slot);
    expect(requests.get(LOST_REF)).toMatchObject({
      schema: 2,
      ref: LOST_REF,
      amountHuman: "12",
      chain: "Polkadot",
      asset: "DOT",
      startedAt,
      depositAddress: "burner-dot-assethub:6",
      deposit: {
        address: "burner-dot-assethub:6",
        amount: "30000000000",
        formatted: "3 DOT",
        assetSymbol: "DOT",
        expiresAt: startedAt + DAY,
      },
      deadline: { depositExpiresAt: startedAt + DAY, source: "rail" },
      handoff,
      status: { kind: "deposit-seen", via: "chain", assurance: "provisional" },
    });
    expect(worker.calls).toEqual([
      { api: "startFunding", payload: { sessionId: "dot-assethub:6", ...handoff } },
    ]);
    expect(await storedIndex()).toEqual([LOST_REF, AWAITING_REF]);

    // The same boot again: 1, 2 and 5 are noted and 6 is a record now; nothing is read.
    chain.probes.length = 0;
    await requests.reconcile("boot");
    expect(chain.probes).toEqual([]);
    // A refresh never sweeps the gaps.
    chain.counters.set("dot-assethub", 9);
    await requests.reconcile("refresh");
    expect(chain.probes).toEqual([]);
  });

  it("gap sweep covers a source with no records left", async () => {
    const requests = useRequestsStore();
    // Nothing in memory or on the host: only the chain remembers two card requests were made.
    chain.counters.set("meld-card", 3);

    await requests.reconcile("boot");

    // Every other source's counter reads 1 and costs nothing beyond that read.
    expect(chain.probes.sort()).toEqual(["meld-card:1", "meld-card:2"]);
    const empty = { firstAt: FIXTURE_NOW, lastAt: FIXTURE_NOW };
    expect(JSON.parse((await host.read(PROBED_KEY))!)).toEqual({
      schema: 1,
      "meld-card": { "1": empty, "2": empty },
    });
    expect(requests.records).toEqual([]);
  });

  it("gap sweep reads a lost number in the tier its slot froze and recovers it on that tier", async () => {
    const requests = useRequestsStore();
    const PSM = { tier: "psm", external: "USDT", feeRate: 5_000 } as const;
    // Two numbers with no record or job. 1 never got a slot; 2 was quoted on the PSM tier, its
    // slot says so, and its USDT is on the burner.
    chain.counters.set("dot-assethub", 3);
    const LOST_REF = requestRefOf("dot-assethub", 2);
    const startedAt = FIXTURE_NOW - 10 * MINUTE;
    chain.slots.set("dot-assethub:2", {
      version: 2,
      mode: "handoff",
      sourceId: "dot-assethub",
      recipient: "burner-dot-assethub:2",
      ephemeralAddress: "burner-dot-assethub:2",
      phase: "awaiting-deposit",
      createdAt: startedAt,
      idempotencyKey: "fixture-2",
      payload: "",
      priceEvm: "0",
      handoffAmount: "12000000",
      conversion: PSM,
      settlement: { kind: "native" },
      depositAddress: "burner-dot-assethub:2",
      depositAmount: "12100000",
      depositFormatted: "12.1 USDT",
      depositAssetSymbol: "USDT",
      depositExpiresAt: startedAt + DAY,
    });
    chain.burners.set("dot-assethub:2", { address: "burner-dot-assethub:2", free: 12_100_000n });

    await requests.reconcile("boot");

    // No slot, no tier: the native. A PSM slot: the external, so the USDT is found at all.
    expect(chain.probeTiers.get("dot-assethub:1")).toBe("pool");
    expect(chain.probeTiers.get("dot-assethub:2")).toBe("psm");
    // The record and the worker get the tier the buyer was quoted, not a fresh decision.
    expect(requests.get(LOST_REF)).toMatchObject({
      handoff: { ...PSM, keepNativeForFees: "0" },
      status: { kind: "deposit-seen", via: "chain" },
    });
    expect(worker.calls).toEqual([
      {
        api: "startFunding",
        payload: expect.objectContaining({ sessionId: "dot-assethub:2", ...PSM }),
      },
    ]);
  });

  describe("finished top-ups' accounts", () => {
    const USDT = TOKENS.USDT.assetHubId;
    const everyStable = (address: string) =>
      [TOKENS.DOTUSD, TOKENS.USDT, TOKENS.USDC].map((token) => `${token.assetHubId}:${address}`);

    /** A top-up paid in the native and one paid in USDT, both settled. */
    async function settleTwo(requests: ReturnType<typeof useRequestsStore>): Promise<void> {
      const native = { ...settledCardRecord, sourceId: "dot-assethub", depositAddress: "native" };
      const stable = { ...settledCardRecord, sourceId: "usdt-assethub", depositAddress: "stable" };
      await requests.create(refOf(native), migrated(native));
      await requests.create(refOf(stable), {
        ...migrated(stable),
        conversion: { tier: "psm", external: "USDT", feeRate: 0 },
      });
    }

    it("are read once a day on boot or return: all in one round, the flagged in a second", async () => {
      const requests = useRequestsStore();
      let now = FIXTURE_NOW;
      setRequestsClock(() => now);
      await settleTwo(requests);
      // The stable account holds what its top-up left; the native one holds a token it never had.
      chain.accounts.set("stable", { free: 0n, sufficients: 1, consumers: 0 });
      chain.holdings.set(`${USDT}:stable`, 12_000n);
      chain.accounts.set("native", { free: 0n, sufficients: 1, consumers: 0 });

      await requests.reconcile("refresh");
      expect(chain.batches).toEqual([]);

      await requests.reconcile("boot");
      expect(chain.batches).toEqual([
        ["native", "stable"],
        [`${USDT}:stable`],
        everyStable("native"),
      ]);
      expect(await host.read(FOUND_CHECK_KEY)).toBe(String(FIXTURE_NOW));

      chain.batches.length = 0;
      now = FIXTURE_NOW + DAY - 1;
      await requests.reconcile("visible");
      expect(chain.batches).toEqual([]);

      now = FIXTURE_NOW + DAY;
      await requests.reconcile("visible");
      expect(chain.batches).toHaveLength(3);
      expect(await host.read(FOUND_CHECK_KEY)).toBe(String(now));
    });

    it("are read again on the next return after a read that failed", async () => {
      const requests = useRequestsStore();
      await settleTwo(requests);
      chain.batchError = new Error("asset hub unreachable");

      await requests.reconcile("boot");
      expect(await host.read(FOUND_CHECK_KEY)).toBeNull();

      chain.batchError = null;
      chain.batches.length = 0;
      await requests.reconcile("visible");
      expect(chain.batches).toEqual([["native", "stable"], [`${USDT}:stable`]]);
      expect(await host.read(FOUND_CHECK_KEY)).toBe(String(FIXTURE_NOW));
    });

    it("are read again on the next return after a holding that could not be valued", async () => {
      const requests = useRequestsStore();
      await settleTwo(requests);
      chain.holdings.set(`${USDT}:stable`, 50_000_000n);
      chain.valueError = new Error("people unreachable");

      await requests.reconcile("boot");
      expect(await host.read(FOUND_CHECK_KEY)).toBeNull();

      chain.valueError = null;
      await requests.reconcile("visible");
      expect(await host.read(FOUND_CHECK_KEY)).toBe(String(FIXTURE_NOW));
    });

    const FIRST = requestRefOf("dot-assethub", 1);
    const FOUND = requestRefOf("dot-assethub", 1, 1);
    /** The hand-off the native top-up converted with: its claim held to the target. */
    const FIRST_HANDOFF: WorkerHandoffPayload = {
      ...AWAITING_HANDOFF,
      label: "onramp:eph:dot-assethub:1",
      burnerAddress: "native",
      exactClaim: true,
      tier: "pool",
    };
    /** The hand-off of the found deposit `ref` on that account, registered at `now`. */
    const foundHandoff = (ref: RequestRef, now: number): WorkerHandoffPayload => ({
      label: "onramp:eph:dot-assethub:1",
      burnerAddress: "native",
      depositExpiresAt: now + DAY,
      settleAmount: "50000000",
      underlyingAssetId: AWAITING_HANDOFF.underlyingAssetId,
      peopleParaId: AWAITING_HANDOFF.peopleParaId,
      assetHubGenesis: AWAITING_HANDOFF.assetHubGenesis,
      peopleGenesis: AWAITING_HANDOFF.peopleGenesis,
      remoteFeeBuffer: "0",
      keepNativeForFees: "0",
      tier: "pool",
      claimIdOffset: ref.round! * 1_000_000,
    });
    /** The two settled top-ups, the native one with its hand-off and 50 CASH worth of the native
     *  sent to its account since. */
    async function settleWithFind(requests: ReturnType<typeof useRequestsStore>): Promise<void> {
      await settleTwo(requests);
      await requests.setHandoff(FIRST, FIRST_HANDOFF);
      chain.accounts.set("native", { free: 50_000_000n, sufficients: 0, consumers: 0 });
    }
    const startFundings = () => worker.calls.filter(({ api }) => api === "startFunding");
    /** The job the worker keeps for `ref` once handed it. */
    const takenJob = (ref: RequestRef, now: number): WorkerJobRecord => ({
      ...AWAITING_JOB,
      ...foundHandoff(ref, now),
      sessionId: `dot-assethub:1/${ref.round}`,
    });
    /** That job, stopped by its run clock. */
    const stoppedJob = (ref: RequestRef, now: number): WorkerJobRecord => ({
      ...takenJob(ref, now),
      phase: "failed",
      failure: "timeout",
      lastError: "the conversion took too long",
    });

    it("a find that converts becomes a found deposit, its deposit arrived, handed to the worker", async () => {
      const requests = useRequestsStore();
      await settleWithFind(requests);
      const first = requests.get(FIRST);

      await requests.reconcile("boot");

      expect(requests.get(FOUND)).toMatchObject({
        ref: FOUND,
        amountHuman: "50",
        asset: "DOT",
        route: "crypto",
        depositAddress: "native",
        deposit: { address: "native", amount: "50000000", assetSymbol: "DOT" },
        deadline: { depositExpiresAt: FIXTURE_NOW + DAY, source: "route" },
        conversion: { tier: "pool" },
        status: { kind: "deposit-seen", at: FIXTURE_NOW, assurance: "provisional", via: "chain" },
        observedAt: { "on-burner": FIXTURE_NOW },
        rail: { provider: "manual" },
      });
      expect(requests.get(FOUND)?.handoff).toEqual(foundHandoff(FOUND, FIXTURE_NOW));
      expect(startFundings()).toEqual([
        {
          api: "startFunding",
          payload: { sessionId: "dot-assethub:1/1", ...foundHandoff(FOUND, FIXTURE_NOW) },
        },
      ]);
      expect(await storedIndex()).toContainEqual(FOUND);
      expect(JSON.parse((await host.read(requestKey(FOUND)))!)).toMatchObject({ ref: FOUND });
      // The top-up the account was made for is as it was, and no journey was opened.
      expect(requests.get(FIRST)).toBe(first);
      expect(requestCreated).not.toHaveBeenCalled();
    });

    it("a find on an account the worker still has a job on is left for a later read", async () => {
      const requests = useRequestsStore();
      await settleWithFind(requests);
      await writeJobs({ "dot-assethub:1": { ...AWAITING_JOB, sessionId: "dot-assethub:1" } });

      await requests.reconcile("boot");

      expect(requests.get(FOUND)).toBeUndefined();
      expect(startFundings()).toEqual([]);
    });

    /** What the worker is asked for a find the pool gives 97% for: 50 CASH at the rate a
     *  hundredth of it gets is 51.546391, in whole cents. */
    const askingHandoff = (ref: RequestRef, now: number): WorkerHandoffPayload => ({
      ...foundHandoff(ref, now),
      settleAmount: "51540000",
    });
    /** The job of that find, its deposit held on the price since `now`. */
    const waitingJob = (ref: RequestRef, now: number) =>
      ({
        ...takenJob(ref, now),
        ...askingHandoff(ref, now),
        priceWaitSince: now,
      }) as WorkerJobRecord;

    it("a find that would lose too much to its size becomes a found deposit asked its fair value", async () => {
      const requests = useRequestsStore();
      await settleWithFind(requests);
      chain.wholePct = 97n;

      await requests.reconcile("boot");

      expect(requests.get(FOUND)).toMatchObject({
        amountHuman: "51.54",
        asksFirst: true,
        deposit: { amount: "50000000" },
        status: { kind: "deposit-seen" },
      });
      expect(requests.get(FOUND)?.handoff).toEqual(askingHandoff(FOUND, FIXTURE_NOW));
      expect(startFundings()).toEqual([
        {
          api: "startFunding",
          payload: { sessionId: "dot-assethub:1/1", ...askingHandoff(FOUND, FIXTURE_NOW) },
        },
      ]);
    });

    it("a found deposit the buyer asked back stays, its account unread, until that account is read empty", async () => {
      const requests = useRequestsStore();
      let now = FIXTURE_NOW;
      setRequestsClock(() => now);
      await settleWithFind(requests);
      chain.wholePct = 97n;
      await requests.reconcile("boot");
      await writeJobs({ "dot-assethub:1/1": waitingJob(FOUND, FIXTURE_NOW) });
      await requests.reconcile("refresh");
      // The worker stops the wait for the buyer.
      await writeJobs({
        "dot-assethub:1/1": {
          ...waitingJob(FOUND, FIXTURE_NOW),
          phase: "failed",
          failure: "cancelled",
        },
      });
      expect(await requests.stopJob(FOUND)).toBe(true);

      now = FIXTURE_NOW + DAY;
      chain.batches.length = 0;
      await requests.reconcile("visible");

      expect(requests.get(FOUND)).toMatchObject({ status: { kind: "failed", recoverable: true } });
      expect(chain.batches[0]).toEqual(["stable"]);
      expect(requests.get(requestRefOf("dot-assethub", 1, 2))).toBeUndefined();

      // Trying again reads the account: the buyer moved the money out. The cent an earlier
      // top-up left there in another token does not count.
      chain.stray = { asset: "USDT", amount: 12_000n };
      expect(await requests.retry(FOUND)).toBe(false);
      expect(requests.get(FOUND)).toMatchObject({
        status: { kind: "expired" },
        depositTakenBackAt: now,
      });
      await requests.reconcile("refresh");
      expect(requests.get(FOUND)).toBeUndefined();
    });

    it("a found deposit left waiting past its deposit window is deleted, and asked again the next day", async () => {
      const requests = useRequestsStore();
      let now = FIXTURE_NOW;
      setRequestsClock(() => now);
      await settleWithFind(requests);
      chain.wholePct = 97n;
      await requests.reconcile("boot");
      await writeJobs({
        "dot-assethub:1/1": {
          ...waitingJob(FOUND, FIXTURE_NOW),
          phase: "failed",
          failure: "expired",
        },
      });

      now = FIXTURE_NOW + DAY;
      await requests.reconcile("visible");

      const SECOND = requestRefOf("dot-assethub", 1, 2);
      expect(requests.get(FOUND)).toBeUndefined();
      expect(requests.get(SECOND)).toMatchObject({ asksFirst: true, amountHuman: "51.54" });
      expect(startFundings().at(-1)?.payload).toEqual({
        sessionId: "dot-assethub:1/2",
        ...askingHandoff(SECOND, now),
      });
    });

    it("a find read again while its found deposit is open becomes nothing more", async () => {
      const requests = useRequestsStore();
      await settleWithFind(requests);
      // The other account's holding cannot be valued, so the day is not stamped.
      chain.holdings.set(`${USDT}:stable`, 50_000_000n);
      chain.unvalued.add("stable");

      await requests.reconcile("boot");
      expect(await host.read(FOUND_CHECK_KEY)).toBeNull();
      expect(requests.get(FOUND)).toMatchObject({ rev: 0, status: { kind: "deposit-seen" } });
      await writeJobs({ "dot-assethub:1/1": takenJob(FOUND, FIXTURE_NOW) });

      chain.batches.length = 0;
      await requests.reconcile("visible");

      // The account with a found deposit open is not read at all.
      expect(chain.batches[0]).toEqual(["stable"]);
      expect(requests.get(FOUND)).toMatchObject({ rev: 0, status: { kind: "deposit-seen" } });
      expect(requests.get(requestRefOf("dot-assethub", 1, 2))).toBeUndefined();
      expect(startFundings()).toHaveLength(1);
    });

    it("a later find on the account takes the next round, with claim ids of its own", async () => {
      const requests = useRequestsStore();
      let now = FIXTURE_NOW;
      setRequestsClock(() => now);
      await settleWithFind(requests);
      await requests.reconcile("boot");
      // The worker converts and claims the first found deposit.
      await writeJobs({
        "dot-assethub:1/1": {
          ...stoppedJob(FOUND, FIXTURE_NOW),
          phase: "done",
          done: true,
          claim: { phase: "claimed", amount: "50000000", at: FIXTURE_NOW, attempts: 1 },
        } as WorkerJobRecord,
      });
      await requests.reconcile("refresh");
      expect(requests.get(FOUND)?.status.kind).toBe("settled");

      now = FIXTURE_NOW + DAY;
      await requests.reconcile("visible");

      const SECOND = requestRefOf("dot-assethub", 1, 2);
      expect(requests.get(SECOND)?.handoff).toEqual(foundHandoff(SECOND, now));
      expect(startFundings().at(-1)?.payload).toMatchObject({
        sessionId: "dot-assethub:1/2",
        claimIdOffset: 2_000_000,
      });
    });

    it("a found deposit that ended with nothing sent is deleted, and found again under a new round", async () => {
      const requests = useRequestsStore();
      let now = FIXTURE_NOW;
      setRequestsClock(() => now);
      await settleWithFind(requests);
      await requests.reconcile("boot");
      await writeJobs({ "dot-assethub:1/1": stoppedJob(FOUND, FIXTURE_NOW) });

      await requests.reconcile("refresh");

      expect(requests.get(FOUND)).toBeUndefined();
      expect(await host.read(requestKey(FOUND))).toBeNull();
      expect(await storedIndex()).not.toContainEqual(FOUND);
      // Its job stays with the worker, and is not taken for a request the app lost.
      await requests.reconcile("refresh");
      expect(requests.get(FOUND)).toBeUndefined();

      now = FIXTURE_NOW + DAY;
      await requests.reconcile("visible");

      const SECOND = requestRefOf("dot-assethub", 1, 2);
      expect(requests.get(FOUND)).toBeUndefined();
      expect(requests.get(SECOND)).toMatchObject({ status: { kind: "deposit-seen" } });
      expect(startFundings().at(-1)?.payload).toMatchObject({ sessionId: "dot-assethub:1/2" });
    });

    it("a found deposit that failed after its conversion was sent stays", async () => {
      const requests = useRequestsStore();
      await settleWithFind(requests);
      await requests.reconcile("boot");
      await writeJobs({
        "dot-assethub:1/1": {
          ...stoppedJob(FOUND, FIXTURE_NOW),
          conversion: { preparedAt: FIXTURE_NOW },
        } as WorkerJobRecord,
      });

      await requests.reconcile("refresh");
      await requests.reconcile("refresh");

      expect(requests.get(FOUND)).toMatchObject({
        status: { kind: "failed", recoverable: true },
        conversionPreparedAt: FIXTURE_NOW,
      });
      expect(await storedIndex()).toContainEqual(FOUND);
    });

    it("a found deposit on screen is handed to the worker all the same, and not deleted there", async () => {
      const requests = useRequestsStore();
      await settleWithFind(requests);
      await requests.reconcile("boot");
      expect(startFundings()).toHaveLength(1);

      // The worker still has no job for it: the hand-off is sent again, on screen as off.
      requests.setForeground(FOUND);
      await requests.reconcile("refresh");
      expect(startFundings()).toHaveLength(2);

      await writeJobs({ "dot-assethub:1/1": stoppedJob(FOUND, FIXTURE_NOW) });
      await requests.reconcile("refresh");
      expect(requests.get(FOUND)?.status.kind).toBe("failed");

      requests.leave();
      await requests.reconcile("refresh");
      expect(requests.get(FOUND)).toBeUndefined();
    });
  });

  it("the deposit watch reports best and finalized reads, and ends once the deposit is final", async () => {
    const requests = useRequestsStore();
    await requests.create(CARD_REF, {
      ...migrated(cardRecord),
      handoff: AWAITING_HANDOFF,
    });
    requests.setForeground(CARD_REF);
    await nextTick();
    await settled();
    expect(watchers()).toEqual([{ key: "meld-card:3", unsubscribed: false }]);
    const watcher = chain.watchers[0]!;
    const read = async (free: bigint, finality: "best" | "finalized") => {
      watcher.onValue(free, finality);
      await settled();
      await nextTick();
    };

    // An empty burner: the record only witnessed the reading, and the watch goes on.
    await read(0n, "best");
    expect(requests.get(CARD_REF)).toMatchObject({
      rev: 0,
      status: { kind: "awaiting-deposit" },
      witnesses: { chain: { best: { burnerNative: "0", at: FIXTURE_NOW } } },
    });

    // The coins show in a best block: the app is the early witness, provisionally, and the watch
    // goes on until they are final. The same balance again is not observed.
    await read(5_000_000_000n, "best");
    await read(5_000_000_000n, "best");
    await read(0n, "finalized");
    expect(requests.get(CARD_REF)).toMatchObject({
      rev: 1,
      status: { kind: "deposit-seen", at: FIXTURE_NOW, assurance: "provisional", via: "chain" },
      observedAt: { "on-burner": FIXTURE_NOW },
      witnesses: {
        chain: {
          best: { burnerNative: "5000000000", at: FIXTURE_NOW },
          finalized: { burnerNative: "0", at: FIXTURE_NOW },
        },
      },
    });
    expect(watcher.unsubscribed).toBe(false);

    // The coins are final: the sighting is firmed up and the watch ends.
    await read(5_000_000_000n, "finalized");
    expect(requests.get(CARD_REF)).toMatchObject({
      rev: 2,
      status: { kind: "deposit-seen", assurance: "finalized" },
      observedAt: { "on-burner": FIXTURE_NOW, "final-on-burner": FIXTURE_NOW },
    });
    expect(watcher.unsubscribed).toBe(true);

    // A late emission after the stop changes nothing, and nothing re-subscribes.
    await read(7_000_000_000n, "best");
    expect(requests.get(CARD_REF)).toMatchObject({
      rev: 2,
      witnesses: { chain: { best: { burnerNative: "5000000000", at: FIXTURE_NOW } } },
    });
    expect(watchers()).toEqual([{ key: "meld-card:3", unsubscribed: true }]);
    expect(chain.probes).toEqual([]);
    // A hand-off from before tiers were recorded is a pool one: the burner is read in the native.
    expect(watcher.tier).toBe("pool");
  });

  it("the deposit watch follows a deposit the provider saw, and ends with the request", async () => {
    const requests = useRequestsStore();
    await requests.create(CARD_REF, {
      ...migrated(cardRecord),
      handoff: AWAITING_HANDOFF,
      status: { kind: "deposit-seen", at: FIXTURE_NOW, assurance: "provisional", via: "core" },
    });
    requests.setForeground(CARD_REF);
    await nextTick();
    await settled();
    const watcher = chain.watchers[0]!;

    watcher.onValue(5_000_000_000n, "best");
    await settled();
    expect(requests.get(CARD_REF)).toMatchObject({
      status: { kind: "deposit-seen", via: "core" },
      observedAt: { "on-burner": FIXTURE_NOW },
    });
    expect(watcher.unsubscribed).toBe(false);

    await requests.observe(CARD_REF, {
      source: "core",
      at: FIXTURE_NOW,
      state: {
        phase: "failed",
        sourceId: "meld-card",
        failure: {
          kind: "deposit-rejected",
          step: "deposit",
          message: "declined",
          recoverable: false,
        },
      },
    });
    await nextTick();
    expect(requests.get(CARD_REF)?.status.kind).toBe("failed");
    expect(watcher.unsubscribed).toBe(true);
  });

  it("the deposit watch follows a top-up whose worker holds its deposit for the price", async () => {
    const requests = useRequestsStore();
    await requests.create(CARD_REF, {
      ...migrated(cardRecord),
      handoff: AWAITING_HANDOFF,
      status: { kind: "converting", at: FIXTURE_NOW, step: "swap" },
      witnesses: {
        worker: {
          known: true,
          phase: "swap",
          done: false,
          fundsSeenAt: FIXTURE_NOW,
          priceWaitSince: FIXTURE_NOW,
          lastTickAt: FIXTURE_NOW,
          at: FIXTURE_NOW,
        },
      },
    });
    requests.setForeground(CARD_REF);
    await nextTick();
    await settled();

    chain.watchers[0]!.onValue(5_000_000_000n, "best");
    await settled();
    expect(requests.get(CARD_REF)).toMatchObject({
      status: { kind: "converting", at: FIXTURE_NOW, step: "swap" },
      witnesses: { chain: { best: { burnerNative: "5000000000" } } },
    });
  });

  it("the deposit watch reads the burner in the tier the record froze at quote time", async () => {
    const requests = useRequestsStore();
    await requests.create(CARD_REF, {
      ...migrated(cardRecord),
      handoff: { ...AWAITING_HANDOFF, tier: "psm", external: "USDT", feeRate: 5_000 },
    });
    requests.setForeground(CARD_REF);
    await nextTick();
    await settled();
    expect(chain.watchers.map(({ key, tier }) => ({ key, tier }))).toEqual([
      { key: "meld-card:3", tier: "psm" },
    ]);
  });

  it("the deposit watch pauses while hidden and stops when the request leaves the screen", async () => {
    const requests = useRequestsStore();
    await requests.create(CARD_REF, {
      ...migrated(cardRecord),
      handoff: AWAITING_HANDOFF,
    });
    requests.setForeground(CARD_REF);
    await nextTick();
    await settled();
    expect(watchers()).toEqual([{ key: "meld-card:3", unsubscribed: false }]);

    // Hidden: the subscription is let go. Visible again: a new one.
    requests.pausePolls();
    expect(watchers()).toEqual([{ key: "meld-card:3", unsubscribed: true }]);
    requests.resumePolls();
    await settled();
    expect(watchers()).toEqual([
      { key: "meld-card:3", unsubscribed: true },
      { key: "meld-card:3", unsubscribed: false },
    ]);

    // The request leaves the screen: the subscription ends and no other takes its place.
    requests.leave();
    await nextTick();
    await settled();
    expect(watchers()).toEqual([
      { key: "meld-card:3", unsubscribed: true },
      { key: "meld-card:3", unsubscribed: true },
    ]);
    expect(console.warn).not.toHaveBeenCalled();

    // Back on screen, the chain client fails the subscription: one warning, and the watch is let
    // go until it is tried again.
    requests.setForeground(CARD_REF);
    await nextTick();
    await settled();
    expect(chain.watchers).toHaveLength(3);
    chain.watchers[2]!.onError(new Error("asset hub unreachable"));
    expect(chain.watchers[2]!.unsubscribed).toBe(true);
    expect(console.warn).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalledWith(
      "[requests] deposit watch for meld-card#3 failed: asset hub unreachable",
    );
    await settled();
    expect(chain.watchers).toHaveLength(3);
    expect(requests.get(CARD_REF)).toMatchObject({
      rev: 0,
      status: { kind: "awaiting-deposit" },
    });
  });

  it("return from background re-subscribes the deposit watch after the chain clients are evicted", async () => {
    let now = FIXTURE_NOW;
    setRequestsClock(() => now);
    const requests = useRequestsStore();
    await requests.create(CARD_REF, {
      ...migrated(cardRecord),
      handoff: AWAITING_HANDOFF,
    });
    requests.setForeground(CARD_REF);
    await nextTick();
    await settled();
    expect(watchers()).toEqual([{ key: "meld-card:3", unsubscribed: false }]);
    const doc = fakeDocument();
    const detach = requests.attachLifecycle({ document: doc, window: fakeWindow() });

    // A real background stint: the old clients go before the watch subscribes again, so the new
    // subscription lands on a fresh client.
    hide(doc);
    now += HIDDEN_RESET_MS + 1_000;
    show(doc);
    await until(() => chain.watchers.length === 2);
    await until(() => !requests.reconcilingNow);

    expect(watchers()).toEqual([
      { key: "meld-card:3", unsubscribed: true },
      { key: "meld-card:3", unsubscribed: false },
    ]);
    expect(evictChains).toHaveBeenCalledTimes(1);
    expect(log).toEqual(["subscribe", "evict", "subscribe"]);
    detach();
  });

  describe("a deposit watch that failed", () => {
    const CARD4_REF = requestRefOf("meld-card", 4);
    const turn = () => new Promise((resolve) => realSetTimeout(resolve, 0));

    /** The card request on screen with its watch live, the timers fake from here on. */
    async function watched() {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
      const requests = useRequestsStore();
      await requests.create(CARD_REF, { ...migrated(cardRecord), handoff: AWAITING_HANDOFF });
      requests.setForeground(CARD_REF);
      await nextTick();
      await until(() => chain.watchers.length === 1);
      return requests;
    }
    /** The live subscription fails. */
    const fail = () => chain.watchers.at(-1)!.onError(new Error("asset hub unreachable"));
    /** Moves the clock on by `ms` and lets what it started run. */
    async function wait(ms: number) {
      await vi.advanceTimersByTimeAsync(ms);
      for (let i = 0; i < 20; i++) await turn();
    }

    it("is tried again after 2 s while its request stays on screen", async () => {
      await watched();
      fail();
      expect(chain.watchers[0]!.unsubscribed).toBe(true);
      await wait(DEPOSIT_WATCH_RETRY_MS - 1);
      expect(chain.watchers).toHaveLength(1);
      await wait(1);
      expect(watchers()).toEqual([
        { key: "meld-card:3", unsubscribed: true },
        { key: "meld-card:3", unsubscribed: false },
      ]);
      expect(log).toEqual(["subscribe", "subscribe"]);
    });

    it("is tried again the same way when the subscribe itself fails", async () => {
      chain.subscribeError = new Error("asset hub unreachable");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
      const requests = useRequestsStore();
      await requests.create(CARD_REF, { ...migrated(cardRecord), handoff: AWAITING_HANDOFF });
      requests.setForeground(CARD_REF);
      await nextTick();
      await until(() => vi.mocked(console.warn).mock.calls.length === 1);
      expect(chain.watchers).toHaveLength(0);
      chain.subscribeError = null;
      await wait(DEPOSIT_WATCH_RETRY_MS);
      expect(watchers()).toEqual([{ key: "meld-card:3", unsubscribed: false }]);
    });

    it("leaves the shared client alone when the subscribe keeps failing before the client", async () => {
      chain.subscribeError = new Error("host entropy refused");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
      const requests = useRequestsStore();
      await requests.create(CARD_REF, { ...migrated(cardRecord), handoff: AWAITING_HANDOFF });
      requests.setForeground(CARD_REF);
      await nextTick();
      await until(() => vi.mocked(console.warn).mock.calls.length === 1);
      for (const ms of [2_000, 4_000, 8_000]) await wait(ms);
      expect(console.warn).toHaveBeenCalledTimes(4);
      expect(log).toEqual([]);
      chain.subscribeError = null;
      await wait(16_000);
      expect(log).toEqual(["subscribe"]);
    });

    it("waits twice as long after each failure in a row, 30 s at most, and 2 s again after a reading", async () => {
      await watched();
      const MAX = DEPOSIT_WATCH_RETRY_MAX_MS;
      const waits = [2_000, 4_000, 8_000, 16_000, MAX, MAX];
      for (const [i, ms] of waits.entries()) {
        fail();
        await wait(ms - 1);
        expect(chain.watchers).toHaveLength(i + 1);
        await wait(1);
        expect(chain.watchers).toHaveLength(i + 2);
      }
      chain.watchers.at(-1)!.onValue(0n, "best");
      fail();
      await wait(DEPOSIT_WATCH_RETRY_MS);
      expect(chain.watchers).toHaveLength(waits.length + 2);
    });

    it("dials a fresh Asset Hub client before each try from the second failure in a row", async () => {
      await watched();
      for (const ms of [2_000, 4_000, 8_000]) {
        fail();
        await wait(ms);
      }
      expect(log).toEqual([
        "subscribe",
        "subscribe",
        "evict asset-hub",
        "subscribe",
        "evict asset-hub",
        "subscribe",
      ]);
    });

    it("starts another request on screen from its own count", async () => {
      const requests = await watched();
      await requests.create(CARD4_REF, {
        ...migrated({ ...cardRecord, tradeN: 4 }),
        handoff: AWAITING_HANDOFF,
      });
      // Two failures on the first: its next try, due in 4 s, would dial a fresh client.
      fail();
      await wait(DEPOSIT_WATCH_RETRY_MS);
      fail();
      requests.setForeground(CARD4_REF);
      await nextTick();
      await until(() => chain.watchers.length === 3);
      await wait(60_000);
      expect(chain.watchers.map(({ key }) => key)).toEqual([
        "meld-card:3",
        "meld-card:3",
        "meld-card:4",
      ]);
      expect(log).not.toContain("evict asset-hub");
      // Its own first failure waits 2 s and keeps the client.
      fail();
      await wait(DEPOSIT_WATCH_RETRY_MS);
      expect(chain.watchers.map(({ key }) => key)).toEqual([
        "meld-card:3",
        "meld-card:3",
        "meld-card:4",
        "meld-card:4",
      ]);
      expect(log).not.toContain("evict asset-hub");
    });

    it("leaves no try pending once the request leaves the screen, its deposit is final, or the watch starts again", async () => {
      // Each case after two failures, so a try left pending would show as a fresh client.
      const twice = async () => {
        const requests = await watched();
        fail();
        await wait(DEPOSIT_WATCH_RETRY_MS);
        fail();
        return requests;
      };

      const left = await twice();
      left.leave();
      await wait(60_000);
      expect(log).not.toContain("evict asset-hub");

      setActivePinia(createPinia());
      chain.watchers.length = 0;
      const final = await twice();
      await final.observe(CARD_REF, {
        source: "chain",
        at: FIXTURE_NOW,
        burnerNative: "5000000000",
        finality: "finalized",
        via: "probe",
      });
      await nextTick();
      await wait(60_000);
      expect(log).not.toContain("evict asset-hub");
      final.leave();

      // Started again while its try is pending: that start is the try.
      setActivePinia(createPinia());
      chain.watchers.length = 0;
      const resumed = await twice();
      resumed.resumePolls();
      await until(() => chain.watchers.length === 3);
      await wait(60_000);
      expect(chain.watchers).toHaveLength(3);
      expect(log).not.toContain("evict asset-hub");
    });

    it("drops a try another request came on screen during, before it dials a fresh client", async () => {
      const requests = await watched();
      await requests.create(CARD4_REF, {
        ...migrated({ ...cardRecord, tradeN: 4 }),
        handoff: AWAITING_HANDOFF,
      });
      fail();
      await wait(DEPOSIT_WATCH_RETRY_MS);
      fail();
      // The try comes due and starts loading the client module; the other request opens meanwhile.
      vi.advanceTimersByTime(2 * DEPOSIT_WATCH_RETRY_MS);
      requests.setForeground(CARD4_REF);
      await nextTick();
      await until(() => chain.watchers.length === 3);
      await wait(0);
      expect(log).toEqual(["subscribe", "subscribe", "subscribe"]);
      expect(chain.watchers.map(({ key }) => key)).toEqual([
        "meld-card:3",
        "meld-card:3",
        "meld-card:4",
      ]);
    });

    it("leaves no try pending while the page is hidden", async () => {
      const requests = await watched();
      fail();
      await wait(DEPOSIT_WATCH_RETRY_MS);
      fail();
      requests.pausePolls();
      await wait(10 * MINUTE);
      expect(log).toEqual(["subscribe", "subscribe"]);
    });

    it("drops a try the request left the screen during, before it dials a fresh client", async () => {
      const requests = await watched();
      fail();
      await wait(DEPOSIT_WATCH_RETRY_MS);
      fail();
      // The try comes due and starts loading the client module; the request leaves meanwhile.
      vi.advanceTimersByTime(2 * DEPOSIT_WATCH_RETRY_MS);
      requests.leave();
      await wait(0);
      expect(log).toEqual(["subscribe", "subscribe"]);
    });

    it("clears the pending timer itself when the request leaves the screen", async () => {
      const timersAfterLeaving = async (failures: number) => {
        setActivePinia(createPinia());
        chain.watchers.length = 0;
        const requests = await watched();
        for (let i = 0; i < failures; i++) fail();
        requests.leave();
        await requests.flush();
        const count = vi.getTimerCount();
        requests.stopJobPoll();
        vi.useRealTimers();
        return count;
      };
      expect(await timersAfterLeaving(1)).toBe(await timersAfterLeaving(0));
    });

    it("leaves no try pending after a return from the background", async () => {
      let now = FIXTURE_NOW;
      setRequestsClock(() => now);
      const requests = await watched();
      fail();
      await wait(DEPOSIT_WATCH_RETRY_MS);
      fail();
      const doc = fakeDocument();
      const detach = requests.attachLifecycle({ document: doc, window: fakeWindow() });
      hide(doc);
      now += HIDDEN_RESET_MS + 1_000;
      show(doc);
      await until(() => chain.watchers.length === 3);
      await until(() => !requests.reconcilingNow);
      await wait(60_000);
      expect(log).toEqual(["subscribe", "subscribe", "evict", "subscribe"]);
      detach();
    });
  });
});
