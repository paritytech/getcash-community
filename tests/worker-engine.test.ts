// The worker funding engine, offline: chain and pipeline seams are scripted, records and
// derivation are real.

import { afterEach, describe, expect, it, vi } from "vitest";
import { deriveKeypair, deriveKeypairWithSecret, toSchnorrkelSecret } from "@getsome/ephemeral";
import {
  DEFAULT_SLIPPAGE_PCT,
  DIRECT_SLIPPAGE_PCT,
  FundingHeldError,
  FundingPriceError,
  FundingShortfallError,
} from "@getsome/funding";
import { DEFAULT_WITHDRAW_SLIPPAGE_PCT } from "@getsome/withdraw";
import { PaymentTopUpErr, PaymentTopUpStatusErr } from "@novasamatech/host-api";
import { topUpIdFor } from "../worker/src/topup-id.js";

/** A status subscription the engine opened; the test plays the host through it. */
type Watch = {
  id: Uint8Array;
  onStatus: (status: unknown) => void;
  onInterrupt: (error: unknown) => void;
  stopped: boolean;
};

const mocks = vi.hoisted(() => ({
  deriveEntropy: vi.fn(),
  getHostProvider: vi.fn(),
  registerTopUp: vi.fn(),
  watches: [] as Watch[],
  stored: new Map<string, unknown>(),
  storageDown: false,
  holdWrites: false,
  heldWrites: [] as Array<() => void>,
  tickOnce: vi.fn(),
  tickRecovery: vi.fn(),
  discoverPool: vi.fn(),
  chooseRoute: vi.fn(),
  recoveryMinimums: vi.fn(),
  findRecoveryDeposit: vi.fn(),
  discoverPools: vi.fn(),
  chooseCashTransfer: vi.fn(),
  settlementBalance: vi.fn(),
  readDeposit: vi.fn(),
  tip: { best: 0, finalized: 0 },
}));

// The worker's host adapter is the seam to mock; the SDK behind it never loads here.
vi.mock("../worker/src/host.js", () => ({
  deriveEntropy: mocks.deriveEntropy,
  getHostProvider: mocks.getHostProvider,
  registerTopUp: mocks.registerTopUp,
  followTopUpStatus: (
    id: Uint8Array,
    onStatus: Watch["onStatus"],
    onInterrupt: Watch["onInterrupt"],
  ) => {
    const watch: Watch = { id, onStatus, onInterrupt, stopped: false };
    mocks.watches.push(watch);
    return () => {
      watch.stopped = true;
    };
  },
  getHostLocalStorage: async () => ({
    readJSON: async (key: string) => {
      if (mocks.storageDown) throw new Error("storage down");
      return mocks.stored.get(key) ?? null;
    },
    writeJSON: async (key: string, value: unknown) => {
      if (mocks.storageDown) throw new Error("storage down");
      // Snapshot at the call, as the bridge does; a held write lands when the test releases it.
      const snapshot = JSON.parse(JSON.stringify(value));
      if (mocks.holdWrites) await new Promise<void>((land) => mocks.heldWrites.push(land));
      mocks.stored.set(key, snapshot);
    },
  }),
}));

vi.mock("@getsome/funding", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  tickOnce: mocks.tickOnce,
  tickRecovery: mocks.tickRecovery,
  discoverPool: mocks.discoverPool,
  chooseRoute: mocks.chooseRoute,
  recoveryMinimums: mocks.recoveryMinimums,
  findRecoveryDeposit: mocks.findRecoveryDeposit,
  discoverPools: mocks.discoverPools,
  chooseCashTransfer: mocks.chooseCashTransfer,
  readDeposit: mocks.readDeposit,
}));

vi.mock("@getsome/people", () => ({
  CASH_LOCATION: { fake: "cash" },
  CASH_SETTLEMENT: { kind: "foreign", id: "cash" },
  createPeopleChainPort: () => ({ settlementBalance: mocks.settlementBalance }),
}));

/** A 32-byte hash of one repeated byte. */
const hash32 = (fill: number) => `0x${fill.toString(16).padStart(2, "0").repeat(32)}`;
const ASSET_HUB_GENESIS = hash32(0x11);
const PEOPLE_GENESIS = hash32(0x22);
const BEST_BLOCK = hash32(0x33);
const OTHER_GENESIS = hash32(0x44);
const SWAP_TX = hash32(0x55);
const FINALIZED_BLOCK = hash32(0x66);

vi.mock("polkadot-api", async (importOriginal) => ({
  // Partial mock: the ephemeral package needs AccountId and getPolkadotSigner from here.
  ...(await importOriginal<object>()),
  // The fake provider carries its genesis through to connectChain's check.
  createClient: (provider: { genesis: string }) => ({
    getChainSpecData: async () => ({ genesisHash: provider.genesis }),
    getBestBlocks: async () => [
      { hash: BEST_BLOCK, number: mocks.tip.best },
      { hash: FINALIZED_BLOCK, number: mocks.tip.finalized },
    ],
    getTypedApi: () => ({ fake: "asset-hub-api" }),
    destroy: () => {},
  }),
}));

const SEED = new Uint8Array(32).fill(9);
const BURNER = deriveKeypair(SEED);
const SETTLE = 20_000_000n;
const HOUR = 3_600_000;

const HANDOFF = {
  sessionId: "s-1",
  label: "onramp:eph:dot-assethub:7",
  burnerAddress: BURNER.address,
  settleAmount: SETTLE.toString(),
  underlyingAssetId: 50_000_413,
  peopleParaId: 1004,
  assetHubGenesis: ASSET_HUB_GENESIS,
  peopleGenesis: PEOPLE_GENESIS,
};

type Engine = typeof import("../worker/src/engine.js");
type StoredJob = { [key: string]: any };

/** Fresh engine module (module-scope caches reset), same persistent "host storage". The old
 *  instance's subscriptions go with it. */
async function freshEngine(): Promise<Engine> {
  vi.resetModules();
  for (const watch of mocks.watches) watch.stopped = true;
  return await import("../worker/src/engine.js");
}

const storedJob = (sessionId = "s-1"): StoredJob =>
  (mocks.stored.get("getsome.funding.jobs") as { [id: string]: StoredJob })[sessionId];

const outcome = (step: string) => ({ step, balances: {}, submitted: false });

type Tick = (
  input: unknown,
  state: { fundsSeenAt: number | null; nonceAtSubmit: number | null },
) => Promise<unknown>;

/** A tick past the first sight of funds whose gate holds `depositAh` short of the target. */
const heldAtGate =
  (depositAh: bigint): Tick =>
  async (_input, state) => {
    state.fundsSeenAt ??= Date.now();
    return { ...outcome("await-native"), balances: { depositAh } };
  };

/** A tick whose gate passed and whose swap step threw `error`. */
const failedAtSwap =
  (error: Error): Tick =>
  async (_input, state) => {
    state.fundsSeenAt ??= Date.now();
    throw error;
  };

const PRICE_SHORT = new FundingPriceError("pool quote 9 is below the target 10");
const FAULT = new Error("dry run failed");

/** A tick whose gate holds a deposit short before the pipeline ever took it. */
const shortOnArrival: Tick = async () => ({
  ...outcome("await-native"),
  balances: { depositAh: 5n },
});

/** A swap found short of the price while an earlier submit is still owed its answer. */
const shortWithSubmitOwed: Tick = async (input, state) => {
  state.nonceAtSubmit = 7;
  return failedAtSwap(PRICE_SHORT)(input, state);
};

const toHex = (bytes: Uint8Array) =>
  `0x${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
const BURNER_ID = toHex(BURNER.publicKey);

const claimed = (finalized: boolean) => ({ type: "claimed", finalized });

const partially = (actualClaimed: bigint) => ({ type: "claimedPartially", actualClaimed });

const openWatches = () => mocks.watches.filter((watch) => !watch.stopped);

/** The one subscription the engine holds open. */
function openWatch(): Watch {
  const open = openWatches();
  expect(open).toHaveLength(1);
  return open[0]!;
}

/** The host pushes `status` on the open subscription. */
const pushStatus = (status: unknown) => openWatch().onStatus(status);

/** The host drops the open subscription with `error`; nothing more arrives on it. */
function interruptWatch(error: unknown) {
  const watch = openWatch();
  watch.stopped = true;
  watch.onInterrupt(error);
}

/** Waits for the engine's own save, made outside any pass, to land in storage. */
const saved = (check: () => void) => vi.waitFor(check, { interval: 10 });

/** A macrotask turn, so every microtask queued so far has run. Real timers only. */
const turn = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** A landed job whose first attempt the host has registered; the status is still to come. */
async function engineWithRegisteredClaim(): Promise<Engine> {
  const engine = await engineWithLandedJob();
  mocks.settlementBalance.mockResolvedValueOnce(SETTLE);
  mocks.registerTopUp.mockResolvedValue(undefined);
  await engine.tickAllFunding();
  expect(storedJob().claim).toMatchObject({ phase: "claiming", attempt: 0 });
  return engine;
}

const sessionStatus = (engine: Engine) =>
  engine.fundingStatus(JSON.stringify({ sessionId: "s-1" }));

function armSeams() {
  // Reset first: a leftover mockImplementationOnce from an earlier test must not leak.
  mocks.deriveEntropy.mockReset();
  mocks.getHostProvider.mockReset();
  mocks.discoverPools.mockReset();
  mocks.tickOnce.mockReset();
  mocks.tickRecovery.mockReset();
  mocks.discoverPool.mockReset();
  mocks.discoverPool.mockResolvedValue({ native: "N", underlying: "U" });
  mocks.chooseRoute.mockReset();
  mocks.chooseRoute.mockImplementation(async (_api: unknown, query: { deposit: string }) => ({
    tier: "pool",
    external: query.deposit,
  }));
  mocks.recoveryMinimums.mockReset();
  mocks.findRecoveryDeposit.mockReset();
  mocks.findRecoveryDeposit.mockResolvedValue(null);
  mocks.chooseCashTransfer.mockReset();
  mocks.registerTopUp.mockReset();
  mocks.settlementBalance.mockReset();
  mocks.readDeposit.mockReset();
  mocks.readDeposit.mockResolvedValue(0n);
  mocks.tip = { best: 0, finalized: 0 };
  mocks.deriveEntropy.mockResolvedValue({ ok: true, value: SEED });
  mocks.getHostProvider.mockImplementation(async (genesis: string) => ({ genesis }));
  mocks.discoverPools.mockImplementation(async (_api: unknown, ids: number[]) =>
    ids.map(() => ({ native: "N", underlying: "U" })),
  );
  mocks.chooseCashTransfer.mockResolvedValue("teleport");
  mocks.watches.length = 0;
  mocks.stored.clear();
  mocks.storageDown = false;
  mocks.holdWrites = false;
  mocks.heldWrites.length = 0;
}

/** A started job whose funding leg is done on the first tick; only the claim is left. */
async function engineWithLandedJob(): Promise<Engine> {
  const engine = await freshEngine();
  await engine.startFunding(JSON.stringify(HANDOFF));
  mocks.tickOnce.mockResolvedValueOnce(outcome("done"));
  return engine;
}

/** Fail the job from outside the pipeline, keeping whatever latches it holds. */
async function cancelled(engine: Engine): Promise<void> {
  await engine.cancelFunding(JSON.stringify({ sessionId: "s-1" }));
  expect(storedJob()).toMatchObject({ phase: "failed", failure: "cancelled" });
}

/** The deposit window ends the job on the next pass. Fake timers only. */
async function windowEnded(engine: Engine): Promise<void> {
  vi.advanceTimersByTime(86_400_000 + 1);
  await engine.tickAllFunding();
  expect(storedJob()).toMatchObject({ phase: "failed", failure: "expired" });
}

afterEach(() => {
  vi.useRealTimers();
});

describe("worker funding engine", () => {
  it("records a handoff durably, idempotently, and refuses a malformed one", async () => {
    armSeams();
    const engine = await freshEngine();
    const first = await engine.startFunding(JSON.stringify(HANDOFF));
    expect(first).toMatchObject({ sessionId: "s-1", phase: "starting", done: false });
    // Idempotent: a relaunch re-sending the handoff must not reset a live job.
    const again = await engine.startFunding(JSON.stringify({ ...HANDOFF, settleAmount: "990000" }));
    expect(again.settleAmount).toBe(SETTLE.toString());
    // Durable: the record is in product storage, not module memory.
    expect(storedJob()).toMatchObject({ v: 2, label: HANDOFF.label });
    // Refusals are data; the surface receives them as WorkerCallError("invalid", reason).
    const noSession = await engine.startFunding(JSON.stringify({ ...HANDOFF, sessionId: "" }));
    expect(noSession).toMatchObject({ error: "invalid" });
    expect(noSession.reason).toContain("sessionId");
    // Below one coin unit: refused up front.
    const dust = await engine.startFunding(
      JSON.stringify({ ...HANDOFF, sessionId: "s-2", settleAmount: "9999" }),
    );
    expect(dust).toMatchObject({ error: "invalid" });
    expect(dust.reason).toContain("at least");
    // Any six-decimal amount above the unit is accepted.
    const sixDecimals = await engine.startFunding(
      JSON.stringify({ ...HANDOFF, sessionId: "s-3", settleAmount: "1234567" }),
    );
    expect(sixDecimals).toMatchObject({ sessionId: "s-3", phase: "starting" });
  });

  it("takes the default slippage for a hand-off without one, and refuses one above what the page sizes a deposit with", async () => {
    armSeams();
    const engine = await freshEngine();
    await engine.startFunding(JSON.stringify(HANDOFF));
    expect(storedJob().slippagePct).toBe(DEFAULT_SLIPPAGE_PCT);
    const most = Math.max(DEFAULT_SLIPPAGE_PCT, DIRECT_SLIPPAGE_PCT);
    await engine.startFunding(JSON.stringify({ ...HANDOFF, sessionId: "s-2", slippagePct: most }));
    expect(storedJob("s-2").slippagePct).toBe(most);
    const refused = await engine.startFunding(
      JSON.stringify({ ...HANDOFF, sessionId: "s-3", slippagePct: most + 0.01 }),
    );
    expect(refused).toMatchObject({ error: "invalid" });
    expect(refused.reason).toContain("slippagePct");
    expect(storedJob("s-3")).toBeUndefined();
  });

  it("converts through the recorded route, never a fresh decision, and reads a record without one as pool", async () => {
    armSeams();
    const engine = await freshEngine();
    const quotedPsm = { ...HANDOFF, tier: "psm", external: "USDT", feeRate: 5_000 };
    await engine.startFunding(JSON.stringify(quotedPsm));
    expect(storedJob()).toMatchObject({ tier: "psm", external: "USDT", feeRate: 5_000 });

    // The tick converts through the recorded tier: the pipeline is handed the route as recorded,
    // and no pool is looked for on a tier that has none.
    mocks.tickOnce.mockResolvedValue(outcome("swap"));
    await engine.tickAllFunding();
    expect(mocks.tickOnce).toHaveBeenCalledTimes(1);
    expect(mocks.tickOnce.mock.calls[0]![0]).toMatchObject({
      route: { tier: "psm", external: "USDT", feeRate: 5_000 },
      pool: undefined,
      // Every figure the pipeline adds up is on the input, the buffer included.
      settleAmount: SETTLE,
      remoteFeeBuffer: 1_000n,
      keepNativeForFees: expect.any(BigInt),
      slippagePct: expect.any(Number),
    });
    expect(mocks.discoverPools).not.toHaveBeenCalled();
    expect(storedJob().phase).toBe("swap");

    // A restart re-sending the hand-off under another tier changes nothing: the record's stands.
    const revived = await freshEngine();
    await revived.startFunding(JSON.stringify({ ...HANDOFF, tier: "pool" }));
    await revived.tickAllFunding();
    expect(storedJob().tier).toBe("psm");
    expect(mocks.tickOnce).toHaveBeenCalledTimes(2);
    expect(mocks.tickOnce.mock.calls[1]![0]).toMatchObject({ route: { tier: "psm" } });
    expect(mocks.discoverPools).not.toHaveBeenCalled();

    // A record from before routes were recorded is a pool one, which is what it was: the pool is
    // discovered and handed over with the route.
    delete storedJob().tier;
    delete storedJob().external;
    delete storedJob().feeRate;
    const legacy = await freshEngine();
    await legacy.tickAllFunding();
    expect(mocks.tickOnce).toHaveBeenCalledTimes(3);
    expect(mocks.tickOnce.mock.calls[2]![0]).toMatchObject({
      route: { tier: "pool" },
      pool: { native: "N", underlying: "U" },
    });
    expect(mocks.discoverPools).toHaveBeenCalledTimes(1);
    expect(mocks.discoverPools.mock.calls[0]![1]).toEqual([50_000_413]);
    expect(storedJob().phase).toBe("swap");

    // A psm hand-off without the fee the buyer was quoted is refused up front.
    const noFee = await legacy.startFunding(
      JSON.stringify({ ...HANDOFF, sessionId: "s-2", tier: "psm", external: "USDT" }),
    );
    expect(noFee).toMatchObject({ error: "invalid" });
    expect(noFee.reason).toContain("fee rate");
  });

  it("discovers both pools for a pool job fed with a stable, and refuses a stable it does not know", async () => {
    armSeams();
    mocks.discoverPools.mockImplementation(async (_api: unknown, ids: number[]) =>
      ids.map((id) => ({ native: "N", underlying: id === 1337 ? "S" : "U" })),
    );
    const engine = await freshEngine();
    await engine.startFunding(
      JSON.stringify({ ...HANDOFF, tier: "pool", external: "USDC", quotedDeposit: "5300000" }),
    );
    expect(storedJob()).toMatchObject({ tier: "pool", external: "USDC", quotedDeposit: "5300000" });
    mocks.tickOnce.mockResolvedValue(outcome("swap"));
    await engine.tickAllFunding();
    // The CASH pool under the underlying's id and the stable pool under USDC's, in one read.
    expect(mocks.discoverPools.mock.calls.map((call) => call[1])).toEqual([[50_000_413, 1337]]);
    expect(mocks.tickOnce.mock.calls[0]![0]).toMatchObject({
      route: { tier: "pool", external: "USDC" },
      pool: { underlying: "U" },
      stablePool: { underlying: "S" },
      quotedDeposit: 5_300_000n,
    });
    const unknown = await engine.startFunding(
      JSON.stringify({ ...HANDOFF, sessionId: "s-2", tier: "pool", external: "DAI" }),
    );
    expect(unknown).toMatchObject({ error: "invalid" });
    expect(unknown.reason).toContain("deposit asset");
  });

  it("hands a dotUSD job its route and frozen deposit with no pool to find", async () => {
    armSeams();
    const engine = await freshEngine();
    await engine.startFunding(
      JSON.stringify({ ...HANDOFF, tier: "dotusd", quotedDeposit: "5143041" }),
    );
    expect(storedJob()).toMatchObject({ tier: "dotusd", quotedDeposit: "5143041" });
    mocks.tickOnce.mockResolvedValue(outcome("swap"));
    await engine.tickAllFunding();
    expect(mocks.discoverPools).not.toHaveBeenCalled();
    expect(mocks.tickOnce.mock.calls[0]![0]).toMatchObject({
      route: { tier: "dotusd" },
      pool: undefined,
      stablePool: undefined,
      quotedDeposit: 5_143_041n,
    });
  });

  it("holds a job the PSM refused three times, keeps its deposit and counter, and re-arms it with a fresh counter", async () => {
    armSeams();
    const engine = await freshEngine();
    await engine.startFunding(
      JSON.stringify({ ...HANDOFF, tier: "psm", external: "USDT", feeRate: 5_000 }),
    );
    // Two refusals and one paid rejection so far: the tick throws as any transient, and the
    // counters it bumped persist.
    mocks.tickOnce.mockImplementationOnce(async (_input, state) => {
      state.psmRefusals = 2;
      state.rejections = 1;
      state.lastRejection = "InitiateTransfer failed with NotHoldingFees";
      throw new Error("not submitted: Asset Hub rejects the program: Psm.MintingStopped");
    });
    await engine.tickAllFunding();
    expect(storedJob()).toMatchObject({
      phase: "starting",
      state: {
        psmRefusals: 2,
        rejections: 1,
        lastRejection: "InitiateTransfer failed with NotHoldingFees",
      },
      lastError: expect.stringContaining("Psm.MintingStopped"),
    });
    // The next wake restores the counters, and the third refusal is terminal: held, not failed
    // through the pool.
    mocks.tickOnce.mockImplementationOnce(async (_input, state) => {
      expect(state.psmRefusals).toBe(2);
      expect(state.rejections).toBe(1);
      expect(state.lastRejection).toBe("InitiateTransfer failed with NotHoldingFees");
      state.psmRefusals = 3;
      throw new FundingHeldError("Psm.MintingStopped");
    });
    await engine.tickAllFunding();
    expect(storedJob()).toMatchObject({
      phase: "failed",
      failure: "held",
      state: { psmRefusals: 3 },
      lastError: expect.stringContaining("funding held"),
    });
    // A held job is not ticked again on its own.
    await engine.tickAllFunding();
    expect(mocks.tickOnce).toHaveBeenCalledTimes(2);
    // A re-sent hand-off re-arms it with fresh counters, for a ceiling raised since.
    await engine.startFunding(
      JSON.stringify({ ...HANDOFF, tier: "psm", external: "USDT", feeRate: 5_000 }),
    );
    expect(storedJob()).toMatchObject({
      phase: "starting",
      state: { psmRefusals: 0, rejections: 0, lastRejection: null },
    });
    expect(storedJob().failure).toBeUndefined();
  });

  it("refuses a hand-off whose burner is not the one it derives, before and after the record exists", async () => {
    armSeams();
    const engine = await freshEngine();
    const other = deriveKeypair(new Uint8Array(32).fill(3)).address;
    const refused = await engine.startFunding(JSON.stringify({ ...HANDOFF, burnerAddress: other }));
    expect(refused).toMatchObject({ error: "invalid" });
    expect(refused.reason).toContain("burner mismatch");
    expect(mocks.stored.get("getsome.funding.jobs")).toBeUndefined();

    await engine.startFunding(JSON.stringify(HANDOFF));
    const resent = await engine.startFunding(JSON.stringify({ ...HANDOFF, burnerAddress: other }));
    expect(resent).toMatchObject({ error: "invalid" });
    expect(storedJob().burnerAddress).toBe(BURNER.address);
  });

  it("checks a record from before addresses were exchanged against a fresh derivation", async () => {
    armSeams();
    const engine = await freshEngine();
    await engine.startFunding(JSON.stringify(HANDOFF));
    delete storedJob().burnerAddress;
    const legacy = await freshEngine();

    const other = deriveKeypair(new Uint8Array(32).fill(3)).address;
    const refused = await legacy.startFunding(JSON.stringify({ ...HANDOFF, burnerAddress: other }));
    expect(refused).toMatchObject({ error: "invalid" });
    expect(storedJob().burnerAddress).toBeUndefined();

    const accepted = await legacy.startFunding(JSON.stringify(HANDOFF));
    expect(accepted).toMatchObject({ sessionId: "s-1", phase: "starting" });
    expect(storedJob().burnerAddress).toBe(BURNER.address);
  });

  it("retires an unfunded job by the rail's own deposit deadline when the surface passes one", async () => {
    armSeams();
    vi.useFakeTimers();
    const engine = await freshEngine();
    const threeDays = 3 * 86_400_000;
    await engine.startFunding(
      JSON.stringify({ ...HANDOFF, depositExpiresAt: Date.now() + threeDays }),
    );
    mocks.tickOnce.mockResolvedValue(outcome("await-native"));

    vi.advanceTimersByTime(86_400_000 + 1); // past the default window, inside the rail's
    await engine.tickAllFunding();
    expect(storedJob().phase).toBe("await-native");

    vi.advanceTimersByTime(threeDays);
    await engine.tickAllFunding();
    expect(storedJob()).toMatchObject({ phase: "failed", failure: "expired" });
  });

  it("drives a job with the surface's exact burner and persists what the tick learned", async () => {
    armSeams();
    const engine = await freshEngine();
    await engine.startFunding(JSON.stringify(HANDOFF));

    const seenAt = Date.now();
    mocks.tickOnce.mockImplementationOnce(async (_input, state) => {
      state.fundsSeenAt = seenAt;
      return outcome("swap");
    });
    const { ticked, busy } = await engine.tickAllFunding();
    expect({ ticked, busy }).toEqual({ ticked: 1, busy: false });

    const input = mocks.tickOnce.mock.calls[0][0];
    // Identity: re-derived per wake from the label, and its own beneficiary.
    expect(input.address).toBe(BURNER.address);
    expect(input.beneficiaryHex).toBe(
      `0x${Array.from(BURNER.publicKey, (b) => b.toString(16).padStart(2, "0")).join("")}`,
    );
    expect(input.settleAmount).toBe(SETTLE);
    expect(input.signOptions).toEqual({ at: BEST_BLOCK });

    expect(storedJob()).toMatchObject({ phase: "swap", state: { fundsSeenAt: seenAt } });

    // Next wake: the persisted state is what tickOnce receives back.
    mocks.tickOnce.mockImplementationOnce(async (_input, state) => {
      expect(state.fundsSeenAt).toBe(seenAt);
      state.attempts = 1;
      state.xcmSubmitted = true;
      return { ...outcome("await-arrival"), submitted: true };
    });
    await engine.tickAllFunding();
    expect(storedJob()).toMatchObject({
      phase: "await-arrival",
      state: { attempts: 1, xcmSubmitted: true },
    });
  });

  it("persists the submitting marker and the pre-send state before the submit, and the tx after it", async () => {
    armSeams();
    const engine = await freshEngine();
    await engine.startFunding(JSON.stringify(HANDOFF));
    mocks.tickOnce.mockImplementationOnce(async (input, state) => {
      state.attempts = 1;
      state.nonceAtSubmit = 5;
      state.peopleAtXcm = 100n;
      await input.onBeforeSubmit("swap");
      // The marker and the state are durable before a broadcast could leave.
      expect(storedJob().submitting).toMatchObject({ call: "swap" });
      expect(storedJob().state).toMatchObject({
        attempts: 1,
        nonceAtSubmit: 5,
        peopleAtXcm: "100",
      });
      input.onTx({ call: "swap", txHash: SWAP_TX, block: 42 });
      state.nonceAtSubmit = null;
      state.xcmSubmitted = true;
      return { ...outcome("await-arrival"), submitted: true };
    });
    await engine.tickAllFunding();
    expect(storedJob().submitting).toBeUndefined();
    expect(storedJob().txs).toEqual([{ call: "swap", txHash: SWAP_TX, block: 42 }]);
    expect(storedJob().state).toMatchObject({ nonceAtSubmit: null, xcmSubmitted: true });
  });

  it("resumes a job killed mid-send knowing a conversion may be in flight", async () => {
    armSeams();
    const engine = await freshEngine();
    await engine.startFunding(JSON.stringify(HANDOFF));
    mocks.tickOnce.mockImplementationOnce(async (input, state) => {
      state.attempts = 1;
      state.nonceAtSubmit = 5;
      state.peopleAtXcm = 100n;
      state.fundsSeenAt = Date.now();
      await input.onBeforeSubmit("swap");
      throw new Error("funding program submit not in a block after 60s");
    });
    await engine.tickAllFunding();
    expect(storedJob()).toMatchObject({
      submitting: { call: "swap" },
      state: { attempts: 1, nonceAtSubmit: 5, peopleAtXcm: "100", xcmSubmitted: false },
      lastError: expect.stringContaining("not in a block"),
    });

    // A restarted worker hands the tick what it recorded; the tick settles it from the chain.
    const revived = await freshEngine();
    mocks.tickOnce.mockImplementationOnce(async (_input, state) => {
      expect(state).toMatchObject({ attempts: 1, nonceAtSubmit: 5, peopleAtXcm: 100n });
      state.nonceAtSubmit = null;
      state.xcmSubmitted = true;
      return outcome("await-arrival");
    });
    await revived.tickAllFunding();
    expect(storedJob().submitting).toBeUndefined();
    expect(storedJob()).toMatchObject({
      phase: "await-arrival",
      state: { attempts: 1, nonceAtSubmit: null, xcmSubmitted: true },
    });

    // A record from before the field existed is handed to the tick without a submit owed.
    delete storedJob().state.nonceAtSubmit;
    const legacy = await freshEngine();
    mocks.tickOnce.mockImplementationOnce(async (_input, state) => {
      expect(state.nonceAtSubmit).toBeNull();
      return outcome("await-arrival");
    });
    await legacy.tickAllFunding();
    expect(storedJob().state.nonceAtSubmit).toBeNull();
  });

  it("persists the block the conversion was seen in, and restores a record from before it without one", async () => {
    armSeams();
    const engine = await freshEngine();
    await engine.startFunding(JSON.stringify(HANDOFF));
    mocks.tickOnce.mockImplementationOnce(async (_input, state) => {
      state.attempts = 1;
      state.xcmSubmitted = true;
      state.nonceAtSubmit = 5;
      state.inclusionBlock = 1_234;
      return { ...outcome("await-arrival"), submitted: true };
    });
    await engine.tickAllFunding();
    expect(storedJob()).toMatchObject({
      phase: "await-arrival",
      state: { xcmSubmitted: true, nonceAtSubmit: 5, inclusionBlock: 1_234 },
    });

    const revived = await freshEngine();
    mocks.tickOnce.mockImplementationOnce(async (_input, state) => {
      expect(state).toMatchObject({ xcmSubmitted: true, nonceAtSubmit: 5, inclusionBlock: 1_234 });
      return outcome("await-arrival");
    });
    await revived.tickAllFunding();
    expect(storedJob()).toMatchObject({
      phase: "await-arrival",
      state: { nonceAtSubmit: 5, inclusionBlock: 1_234 },
    });

    delete storedJob().state.inclusionBlock;
    const legacy = await freshEngine();
    mocks.tickOnce.mockImplementationOnce(async (_input, state) => {
      expect(state).toMatchObject({ nonceAtSubmit: 5, inclusionBlock: null });
      return outcome("await-arrival");
    });
    await legacy.tickAllFunding();
    expect(storedJob()).toMatchObject({
      phase: "await-arrival",
      state: { nonceAtSubmit: 5, inclusionBlock: null },
    });
  });

  it("follows the deposit from the best block it shows in until the pipeline sees it final", async () => {
    armSeams();
    const engine = await freshEngine();
    await engine.startFunding(JSON.stringify(HANDOFF));
    // [best, finalized, held at the best block, final this tick, finalized and best recorded,
    //  reads so far]
    const ticks: Array<[number, number, bigint, boolean, [number, number] | null, number]> = [
      [100, 98, 0n, false, null, 1],
      [105, 100, 5n, false, [100, 105], 2],
      [107, 103, 5n, false, [103, 107], 2],
      [109, 105, 5n, true, [105, 109], 2],
      [111, 108, 0n, false, [105, 109], 2],
    ];
    for (const [best, finalized, held, final, recorded, reads] of ticks) {
      mocks.tip = { best, finalized };
      mocks.readDeposit.mockResolvedValue(held);
      mocks.tickOnce.mockImplementationOnce(async (_input, state) => {
        if (final) state.fundsSeenAt = Date.now();
        return outcome(state.fundsSeenAt === null ? "await-native" : "swap");
      });
      await engine.tickAllFunding();
      const depositSeen =
        recorded === null
          ? null
          : { block: 105, finalizedAtSeen: 100, finalized: recorded[0], best: recorded[1] };
      expect(storedJob().depositSeen ?? null).toEqual(depositSeen);
      expect((await sessionStatus(engine)).depositSeen).toEqual(depositSeen);
      expect(mocks.readDeposit).toHaveBeenCalledTimes(reads);
    }
    // Read at the tick's anchor, in the asset the route expects.
    expect(mocks.readDeposit).toHaveBeenCalledWith(
      expect.anything(),
      { tier: "pool" },
      BURNER.address,
      BEST_BLOCK,
    );
  });

  it("records the prepare with the submit and the conversion once in a block, and keeps the first prepare on a retry", async () => {
    armSeams();
    vi.useFakeTimers();
    const engine = await freshEngine();
    await engine.startFunding(JSON.stringify(HANDOFF));
    const preparedAt = Date.now();
    mocks.tickOnce.mockImplementationOnce(async (input, state) => {
      state.fundsSeenAt = Date.now();
      input.onConversion({ type: "prepared" });
      await input.onBeforeSubmit("swap");
      expect(storedJob().conversion).toEqual({ preparedAt });
      input.onConversion({ type: "converted", txHash: SWAP_TX, block: 42 });
      state.xcmSubmitted = true;
      return outcome("await-arrival");
    });
    await engine.tickAllFunding();
    expect(storedJob().conversion).toEqual({
      preparedAt,
      converted: { txHash: SWAP_TX, block: 42, at: preparedAt, workedMs: 0 },
    });

    // A block replaced under the conversion: the retry is prepared and converted again.
    vi.advanceTimersByTime(30_000);
    const retryTx = hash32(0x77);
    mocks.tickOnce.mockImplementationOnce(async (input) => {
      input.onConversion({ type: "prepared" });
      await input.onBeforeSubmit("swap");
      expect(storedJob().conversion.preparedAt).toBe(preparedAt);
      input.onConversion({ type: "converted", txHash: retryTx, block: 50 });
      return outcome("await-arrival");
    });
    await engine.tickAllFunding();
    const conversion = {
      preparedAt,
      converted: { txHash: retryTx, block: 50, at: preparedAt + 30_000, workedMs: 30_000 },
    };
    expect(storedJob().conversion).toEqual(conversion);
    expect((await sessionStatus(engine)).conversion).toEqual(conversion);
  });

  it("takes back the deposit's sighting, the conversion and the run's clock when the deposit left the best chain", async () => {
    armSeams();
    vi.useFakeTimers();
    const engine = await freshEngine();
    await engine.startFunding(JSON.stringify(HANDOFF));
    // The deposit in a best block, and the conversion of it in the next.
    mocks.tip = { best: 105, finalized: 100 };
    mocks.readDeposit.mockResolvedValue(5n);
    const preparedAt = Date.now();
    mocks.tickOnce.mockImplementationOnce(async (input, state) => {
      state.fundsSeenAt = Date.now();
      input.onConversion({ type: "prepared" });
      input.onConversion({ type: "converted", txHash: SWAP_TX, block: 106 });
      state.xcmSubmitted = true;
      return outcome("await-arrival");
    });
    await engine.tickAllFunding();
    expect(storedJob().depositSeen).toMatchObject({ block: 105 });
    expect(storedJob().conversion.converted).toMatchObject({ block: 106 });

    // A fork took the deposit with the conversion: the pipeline waits for the deposit again.
    vi.advanceTimersByTime(20_000);
    mocks.tip = { best: 107, finalized: 101 };
    mocks.readDeposit.mockResolvedValue(0n);
    mocks.tickOnce.mockImplementationOnce(async (_input, state) => {
      state.xcmSubmitted = false;
      state.fundsSeenAt = null;
      state.depositLeftAt = Date.now();
      state.emptyReadAt = Date.now();
      state.heldReadAt = preparedAt;
      return outcome("await-native");
    });
    await engine.tickAllFunding();
    const leftAt = preparedAt + 20_000;
    expect(storedJob()).toMatchObject({
      phase: "await-native",
      done: false,
      conversion: { preparedAt },
      // The times it last read the account empty and with money are saved with it.
      state: {
        depositLeftAt: leftAt,
        emptyReadAt: leftAt,
        heldReadAt: preparedAt,
        fundsSeenAt: null,
        workedMs: 0,
      },
    });
    expect(storedJob().depositSeen).toBeUndefined();
    expect(storedJob().conversion.converted).toBeUndefined();
    expect((await sessionStatus(engine)).depositLeftAt).toBe(leftAt);

    // Both read times outlive a tick that reads nothing new.
    mocks.tickOnce.mockImplementationOnce(async () => outcome("await-native"));
    await engine.tickAllFunding();
    expect(storedJob().state).toMatchObject({ emptyReadAt: leftAt, heldReadAt: preparedAt });
  });

  it("waits a day for a deposit that left the best chain from when it left, past the deposit window, then fails it as lost", async () => {
    armSeams();
    vi.useFakeTimers();
    const engine = await freshEngine();
    await engine.startFunding(JSON.stringify(HANDOFF));
    mocks.tickOnce.mockImplementationOnce(async (_input, state) => {
      state.fundsSeenAt = Date.now();
      return outcome("swap");
    });
    await engine.tickAllFunding();

    // Late in the deposit window, the deposit leaves the best chain.
    vi.advanceTimersByTime(23 * HOUR);
    const leftAt = Date.now();
    mocks.tickOnce.mockImplementationOnce(async (_input, state) => {
      state.fundsSeenAt = null;
      state.depositLeftAt = leftAt;
      return outcome("await-native");
    });
    await engine.tickAllFunding();
    mocks.tickOnce.mockResolvedValue(outcome("await-native"));

    // Past the deposit window it is still waited for: it did arrive within it.
    vi.advanceTimersByTime(2 * HOUR);
    await engine.tickAllFunding();
    expect(storedJob().phase).toBe("await-native");

    // A day after it left, it is lost.
    vi.advanceTimersByTime(22 * HOUR + 1);
    await engine.tickAllFunding();
    expect(storedJob()).toMatchObject({ phase: "failed", failure: "deposit-lost" });

    // A late landing re-opens it through the hand-off: the deposit is waited for a day afresh,
    // and the page still reads when it left.
    await engine.startFunding(JSON.stringify(HANDOFF));
    expect(storedJob().state.depositLeftAt).toBe(leftAt);
    vi.advanceTimersByTime(23 * HOUR);
    await engine.tickAllFunding();
    expect(storedJob().phase).toBe("await-native");
    vi.advanceTimersByTime(HOUR + 1);
    await engine.tickAllFunding();
    expect(storedJob()).toMatchObject({ phase: "failed", failure: "deposit-lost" });
  });

  it("takes the conversion back with the done when the tick that found its block discarded fails", async () => {
    armSeams();
    const engine = await freshEngine();
    await engine.startFunding(JSON.stringify(HANDOFF));
    mocks.settlementBalance.mockResolvedValue(SETTLE);
    mocks.registerTopUp.mockResolvedValue(undefined);
    mocks.tickOnce.mockImplementationOnce(async (input, state) => {
      state.fundsSeenAt = Date.now();
      input.onConversion({ type: "prepared" });
      input.onConversion({ type: "converted", txHash: SWAP_TX, block: 42 });
      state.xcmSubmitted = true;
      state.nonceAtSubmit = 0;
      state.inclusionBlock = 42;
      return outcome("done");
    });
    await engine.tickAllFunding();
    expect(storedJob().conversion.converted).toMatchObject({ block: 42 });

    mocks.tickOnce.mockImplementationOnce(async (_input, state) => {
      state.xcmSubmitted = false;
      throw new Error("People read failed");
    });
    await engine.tickAllFunding();
    expect(storedJob().done).toBe(false);
    expect(storedJob().conversion.converted).toBeUndefined();
    expect(storedJob().conversion.preparedAt).toBeDefined();
  });

  it("reads People at the block the tick asks for, and sizes every claim attempt at the best block", async () => {
    armSeams();
    const engine = await freshEngine();
    await engine.startFunding(JSON.stringify(HANDOFF));
    mocks.tickOnce.mockImplementationOnce(async (input) => {
      expect(await input.readUnderlyingOnPeople(BURNER.address, "best")).toBe(SETTLE);
      expect(await input.readUnderlyingOnPeople(BURNER.address, "finalized")).toBe(SETTLE);
      return outcome("done");
    });
    mocks.settlementBalance.mockResolvedValue(SETTLE);
    mocks.registerTopUp.mockResolvedValue(undefined);
    await engine.tickAllFunding();
    expect(storedJob().claim).toMatchObject({ phase: "claiming", attempt: 0 });
    const cash = { kind: "foreign", id: "cash" };
    // The tick's two reads, then the one that sized the claim.
    expect(mocks.settlementBalance.mock.calls).toEqual([
      [BURNER.address, cash, { at: "best" }],
      [BURNER.address, cash, { at: "finalized" }],
      [BURNER.address, cash, { at: "best" }],
    ]);

    // A short verdict sizes the next attempt the same way.
    pushStatus(partially(SETTLE / 2n));
    mocks.settlementBalance.mockResolvedValue(SETTLE / 2n);
    await engine.tickAllFunding();
    expect(storedJob().claim).toMatchObject({ phase: "claiming", attempt: 1 });
    expect(mocks.settlementBalance).toHaveBeenCalledTimes(4);
    expect(mocks.settlementBalance.mock.calls.at(-1)).toEqual([
      BURNER.address,
      cash,
      { at: "best" },
    ]);
  });

  it("keeps ticking a done job until its conversion is final, and takes the done back while the chain discards the block", async () => {
    armSeams();
    const engine = await freshEngine();
    await engine.startFunding(JSON.stringify(HANDOFF));
    // Done at People's best block; the conversion is in a block the chain can still discard.
    mocks.tickOnce.mockImplementationOnce(async (_input, state) => {
      state.xcmSubmitted = true;
      state.nonceAtSubmit = 0;
      state.inclusionBlock = 42;
      return outcome("done");
    });
    mocks.settlementBalance.mockResolvedValue(SETTLE);
    mocks.registerTopUp.mockResolvedValue(undefined);
    await engine.tickAllFunding();
    expect(storedJob()).toMatchObject({ done: true, claim: { phase: "claiming", attempt: 0 } });
    expect(mocks.registerTopUp).toHaveBeenCalledTimes(1);

    // The block was discarded: the conversion goes out again and the job is not done, while the
    // claim stays registered with the host.
    mocks.tickOnce.mockImplementationOnce(async (_input, state) => {
      expect(state).toMatchObject({ xcmSubmitted: true, nonceAtSubmit: 0, inclusionBlock: 42 });
      state.inclusionBlock = 43;
      return { ...outcome("swap"), submitted: true };
    });
    await engine.tickAllFunding();
    expect(mocks.tickOnce).toHaveBeenCalledTimes(2);
    expect(storedJob()).toMatchObject({
      done: false,
      phase: "swap",
      claim: { phase: "claiming", attempt: 0 },
    });

    // Done again on the new arrival, final this time: the claim is followed, not registered twice.
    mocks.tickOnce.mockImplementationOnce(async (_input, state) => {
      state.nonceAtSubmit = null;
      state.inclusionBlock = null;
      return outcome("done");
    });
    await engine.tickAllFunding();
    expect(storedJob()).toMatchObject({
      done: true,
      phase: "done",
      claim: { phase: "claiming", attempt: 0 },
      state: { nonceAtSubmit: null },
    });
    expect(mocks.registerTopUp).toHaveBeenCalledTimes(1);

    // Final: the pipeline is left alone and only the claim is followed.
    await engine.tickAllFunding();
    expect(mocks.tickOnce).toHaveBeenCalledTimes(3);
  });

  it("tells the pipeline once a claim is registered, keeps ticking it on the host's claim in a block, and stops on the claim final", async () => {
    armSeams();
    const engine = await freshEngine();
    await engine.startFunding(JSON.stringify(HANDOFF));
    const registered: Array<boolean | undefined> = [];
    mocks.tickOnce.mockImplementation(async (input, state) => {
      registered.push(input.claimRegistered);
      state.xcmSubmitted = true;
      state.nonceAtSubmit = 0;
      state.inclusionBlock = 42;
      return outcome("done");
    });
    mocks.settlementBalance.mockResolvedValue(SETTLE);
    mocks.registerTopUp.mockResolvedValue(undefined);
    await engine.tickAllFunding();
    await engine.tickAllFunding();
    expect(registered).toEqual([false, true]);
    expect(storedJob()).toMatchObject({ done: true, claim: { phase: "claiming", attempt: 0 } });

    // The block is discarded and the conversion goes out again: done is taken back.
    mocks.tickOnce.mockImplementationOnce(async () => ({ ...outcome("swap"), submitted: true }));
    await engine.tickAllFunding();
    expect(storedJob()).toMatchObject({ done: false, phase: "swap", claim: { phase: "claiming" } });

    // The host claims the new arrival and reports it in a block: the pipeline keeps watching
    // the conversion's block, since the claim's can still go with it.
    pushStatus(claimed(false));
    mocks.tickOnce.mockImplementationOnce(async () => outcome("await-arrival"));
    await engine.tickAllFunding();
    expect(storedJob()).toMatchObject({
      done: false,
      phase: "await-arrival",
      claim: { phase: "claiming", attempt: 0, status: "claimed" },
    });

    // Final: the funding leg is over, whatever the pipeline would say, and it is left alone.
    pushStatus(claimed(true));
    await saved(() => expect(storedJob().claim.phase).toBe("claimed"));
    const ticks = mocks.tickOnce.mock.calls.length;
    expect((await engine.tickAllFunding()).ticked).toBe(1);
    expect(mocks.tickOnce).toHaveBeenCalledTimes(ticks);
    expect(storedJob()).toMatchObject({ done: true, phase: "done", claim: { phase: "claimed" } });
    expect(mocks.registerTopUp).toHaveBeenCalledTimes(1);
    expect((await engine.tickAllFunding()).ticked).toBe(0);
  });

  it("sizes the burner once more when the host settles a claim sized before the conversion went out again", async () => {
    armSeams();
    const engine = await freshEngine();
    await engine.startFunding(JSON.stringify(HANDOFF));
    mocks.tickOnce.mockImplementationOnce(async (_input, state) => {
      state.attempts = 1;
      state.xcmSubmitted = true;
      state.nonceAtSubmit = 0;
      state.inclusionBlock = 42;
      return outcome("done");
    });
    mocks.settlementBalance.mockResolvedValueOnce(SETTLE);
    mocks.registerTopUp.mockResolvedValue(undefined);
    await engine.tickAllFunding();
    expect(storedJob().claim).toMatchObject({ phase: "claiming", attempt: 0, sizedAt: 1 });

    // The block was discarded and the conversion went out again, bringing a little more.
    mocks.tickOnce.mockImplementationOnce(async (_input, state) => {
      state.attempts = 2;
      return { ...outcome("swap"), submitted: true };
    });
    await engine.tickAllFunding();
    mocks.tickOnce.mockImplementationOnce(async (_input, state) => {
      state.nonceAtSubmit = null;
      state.inclusionBlock = null;
      return outcome("done");
    });
    await engine.tickAllFunding();
    expect(storedJob()).toMatchObject({ done: true, claim: { phase: "claiming", attempt: 0 } });
    expect(mocks.registerTopUp).toHaveBeenCalledTimes(1);

    // The host settles the first attempt: the burner is sized again for what the second
    // arrival left, and its whole units are claimed under the next id.
    pushStatus(claimed(true));
    expect((await sessionStatus(engine)).claim).toMatchObject({
      phase: "sizing",
      attempt: 1,
      credited: SETTLE.toString(),
    });
    const left = 30_000n;
    mocks.settlementBalance.mockResolvedValueOnce(left + 1_234n);
    await engine.tickAllFunding();
    expect(mocks.registerTopUp).toHaveBeenLastCalledWith(
      left,
      expect.any(Uint8Array),
      topUpIdFor(BURNER.publicKey, 1),
    );
    expect(storedJob().claim).toMatchObject({ phase: "claiming", attempt: 1, sizedAt: 2 });
    pushStatus(claimed(true));
    await saved(() =>
      expect(storedJob().claim).toMatchObject({
        phase: "claimed",
        amount: (SETTLE + left).toString(),
      }),
    );
    expect((await engine.tickAllFunding()).ticked).toBe(0);
  });

  it("sizes a claim the host has not taken yet once more when the conversion went out again, under the same id", async () => {
    armSeams();
    const engine = await freshEngine();
    await engine.startFunding(JSON.stringify(HANDOFF));
    mocks.tickOnce.mockImplementationOnce(async (_input, state) => {
      state.attempts = 1;
      state.xcmSubmitted = true;
      state.nonceAtSubmit = 0;
      state.inclusionBlock = 42;
      return outcome("done");
    });
    mocks.settlementBalance.mockResolvedValueOnce(SETTLE);
    // The host call fails: the claim is sized and still to be registered.
    mocks.registerTopUp.mockRejectedValueOnce(new Error("host away"));
    await engine.tickAllFunding();
    expect(storedJob().claim).toMatchObject({
      phase: "registering",
      amount: SETTLE.toString(),
      sizedAt: 1,
    });

    // The block was discarded and the conversion went out again, bringing one unit less.
    mocks.tickOnce.mockImplementationOnce(async (_input, state) => {
      state.attempts = 2;
      return { ...outcome("swap"), submitted: true };
    });
    await engine.tickAllFunding();
    const less = SETTLE - 10_000n;
    mocks.settlementBalance.mockResolvedValue(less);
    mocks.registerTopUp.mockResolvedValue(undefined);
    mocks.tickOnce.mockImplementation(async () => outcome("done"));
    await engine.tickAllFunding();
    expect(mocks.registerTopUp).toHaveBeenCalledTimes(2);
    expect(mocks.registerTopUp).toHaveBeenLastCalledWith(
      less,
      expect.any(Uint8Array),
      topUpIdFor(BURNER.publicKey, 0),
    );
    expect(storedJob().claim).toMatchObject({
      phase: "claiming",
      attempt: 0,
      amount: less.toString(),
      sizedAt: 2,
    });
    expect(storedJob().claim).not.toHaveProperty("resizedFrom");
  });

  it("keeps the first sizing when the host already holds it, and claims what the resend left past it under the next id", async () => {
    armSeams();
    const engine = await freshEngine();
    await engine.startFunding(JSON.stringify(HANDOFF));
    mocks.tickOnce.mockImplementationOnce(async (_input, state) => {
      state.attempts = 1;
      state.xcmSubmitted = true;
      state.nonceAtSubmit = 0;
      state.inclusionBlock = 42;
      return outcome("done");
    });
    mocks.settlementBalance.mockResolvedValueOnce(SETTLE);
    // The host took the registration, and the answer was lost on the way back.
    mocks.registerTopUp.mockRejectedValueOnce(new Error("host away"));
    await engine.tickAllFunding();
    expect(storedJob().claim).toMatchObject({ phase: "registering", sizedAt: 1 });

    // The block was discarded and the conversion went out again, bringing a little more.
    mocks.tickOnce.mockImplementationOnce(async (_input, state) => {
      state.attempts = 2;
      return { ...outcome("swap"), submitted: true };
    });
    await engine.tickAllFunding();
    const more = SETTLE + 30_000n;
    mocks.settlementBalance.mockResolvedValueOnce(more);
    mocks.registerTopUp.mockRejectedValueOnce(new PaymentTopUpErr.AlreadyExists());
    mocks.tickOnce.mockImplementation(async () => outcome("done"));
    await engine.tickAllFunding();
    expect(mocks.registerTopUp).toHaveBeenLastCalledWith(
      more,
      expect.any(Uint8Array),
      topUpIdFor(BURNER.publicKey, 0),
    );
    expect(storedJob().claim).toMatchObject({
      phase: "claiming",
      attempt: 0,
      amount: SETTLE.toString(),
      sizedAt: 1,
    });
    expect(storedJob().claim).not.toHaveProperty("resizedFrom");

    // The host settles the first sizing; what the resend brought past it is claimed next.
    pushStatus(claimed(true));
    expect((await sessionStatus(engine)).claim).toMatchObject({
      phase: "sizing",
      attempt: 1,
      credited: SETTLE.toString(),
    });
    mocks.settlementBalance.mockResolvedValueOnce(30_000n);
    mocks.registerTopUp.mockResolvedValue(undefined);
    await engine.tickAllFunding();
    expect(mocks.registerTopUp).toHaveBeenLastCalledWith(
      30_000n,
      expect.any(Uint8Array),
      topUpIdFor(BURNER.publicKey, 1),
    );
    pushStatus(claimed(true));
    await saved(() =>
      expect(storedJob().claim).toMatchObject({ phase: "claimed", amount: more.toString() }),
    );
  });

  it("takes the done back when the tick that found the block discarded fails before it ends", async () => {
    armSeams();
    const engine = await freshEngine();
    await engine.startFunding(JSON.stringify(HANDOFF));
    mocks.tickOnce.mockImplementationOnce(async (_input, state) => {
      state.xcmSubmitted = true;
      state.arrived = true;
      state.nonceAtSubmit = 0;
      state.inclusionBlock = 42;
      return outcome("done");
    });
    mocks.settlementBalance.mockResolvedValueOnce(SETTLE);
    mocks.registerTopUp.mockResolvedValue(undefined);
    await engine.tickAllFunding();
    expect(storedJob()).toMatchObject({ done: true, claim: { phase: "claiming" } });

    // The latch is released, then the quote the resend needs times out.
    mocks.tickOnce.mockImplementationOnce(async (_input, state) => {
      state.xcmSubmitted = false;
      state.arrived = false;
      state.inclusionBlock = null;
      throw new Error("quote timeout");
    });
    await engine.tickAllFunding();
    expect(storedJob()).toMatchObject({
      done: false,
      state: { xcmSubmitted: false, arrived: false, nonceAtSubmit: 0 },
      lastError: expect.stringContaining("quote timeout"),
    });

    // The conversion goes out again on the next tick that completes.
    mocks.tickOnce.mockImplementationOnce(async () => ({ ...outcome("swap"), submitted: true }));
    await engine.tickAllFunding();
    expect(storedJob()).toMatchObject({ done: false, phase: "swap" });
  });

  it("follows a claim the host drives on every tick, Asset Hub answering or not", async () => {
    armSeams();
    const engine = await freshEngine();
    await engine.startFunding(JSON.stringify(HANDOFF));
    mocks.tickOnce.mockImplementationOnce(async (_input, state) => {
      state.xcmSubmitted = true;
      state.nonceAtSubmit = 0;
      state.inclusionBlock = 42;
      return outcome("done");
    });
    mocks.settlementBalance.mockResolvedValue(SETTLE);
    mocks.registerTopUp.mockResolvedValue(undefined);
    await engine.tickAllFunding();
    expect(openWatches()).toHaveLength(1);

    // A restart takes the subscription with it, and Asset Hub does not answer.
    const again = await freshEngine();
    expect(openWatches()).toHaveLength(0);
    mocks.tickOnce.mockRejectedValueOnce(new Error("read timed out"));
    await again.tickAllFunding();
    expect(openWatches()).toHaveLength(1);
    expect(storedJob()).toMatchObject({
      done: true,
      lastError: "read timed out",
      claim: { phase: "claiming", attempt: 0 },
    });
  });

  it("ticks the next job while the first one waits for its CASH", async () => {
    armSeams();
    const engine = await freshEngine();
    await engine.startFunding(JSON.stringify(HANDOFF));
    const second = { ...HANDOFF, sessionId: "s-2", settleAmount: "30000000" };
    await engine.startFunding(JSON.stringify(second));
    mocks.tickOnce.mockImplementation(async (input, state) => {
      if (input.settleAmount === 30_000_000n) return outcome("await-native");
      if (!state.xcmSubmitted) {
        state.xcmSubmitted = true;
        return outcome("await-arrival");
      }
      return outcome("done");
    });
    expect(await engine.tickAllFunding()).toEqual({ ticked: 2, holding: 2, busy: false });
    expect(mocks.tickOnce).toHaveBeenCalledTimes(2);
    expect(storedJob()).toMatchObject({ phase: "await-arrival", state: { xcmSubmitted: true } });
    expect(storedJob("s-2")).toMatchObject({ phase: "await-native" });

    mocks.settlementBalance.mockResolvedValueOnce(0n);
    expect(await engine.tickAllFunding()).toEqual({ ticked: 2, holding: 2, busy: false });
    expect(storedJob()).toMatchObject({ done: true });
    expect(storedJob("s-2")).toMatchObject({ phase: "await-native" });
  });

  it("keeps transient errors retryable, makes shortfall terminal, and survives a restart", async () => {
    armSeams();
    const engine = await freshEngine();
    await engine.startFunding(JSON.stringify(HANDOFF));

    mocks.tickOnce.mockRejectedValueOnce(new Error("rpc blip"));
    await engine.tickAllFunding();
    expect(storedJob()).toMatchObject({ phase: "starting", lastError: "rpc blip" }); // still live

    // Worker restarted: a fresh module instance resumes from storage alone.
    const revived = await freshEngine();
    const funding = await import("@getsome/funding");
    mocks.tickOnce.mockRejectedValueOnce(
      new funding.FundingShortfallError(SETTLE - 5_000n, SETTLE),
    );
    expect((await revived.tickAllFunding()).ticked).toBe(1);
    expect(storedJob()).toMatchObject({ phase: "failed", failure: "shortfall" });
    expect(storedJob().lastError).toContain("shortfall");

    // Terminal: no further driving.
    expect((await revived.tickAllFunding()).ticked).toBe(0);
  });

  it("turns a trapped conversion into a recovery: the trap is recorded, the clock stops, nothing converts again", async () => {
    armSeams();
    const engine = await freshEngine();
    await engine.startFunding(JSON.stringify(HANDOFF));
    const funding = await import("@getsome/funding");
    const key = hash32(0xab);
    const claimerHex = hash32(0x07);
    mocks.tickOnce.mockImplementationOnce(async (_input, state) => {
      state.fundsSeenAt = Date.now();
      state.xcmSubmitted = true;
      state.sentToPeople = SETTLE;
      // The trap is read at People's finalized block while Asset Hub's own finalized head is
      // still the inclusion block: the pre-send record is still set.
      state.nonceAtSubmit = 7;
      state.inclusionBlock = 100;
      state.inclusionHash = hash32(0x11);
      throw new funding.FundingTrappedError(SETTLE, key, claimerHex);
    });
    // The trap holds the worker for the first recovery tick, which sizes the fee.
    expect(await engine.tickAllFunding()).toEqual({ ticked: 1, holding: 1, busy: false });
    expect(storedJob()).toMatchObject({
      phase: "recovering",
      trap: { amount: SETTLE.toString(), key, claimerHex },
    });
    expect(storedJob().state.sentToPeople).toBe(SETTLE.toString());
    // A trap at People's finalized block proves the conversion final: the pre-send record goes,
    // so the job is never read as a conversion still pending once the recovery is done.
    expect(storedJob().state).toMatchObject({
      nonceAtSubmit: null,
      inclusionBlock: null,
      inclusionHash: null,
    });
    // The conversion's time is spent at the trap: the claim after the recovery gets the bound.
    expect(storedJob().state.workedMs).toBe(0);
    expect(storedJob().lastError).toBeUndefined();
    expect(storedJob().failure).toBeUndefined();

    // Still live after a restart, but the conversion is over: the recovery is driven instead of
    // the pipeline, and the run bound does not fail a job whose CASH waits in a trap that never
    // expires. The fee it sizes is kept with what the purse is asked for, rounded to the unit.
    storedJob().state.workedMs = 900_001;
    const revived = await freshEngine();
    const minimums = { PAS: 1_000n, DOTUSD: null, USDT: 2_000n, USDC: null };
    // The native is asked for with headroom; the gate counts a little less.
    const gates = { PAS: 990n, DOTUSD: null, USDT: 2_000n, USDC: null };
    mocks.recoveryMinimums.mockResolvedValue({ minimums, gates, keepNativeForFees: 5n });
    mocks.tickRecovery.mockImplementationOnce(async (_input, state) => {
      state.feeCash = 123_456n;
      return { step: "funding", held: 0n, feeCash: 123_456n };
    });
    // Ticked, but waiting on the buyer alone: nothing moves without them, so the job does not
    // hold the keep-alive.
    expect(await revived.tickAllFunding()).toEqual({ ticked: 1, holding: 0, busy: false });
    expect(mocks.tickOnce).toHaveBeenCalledTimes(1);
    expect(mocks.tickRecovery).toHaveBeenCalledTimes(1);
    // The recovery's ticks are not worked time: the clock stopped at the trap.
    expect(storedJob().state.workedMs).toBe(900_001);
    expect(mocks.tickRecovery.mock.calls[0]![0]).toMatchObject({
      address: BURNER.address,
      claimerHex,
      trap: { amount: SETTLE, key },
    });
    expect(storedJob()).toMatchObject({
      phase: "recovering",
      recovery: { phase: "funding", feeCash: "123456", askCash: "130000", attempts: 0 },
    });
    expect(storedJob().failure).toBeUndefined();

    // Nothing on the burner's Asset Hub account yet: the manual path's figures were priced for
    // the surface, with each stable's route, and no conversion ran.
    expect(storedJob().lastError).toBeUndefined();
    expect(storedJob().recovery.minimums).toMatchObject({
      feeCash: "123456",
      minimums: { PAS: "1000", DOTUSD: null, USDT: "2000", USDC: null },
      gates: { PAS: "990", DOTUSD: null, USDT: "2000", USDC: null },
      keepNativeForFees: "5",
      routes: {
        USDT: { tier: "pool", external: "USDT" },
        USDC: { tier: "pool", external: "USDC" },
      },
    });
    expect(mocks.tickOnce).toHaveBeenCalledTimes(1);
    // The deposit is looked for at the gate's figures, not at the ones shown.
    expect(mocks.findRecoveryDeposit.mock.calls[0]![2]).toEqual([
      { route: { tier: "pool" }, minimum: 990n },
      { route: { tier: "pool", external: "USDT" }, minimum: 2_000n },
    ]);

    // A deposit arrived in the native, but the gate holds it short of what the fee needs: the
    // route is kept, and the conversion waits on the price or on more funds, so the job still
    // waits on the buyer.
    mocks.tickRecovery.mockResolvedValueOnce({ step: "funding", held: 0n, feeCash: 123_456n });
    mocks.findRecoveryDeposit.mockResolvedValueOnce({
      route: { tier: "pool" },
      token: "PAS",
      held: 10_000n,
    });
    mocks.tickOnce.mockResolvedValueOnce(outcome("await-native"));
    expect((await revived.tickAllFunding()).holding).toBe(0);
    // The find is stamped, with the figure the deposit was found at, frozen for its gate.
    expect(storedJob().recovery).toMatchObject({
      phase: "funding",
      route: { tier: "pool" },
      deposit: "await-native",
      depositGate: "990",
    });
    expect(storedJob().recovery.depositFoundAt).toBeTypeOf("number");

    // The price came back: the pipeline converts the deposit for the fee, through the pool, with
    // the figures priced for it, on the route kept from the find. A deposit being converted
    // moves on its own: the job holds the keep-alive again.
    mocks.tickRecovery.mockResolvedValueOnce({ step: "funding", held: 0n, feeCash: 123_456n });
    mocks.tickOnce.mockImplementationOnce(async (input, state) => {
      state.fundsSeenAt = Date.now();
      return { ...outcome("swap"), submitted: true };
    });
    expect((await revived.tickAllFunding()).holding).toBe(1);
    expect(mocks.tickOnce).toHaveBeenCalledTimes(3);
    expect(mocks.tickOnce.mock.calls[2]![0]).toMatchObject({
      route: { tier: "pool" },
      settleAmount: 123_456n,
      remoteFeeBuffer: 1_000n,
      keepNativeForFees: 5n,
      // The gate takes the figure the deposit was found at, as a top-up's quote is frozen.
      quotedDeposit: 990n,
    });
    expect(storedJob().recovery).toMatchObject({
      phase: "funding",
      route: { tier: "pool" },
      deposit: "swap",
      state: { attempts: 0, xcmSubmitted: false },
    });
    // The job's own conversion state is untouched by the recovery deposit's.
    expect(storedJob().state).toMatchObject({
      xcmSubmitted: true,
      sentToPeople: SETTLE.toString(),
    });
    expect(mocks.findRecoveryDeposit).toHaveBeenCalledTimes(2);

    // A conversion that keeps failing to go through stops holding the worker after a while,
    // since a recovery has no run bound of its own: the route stands, and the job waits on the
    // buyer, ticked on the passes the open app asks for. The clock stays ahead from here on.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 11 * 60_000);
    mocks.tickRecovery.mockResolvedValueOnce({ step: "funding", held: 0n, feeCash: 123_456n });
    mocks.tickOnce.mockResolvedValueOnce(outcome("swap"));
    expect((await revived.tickAllFunding()).holding).toBe(0);
    expect(storedJob().recovery).toMatchObject({ route: { tier: "pool" }, deposit: "swap" });

    // The deposit's conversion ends: the step is kept for the surface, the route and the state
    // are let go, so a later funding round looks for a deposit afresh. The fee is on its way to
    // the burner and the claim follows on its own, so the job keeps the keep-alive.
    mocks.tickRecovery.mockResolvedValueOnce({ step: "funding", held: 0n, feeCash: 123_456n });
    mocks.tickOnce.mockResolvedValueOnce(outcome("done"));
    expect((await revived.tickAllFunding()).holding).toBe(1);
    expect(storedJob().recovery).toMatchObject({ phase: "funding", deposit: "done" });
    expect(storedJob().recovery.depositDoneAt).toBeTypeOf("number");
    expect(storedJob().recovery.route).toBeUndefined();
    expect(storedJob().recovery.state).toBeUndefined();

    // A converted deposit whose claim People does not answer stops holding the worker after a
    // while, for the same reason: the job waits on the buyer again.
    vi.setSystemTime(Date.now() + 11 * 60_000);
    mocks.tickRecovery.mockResolvedValueOnce({ step: "funding", held: 0n, feeCash: 123_456n });
    mocks.findRecoveryDeposit.mockResolvedValueOnce(null);
    expect((await revived.tickAllFunding()).holding).toBe(0);
    expect(storedJob().recovery).toMatchObject({ phase: "funding", deposit: "done" });

    // A claim owed an answer keeps the worker awake until the chain answers it.
    mocks.tickRecovery.mockImplementationOnce(async (_input, state) => {
      state.nonceAtClaim = 3;
      state.claimSentAt = Date.now();
      return { step: "claiming", held: 123_456n, feeCash: 123_456n };
    });
    expect((await revived.tickAllFunding()).holding).toBe(1);
    expect(storedJob().recovery).toMatchObject({ phase: "claiming", nonceAtClaim: 3 });

    // The claim was sent and rejected at inclusion: the tick throws with the round moved on and
    // nothing in flight. The record is back to funding at once, not left at the claiming the
    // submit stamped, and the deposit is over too: the next funding round looks for one afresh.
    mocks.tickRecovery.mockImplementationOnce(async (input, state) => {
      await input.onBeforeSubmit?.();
      state.round = 1;
      state.nonceAtClaim = null;
      state.claimSentAt = null;
      throw new Error("claim rejected: UnknownClaim");
    });
    await revived.tickAllFunding();
    expect(storedJob().recovery).toMatchObject({ phase: "funding", round: 1 });
    expect(storedJob().recovery.deposit).toBeUndefined();
    expect(storedJob().lastError).toContain("claim rejected");
    mocks.tickRecovery.mockResolvedValueOnce({ step: "funding", held: 0n, feeCash: 123_456n });
    mocks.findRecoveryDeposit.mockResolvedValueOnce(null);
    await revived.tickAllFunding();
    expect(mocks.findRecoveryDeposit).toHaveBeenCalledTimes(4);

    // The claim lands: the job is done as any other, and the host's claim is registered for the
    // CASH on the burner in the same tick.
    mocks.tickRecovery.mockImplementationOnce(async (_input, state) => {
      state.attempts = 1;
      return { step: "done", held: SETTLE, feeCash: 123_456n };
    });
    mocks.settlementBalance.mockResolvedValue(SETTLE);
    mocks.registerTopUp.mockResolvedValue(undefined);
    expect((await revived.tickAllFunding()).holding).toBe(1);
    expect(storedJob()).toMatchObject({
      phase: "done",
      done: true,
      recovery: { phase: "done", attempts: 1 },
      claim: { phase: "claiming", attempt: 0, amount: SETTLE.toString() },
    });

    // Done, the job follows its claim as any other: the pre-send record went with the trap, so
    // nothing sends it back through the recovery.
    const recoveryTicks = mocks.tickRecovery.mock.calls.length;
    await revived.tickAllFunding();
    expect(mocks.tickRecovery.mock.calls.length).toBe(recoveryTicks);
    expect(storedJob()).toMatchObject({ phase: "done", done: true, claim: { phase: "claiming" } });
  });

  it("fails a sale's way home whose program trapped, instead of starting a recovery no one funds", async () => {
    armSeams();
    const engine = await freshEngine();
    await engine.startFunding(JSON.stringify({ ...HANDOFF, wayHome: true }));
    expect(storedJob().wayHome).toBe(true);
    const funding = await import("@getsome/funding");
    mocks.tickOnce.mockImplementationOnce(async (_input, state) => {
      state.fundsSeenAt = Date.now();
      state.xcmSubmitted = true;
      throw new funding.FundingTrappedError(SETTLE, hash32(0xab), hash32(0x07));
    });
    // Ticked once, holding nothing: the job is over.
    expect(await engine.tickAllFunding()).toEqual({ ticked: 1, holding: 0, busy: false });
    expect(storedJob()).toMatchObject({ phase: "failed", failure: "trapped" });
    // The reason names the trap: the one place that says where the sale's CASH is.
    expect(storedJob().lastError).toContain("People's trap");
    expect(storedJob().lastError).toContain(hash32(0xab));
    // The trap is kept as any other, for a person to find the CASH by.
    expect(storedJob().trap).toMatchObject({
      amount: SETTLE.toString(),
      key: hash32(0xab),
      claimerHex: hash32(0x07),
    });
    expect(storedJob().recovery).toBeUndefined();
    expect(mocks.tickRecovery).not.toHaveBeenCalled();
    // Terminal: nothing drives it again, and a re-sent hand-off is refused rather than re-armed
    // into a recovery.
    expect((await engine.tickAllFunding()).ticked).toBe(0);
    expect(await engine.startFunding(JSON.stringify({ ...HANDOFF, wayHome: true }))).toMatchObject({
      error: "invalid",
    });
    expect(storedJob()).toMatchObject({ phase: "failed", failure: "trapped" });
    expect((await engine.tickAllFunding()).ticked).toBe(0);
    expect(mocks.tickRecovery).not.toHaveBeenCalled();
  });

  it("keeps the manual path's figures when they cannot be priced again, and still looks for a deposit", async () => {
    armSeams();
    const engine = await freshEngine();
    await engine.startFunding(JSON.stringify(HANDOFF));
    const funding = await import("@getsome/funding");
    mocks.tickOnce.mockImplementationOnce(async (_input, state) => {
      state.fundsSeenAt = Date.now();
      state.xcmSubmitted = true;
      state.sentToPeople = SETTLE;
      throw new funding.FundingTrappedError(SETTLE, hash32(0xab), hash32(0x07));
    });
    await engine.tickAllFunding();
    const minimums = { PAS: 1_000n, DOTUSD: null, USDT: null, USDC: null };
    mocks.recoveryMinimums.mockResolvedValueOnce({
      minimums,
      gates: minimums,
      keepNativeForFees: 5n,
    });
    mocks.tickRecovery.mockImplementation(async (_input, state) => {
      state.feeCash = 123_456n;
      return { step: "funding", held: 0n, feeCash: 123_456n };
    });
    await engine.tickAllFunding();
    expect(storedJob().recovery.minimums.minimums).toMatchObject({ PAS: "1000" });

    // The figures went stale and the provider is slow: the old ones stand, the search goes on.
    storedJob().recovery.minimums.at = Date.now() - 11 * 60_000;
    const revived = await freshEngine();
    mocks.recoveryMinimums.mockRejectedValueOnce(new Error("recovery minimums timed out"));
    mocks.findRecoveryDeposit.mockResolvedValueOnce(null);
    await revived.tickAllFunding();
    expect(storedJob().recovery.minimums).toMatchObject({
      minimums: { PAS: "1000" },
      repriceFailedAt: expect.any(Number),
      repriceError: expect.stringContaining("timed out"),
    });
    expect(storedJob().lastError).toBeUndefined();
    expect(mocks.findRecoveryDeposit).toHaveBeenCalledTimes(2);

    // Not priced again every tick while the provider is slow: the next try waits out the TTL.
    mocks.findRecoveryDeposit.mockResolvedValueOnce(null);
    await revived.tickAllFunding();
    expect(mocks.recoveryMinimums).toHaveBeenCalledTimes(2);
    expect(mocks.findRecoveryDeposit).toHaveBeenCalledTimes(3);

    // A fee that moved is priced again at once, backoff or not.
    mocks.tickRecovery.mockImplementation(async (_input, state) => {
      state.feeCash = 200_000n;
      return { step: "funding", held: 0n, feeCash: 200_000n };
    });
    mocks.recoveryMinimums.mockResolvedValueOnce({
      minimums: { PAS: 1_600n, DOTUSD: null, USDT: null, USDC: null },
      gates: { PAS: 1_600n, DOTUSD: null, USDT: null, USDC: null },
      keepNativeForFees: 5n,
    });
    mocks.findRecoveryDeposit.mockResolvedValueOnce(null);
    await revived.tickAllFunding();
    expect(mocks.recoveryMinimums).toHaveBeenCalledTimes(3);
    expect(storedJob().recovery.minimums).toMatchObject({
      feeCash: "200000",
      minimums: { PAS: "1600" },
    });
    expect(storedJob().recovery.minimums.repriceFailedAt).toBeUndefined();
  });

  it("asks for the fee less what the burner holds, carries the round, and ends a deposit's terminal conversion without ending the recovery", async () => {
    armSeams();
    const engine = await freshEngine();
    await engine.startFunding(JSON.stringify(HANDOFF));
    const funding = await import("@getsome/funding");
    mocks.tickOnce.mockImplementationOnce(async (_input, state) => {
      state.fundsSeenAt = Date.now();
      state.xcmSubmitted = true;
      state.sentToPeople = SETTLE;
      throw new funding.FundingTrappedError(SETTLE, hash32(0xab), hash32(0x07));
    });
    await engine.tickAllFunding();

    // The burner already holds part of the fee: only the rest is asked for, in whole units.
    const minimums = { PAS: 1_000n, DOTUSD: null, USDT: null, USDC: null };
    mocks.recoveryMinimums.mockResolvedValue({ minimums, gates: minimums, keepNativeForFees: 5n });
    mocks.tickRecovery.mockImplementationOnce(async (_input, state) => {
      state.feeCash = 123_456n;
      state.held = 100_000n;
      state.round = 1;
      return { step: "funding", held: 100_000n, feeCash: 123_456n };
    });
    await engine.tickAllFunding();
    expect(storedJob().recovery).toMatchObject({
      phase: "funding",
      feeCash: "123456",
      askCash: "30000",
      held: "100000",
      round: 1,
    });

    // A deposit's conversion the chain would not take: the route and its state are let go, what
    // ended it is kept, and the trap stands for the next deposit.
    mocks.tickRecovery.mockResolvedValueOnce({
      step: "funding",
      held: 100_000n,
      feeCash: 123_456n,
    });
    mocks.findRecoveryDeposit.mockResolvedValueOnce({
      route: { tier: "pool" },
      token: "PAS",
      held: 10_000n,
    });
    mocks.tickOnce.mockRejectedValueOnce(new FundingHeldError("paused", "unavailable"));
    await engine.tickAllFunding();
    expect(storedJob()).toMatchObject({ phase: "recovering", recovery: { round: 1 } });
    expect(storedJob().recovery.route).toBeUndefined();
    expect(storedJob().recovery.state).toBeUndefined();
    expect(storedJob().recovery.deposit).toBeUndefined();
    expect(storedJob().recovery.depositError).toMatchObject({
      kind: "held",
      message: expect.stringContaining("funding held"),
      round: 1,
      token: "PAS",
      held: "10000",
    });
    expect(storedJob().lastError).toContain("recovery deposit");
    expect(storedJob().failure).toBeUndefined();

    // The next tick looks for a deposit afresh, and not for the one the chain would not take
    // while its balance stands: the search is told what that deposit held.
    mocks.tickRecovery.mockResolvedValueOnce({
      step: "funding",
      held: 100_000n,
      feeCash: 123_456n,
    });
    mocks.findRecoveryDeposit.mockResolvedValueOnce(null);
    await engine.tickAllFunding();
    expect(mocks.findRecoveryDeposit).toHaveBeenCalledTimes(3);
    expect(mocks.findRecoveryDeposit.mock.calls[2]![3]).toEqual({ PAS: 10_000n });

    // A deposit whose conversion sent it away and fell short is gone: nothing is skipped for it,
    // so a smaller deposit of the same token after it is taken up.
    mocks.tickRecovery.mockResolvedValueOnce({
      step: "funding",
      held: 100_000n,
      feeCash: 123_456n,
    });
    mocks.findRecoveryDeposit.mockResolvedValueOnce({
      route: { tier: "pool" },
      token: "PAS",
      held: 50_000n,
    });
    mocks.tickOnce.mockRejectedValueOnce(new FundingShortfallError(100n, 123_456n));
    await engine.tickAllFunding();
    expect(storedJob().recovery.depositError.message).toContain("funding shortfall");
    expect(storedJob().recovery.depositError.kind).toBe("short");
    expect(storedJob().recovery.depositError.token).toBeUndefined();
    mocks.tickRecovery.mockResolvedValueOnce({
      step: "funding",
      held: 100_000n,
      feeCash: 123_456n,
    });
    mocks.findRecoveryDeposit.mockResolvedValueOnce(null);
    await engine.tickAllFunding();
    expect(mocks.findRecoveryDeposit.mock.calls[4]![3]).toEqual({});
    expect(storedJob().recovery.route).toBeUndefined();
  });

  it("puts a recovered job back on the host's clock: a claim the host never settles times out", async () => {
    armSeams();
    vi.useFakeTimers();
    const engine = await freshEngine();
    await engine.startFunding(JSON.stringify(HANDOFF));
    const funding = await import("@getsome/funding");
    mocks.tickOnce.mockImplementationOnce(async (_input, state) => {
      state.fundsSeenAt = Date.now();
      state.xcmSubmitted = true;
      state.sentToPeople = SETTLE;
      throw new funding.FundingTrappedError(SETTLE, hash32(0xab), hash32(0x07));
    });
    await engine.tickAllFunding();
    mocks.tickRecovery.mockImplementationOnce(async (_input, state) => {
      state.feeCash = 123_456n;
      state.attempts = 1;
      return { step: "done", held: SETTLE, feeCash: 123_456n };
    });
    mocks.settlementBalance.mockResolvedValue(SETTLE);
    mocks.registerTopUp.mockResolvedValue(undefined);
    await engine.tickAllFunding();
    expect(storedJob()).toMatchObject({ phase: "done", claim: { phase: "claiming" } });
    pushStatus({ type: "claiming" });

    // Past the tracking window with no verdict, the job fails as any other would.
    vi.advanceTimersByTime(5_400_000 + 30_000);
    await engine.tickAllFunding();
    expect(storedJob()).toMatchObject({ phase: "failed", failure: "timeout" });
    expect(storedJob().lastError).toContain("has not settled");
  });

  it("records a host that routed the wrong chain as the job's error, and retries next wake", async () => {
    armSeams();
    mocks.getHostProvider.mockImplementation(async () => ({ genesis: OTHER_GENESIS }));
    const engine = await freshEngine();
    await engine.startFunding(JSON.stringify(HANDOFF));
    await engine.tickAllFunding();
    expect(storedJob().lastError).toContain("genesis mismatch");
    expect(storedJob().phase).toBe("starting"); // transient: the next wake tries again
  });

  it("never lets a failed storage read stand in for the job map", async () => {
    armSeams();
    const engine = await freshEngine();
    await engine.startFunding(JSON.stringify(HANDOFF));
    const before = mocks.stored.get("getsome.funding.jobs");

    // A fresh instance whose first read fails must not answer from, or save, an empty map.
    mocks.storageDown = true;
    const revived = await freshEngine();
    await expect(revived.tickAllFunding()).rejects.toThrow("storage down");
    await expect(
      revived.startFunding(JSON.stringify({ ...HANDOFF, sessionId: "s-2" })),
    ).rejects.toThrow("storage down");

    mocks.storageDown = false;
    expect(mocks.stored.get("getsome.funding.jobs")).toEqual(before);
    // Once storage answers, the same instance sees the real records.
    mocks.tickOnce.mockResolvedValueOnce(outcome("await-native"));
    expect((await revived.tickAllFunding()).ticked).toBe(1);
  });

  it("re-arms a failed job on a re-sent handoff, keeping the double-buy latches", async () => {
    armSeams();
    const started = await freshEngine();
    await started.startFunding(JSON.stringify(HANDOFF));
    mocks.tickOnce.mockImplementationOnce(async (_input, state) => {
      state.attempts = 1;
      state.xcmSubmitted = true;
      state.fundsSeenAt = Date.now();
      state.rejections = 2;
      state.lastRejection = "ExchangeAsset #1 failed with NoDeal";
      return { ...outcome("await-arrival"), submitted: true };
    });
    await started.tickAllFunding();
    // A restart over a record that has already used up its worker time.
    storedJob().state.workedMs = 900_001;
    const engine = await freshEngine();
    mocks.tickOnce.mockResolvedValueOnce(outcome("await-arrival"));
    await engine.tickAllFunding();
    expect(storedJob()).toMatchObject({ phase: "failed", failure: "timeout" });
    expect((await engine.tickAllFunding()).ticked).toBe(0);

    // The latches and the attempts survive; the rejection count starts over.
    const rearmed = await engine.startFunding(JSON.stringify(HANDOFF));
    expect(rearmed).toMatchObject({ phase: "starting", done: false });
    expect(storedJob().lastError).toBeUndefined();
    expect(storedJob().failure).toBeUndefined();
    expect(storedJob().state).toMatchObject({
      attempts: 1,
      xcmSubmitted: true,
      fundsSeenAt: null,
      rejections: 0,
      lastRejection: null,
    });

    mocks.tickOnce.mockImplementationOnce(async (_input, state) => {
      expect(state.xcmSubmitted).toBe(true);
      expect(state.rejections).toBe(0);
      return outcome("await-arrival");
    });
    expect((await engine.tickAllFunding()).ticked).toBe(1);
  });

  it("holds a shortfall while the conversion's block can be discarded, fails on it once final, and releases the latches when re-arming so the deficit can be re-bought", async () => {
    armSeams();
    const engine = await freshEngine();
    await engine.startFunding(JSON.stringify(HANDOFF));
    const funding = await import("@getsome/funding");
    const short = () => new funding.FundingShortfallError(SETTLE - 5_000n, SETTLE);
    mocks.tickOnce.mockImplementationOnce(async (_input, state) => {
      state.attempts = 1;
      state.xcmSubmitted = true;
      state.peopleAtXcm = 100n;
      state.nonceAtSubmit = 5;
      state.inclusionBlock = 1_234;
      state.fundsSeenAt = Date.now();
      throw short();
    });
    await engine.tickAllFunding();
    // The block is not final: the verdict waits, and the job keeps ticking.
    expect(storedJob()).toMatchObject({
      phase: "starting",
      lastError: expect.stringContaining("shortfall"),
      state: { xcmSubmitted: true, nonceAtSubmit: 5, inclusionBlock: 1_234 },
    });
    expect(storedJob().failure).toBeUndefined();

    mocks.tickOnce.mockImplementationOnce(async (_input, state) => {
      state.nonceAtSubmit = null;
      state.inclusionBlock = null;
      throw short();
    });
    await engine.tickAllFunding();
    expect(storedJob()).toMatchObject({
      phase: "failed",
      failure: "shortfall",
      state: { xcmSubmitted: true, peopleAtXcm: "100", nonceAtSubmit: null },
    });

    await engine.startFunding(JSON.stringify(HANDOFF));
    expect(storedJob().state).toMatchObject({
      attempts: 0,
      xcmSubmitted: false,
      peopleAtXcm: "0",
      nonceAtSubmit: null,
      inclusionBlock: null,
      fundsSeenAt: null,
    });
    mocks.tickOnce.mockImplementationOnce(async (_input, state) => {
      expect(state.xcmSubmitted).toBe(false);
      return outcome("swap");
    });
    expect((await engine.tickAllFunding()).ticked).toBe(1);
  });

  it("retires a job whose deposit never arrives, and re-arms it on the next hand-off", async () => {
    armSeams();
    vi.useFakeTimers();
    const engine = await freshEngine();
    await engine.startFunding(JSON.stringify(HANDOFF));
    mocks.tickOnce.mockResolvedValue(outcome("await-native"));
    await engine.tickAllFunding();
    expect(storedJob().phase).toBe("await-native");

    vi.advanceTimersByTime(86_400_000 + 1);
    expect((await engine.tickAllFunding()).ticked).toBe(1);
    expect(storedJob()).toMatchObject({ phase: "failed", failure: "expired" });
    // Nothing left to hold the keep-alive for.
    expect((await engine.tickAllFunding()).ticked).toBe(0);

    // A late deposit re-opens the request through the usual hand-off: a fresh window.
    await engine.startFunding(JSON.stringify(HANDOFF));
    expect((await engine.tickAllFunding()).ticked).toBe(1);
    expect(storedJob().phase).toBe("await-native");
  });

  it("amends a job still waiting for its deposit with new terms, and refuses once funds are seen", async () => {
    armSeams();
    const engine = await freshEngine();
    await engine.startFunding(
      JSON.stringify({
        ...HANDOFF,
        tier: "pool",
        external: "USDC",
        quotedDeposit: "10300000",
        exactClaim: true,
      }),
    );
    const amended = await engine.amendFunding(
      JSON.stringify({
        ...HANDOFF,
        settleAmount: "7900000",
        tier: "dotusd",
        quotedDeposit: "8000000",
      }),
    );
    expect(amended.error).toBeUndefined();
    const job = storedJob();
    expect(job).toMatchObject({
      settleAmount: "7900000",
      tier: "dotusd",
      quotedDeposit: "8000000",
    });
    // The old route's stable is gone with it, and the job's identity and its claim's mark are
    // kept.
    expect(job.external).toBeUndefined();
    expect(job).toMatchObject({
      sessionId: "s-1",
      label: HANDOFF.label,
      phase: "starting",
      exactClaim: true,
    });

    // Once the worker has seen funds the job is no longer amended.
    mocks.tickOnce.mockImplementationOnce(async (_input, state) => {
      state.fundsSeenAt = Date.now();
      return outcome("await-native");
    });
    await engine.tickAllFunding();
    const refused = await engine.amendFunding(
      JSON.stringify({ ...HANDOFF, settleAmount: "5000000" }),
    );
    expect(refused).toMatchObject({ error: "invalid" });
    expect(refused.reason).toContain("no longer waiting");
    expect(storedJob().settleAmount).toBe("7900000");

    // Nor is a job that does not exist, or one for another burner.
    expect(
      await engine.amendFunding(JSON.stringify({ ...HANDOFF, sessionId: "s-9" })),
    ).toMatchObject({ error: "invalid" });
  });

  it("refuses to amend a job whose deposit window closed", async () => {
    armSeams();
    const engine = await freshEngine();
    await engine.startFunding(JSON.stringify({ ...HANDOFF, depositExpiresAt: 1 }));
    mocks.tickOnce.mockResolvedValue(outcome("await-native"));
    await engine.tickAllFunding();
    expect(storedJob()).toMatchObject({ phase: "failed", failure: "expired" });
    const expired = await engine.amendFunding(
      JSON.stringify({ ...HANDOFF, settleAmount: "7900000", tier: "dotusd" }),
    );
    expect(expired).toMatchObject({ error: "invalid" });
    expect(storedJob().settleAmount).toBe(HANDOFF.settleAmount);
  });

  it.each<[string, Tick, (engine: Engine) => Promise<void>, boolean]>([
    ["held short at the gate", heldAtGate(5n), async () => {}, true],
    ["found short at the swap", failedAtSwap(PRICE_SHORT), async () => {}, true],
    ["ended by the deposit window", failedAtSwap(PRICE_SHORT), windowEnded, true],
    ["with a submit owed its answer", shortWithSubmitOwed, async () => {}, false],
    ["cancelled", shortOnArrival, cancelled, false],
  ])(
    "amends a job waiting on the pool price unless it sent anything or ended another way: %s",
    async (_name, tick, after, amends) => {
      armSeams();
      vi.useFakeTimers();
      const engine = await freshEngine();
      await engine.startFunding(
        JSON.stringify({ ...HANDOFF, depositExpiresAt: Date.now() + 86_400_000 }),
      );
      mocks.tickOnce.mockImplementation(tick);
      const since = Date.now();
      await engine.tickAllFunding();
      await after(engine);

      const depositExpiresAt = Date.now() + 86_400_000;
      const amended = await engine.amendFunding(
        JSON.stringify({ ...HANDOFF, settleAmount: "9300000", depositExpiresAt }),
      );
      if (!amends) {
        expect(amended).toMatchObject({ error: "invalid" });
        expect(storedJob().settleAmount).toBe(HANDOFF.settleAmount);
        return;
      }
      expect(amended.error).toBeUndefined();
      // A job the window ended runs again under the hand-off's window, not the one that ended it.
      await engine.tickAllFunding();
      const job = storedJob();
      expect(job).toMatchObject({ settleAmount: "9300000", priceWaitSince: since });
      expect(job.failure).toBeUndefined();
      if (after === windowEnded) expect(job.depositExpiresAt).toBe(depositExpiresAt);
    },
  );

  it("cancels a job still waiting for its deposit, and answers known:false for one it never had", async () => {
    armSeams();
    const engine = await freshEngine();
    await engine.startFunding(JSON.stringify(HANDOFF));
    expect(await engine.cancelFunding(JSON.stringify({ sessionId: "s-9" }))).toEqual({
      sessionId: "s-9",
      known: false,
    });
    await cancelled(engine);
    expect((await engine.tickAllFunding()).ticked).toBe(0);
  });

  it("refuses to cancel a job whose funds are in motion", async () => {
    armSeams();
    const engine = await freshEngine();
    await engine.startFunding(JSON.stringify(HANDOFF));
    mocks.tickOnce.mockImplementationOnce(async (_input, state) => {
      state.fundsSeenAt = Date.now();
      return outcome("swap");
    });
    await engine.tickAllFunding();
    const answer = await engine.cancelFunding(JSON.stringify({ sessionId: "s-1" }));
    expect(answer).toMatchObject({ phase: "swap" });
    expect(storedJob().failure).toBeUndefined();
    expect((await engine.tickAllFunding()).ticked).toBe(1);
  });

  it.each<[string, Tick, boolean]>([
    ["found short at the swap", failedAtSwap(PRICE_SHORT), true],
    ["with a submit owed its answer", shortWithSubmitOwed, false],
    ["failed at the swap for another reason", failedAtSwap(FAULT), false],
  ])(
    "cancels a job that saw funds only while it holds them on the pool price with nothing sent: %s",
    async (_name, tick, stops) => {
      armSeams();
      vi.useFakeTimers();
      const engine = await freshEngine();
      await engine.startFunding(JSON.stringify(HANDOFF));
      mocks.tickOnce.mockImplementation(tick);
      const since = Date.now();
      await engine.tickAllFunding();

      const answer = await engine.cancelFunding(JSON.stringify({ sessionId: "s-1" }));
      if (!stops) {
        expect(answer.failure).toBeUndefined();
        expect((await engine.tickAllFunding()).ticked).toBe(1);
        return;
      }
      expect(answer).toMatchObject({
        phase: "failed",
        failure: "cancelled",
        priceWaitSince: since,
      });
      expect((await engine.tickAllFunding()).ticked).toBe(0);
      await engine.startFunding(JSON.stringify(HANDOFF));
      expect(storedJob()).toMatchObject({ phase: "starting", priceWaitSince: since });
      expect(storedJob().failure).toBeUndefined();
    },
  );

  it("keeps a cancel that lands while a tick is reading the chain", async () => {
    armSeams();
    const engine = await freshEngine();
    await engine.startFunding(JSON.stringify(HANDOFF));
    mocks.tickOnce.mockImplementationOnce(async () => {
      await engine.cancelFunding(JSON.stringify({ sessionId: "s-1" }));
      return outcome("await-native");
    });
    await engine.tickAllFunding();
    expect(storedJob()).toMatchObject({ phase: "failed", failure: "cancelled" });
  });

  it("lets a tick submit until a cancel lands on its job, which then keeps its wait on the price", async () => {
    armSeams();
    vi.useFakeTimers();
    const engine = await freshEngine();
    await engine.startFunding(JSON.stringify(HANDOFF));
    mocks.tickOnce.mockImplementationOnce(failedAtSwap(PRICE_SHORT));
    const since = Date.now();
    await engine.tickAllFunding();

    const maySubmit: boolean[] = [];
    mocks.tickOnce.mockImplementationOnce(async (input: { maySubmit: () => boolean }) => {
      maySubmit.push(input.maySubmit());
      await engine.cancelFunding(JSON.stringify({ sessionId: "s-1" }));
      maySubmit.push(input.maySubmit());
      throw new Error("funding program not sent");
    });
    await engine.tickAllFunding();
    expect(maySubmit).toEqual([true, false]);
    expect(storedJob()).toMatchObject({
      phase: "failed",
      failure: "cancelled",
      priceWaitSince: since,
    });
  });

  it("counts only the time the worker was running toward the run bound", async () => {
    // The gap between ticks is capped; a suspended hour counts as one capped gap.
    armSeams();
    vi.useFakeTimers();
    const engine = await freshEngine();
    await engine.startFunding(JSON.stringify(HANDOFF));
    mocks.tickOnce.mockImplementation(async (_input, state) => {
      if (state.fundsSeenAt === null) state.fundsSeenAt = Date.now();
      return outcome("await-arrival");
    });
    await engine.tickAllFunding();
    expect(storedJob().state.workedMs).toBe(0);

    vi.advanceTimersByTime(3_600_000); // suspended for an hour
    await engine.tickAllFunding();
    expect(storedJob().state.workedMs).toBe(30_000); // one capped gap, not an hour
    expect(storedJob().phase).toBe("await-arrival");

    // Running for the whole bound fails the job, after the chain was read.
    const ticks = Math.ceil(900_000 / 30_000);
    for (let i = 0; i < ticks; i += 1) {
      vi.advanceTimersByTime(30_000);
      await engine.tickAllFunding();
    }
    expect(storedJob()).toMatchObject({ phase: "failed", failure: "timeout" });
    expect(mocks.tickOnce).toHaveBeenCalledTimes(ticks + 2);
  });

  it("counts the worker's time on a registered claim apart from the run bound", async () => {
    armSeams();
    vi.useFakeTimers();
    const engine = await engineWithLandedJob();
    mocks.settlementBalance.mockResolvedValue(SETTLE);
    mocks.registerTopUp.mockResolvedValue(undefined);
    await engine.tickAllFunding();
    expect(storedJob()).toMatchObject({ claim: { phase: "claiming", workedMs: 0 } });
    const runClock = storedJob().state.workedMs;

    // A suspended hour counts as one capped gap, then each running gap counts in full.
    for (const gap of [3_600_000, 10_000]) {
      vi.advanceTimersByTime(gap);
      await engine.tickAllFunding();
    }
    expect(storedJob().claim.workedMs).toBe(40_000);
    const status = await sessionStatus(engine);
    expect(status.claim.workedMs).toBe(40_000);
    // The run clock stops once the host owns the claim.
    expect(status.workedMs).toBe(runClock);
  });

  it("reads the chain before judging the bound: a conversion finished while frozen is done", async () => {
    armSeams();
    vi.useFakeTimers();
    const started = await freshEngine();
    await started.startFunding(JSON.stringify(HANDOFF));
    mocks.tickOnce.mockImplementationOnce(async (_input, state) => {
      state.fundsSeenAt = Date.now();
      return outcome("await-arrival");
    });
    await started.tickAllFunding();
    // A restart over a record whose worker time is used up: the tick that finds it done
    // wins over the bound.
    storedJob().state.workedMs = 900_001;
    vi.advanceTimersByTime(7_200_000);
    const engine = await freshEngine();
    mocks.tickOnce.mockResolvedValueOnce(outcome("done"));
    mocks.settlementBalance.mockResolvedValue(SETTLE);
    mocks.registerTopUp.mockResolvedValue(undefined);

    await engine.tickAllFunding();
    expect(storedJob()).toMatchObject({ done: true, claim: { phase: "claiming" } });
    expect(storedJob().failure).toBeUndefined();
    pushStatus(claimed(true));
    await saved(() => expect(storedJob()).toMatchObject({ claim: { phase: "claimed" } }));
    expect((await engine.tickAllFunding()).ticked).toBe(0);
  });

  it.each<[string, object, Tick, boolean]>([
    ["the gate holds the deposit short", {}, heldAtGate(5n), true],
    ["the swap finds the quote under the target", {}, failedAtSwap(PRICE_SHORT), true],
    ["the gate reads an empty account", {}, heldAtGate(0n), false],
    [
      "the gate reads an empty account after a wait on the price",
      {},
      vi.fn(heldAtGate(0n)).mockImplementationOnce(heldAtGate(5n)),
      false,
    ],
    [
      "the gate holds a PSM job's deposit short",
      { tier: "psm", external: "USDT", feeRate: 5_000 },
      heldAtGate(5n),
      false,
    ],
    [
      "a way home's swap finds the quote under the target",
      { wayHome: true },
      failedAtSwap(PRICE_SHORT),
      false,
    ],
    ["the swap fails for another reason", {}, failedAtSwap(FAULT), false],
    [
      "the swap fails for another reason after a wait on the price",
      {},
      vi.fn(failedAtSwap(FAULT)).mockImplementationOnce(failedAtSwap(PRICE_SHORT)),
      false,
    ],
  ])(
    "keeps only a pool job's wait on the price off the run clock: %s",
    async (_name, route, tick, waits) => {
      armSeams();
      vi.useFakeTimers();
      const engine = await freshEngine();
      await engine.startFunding(JSON.stringify({ ...HANDOFF, ...route }));
      mocks.tickOnce.mockImplementation(tick);
      const since = Date.now();
      const ticks = Math.ceil(900_000 / 30_000) + 3;
      for (let i = 0; i < ticks; i += 1) {
        await engine.tickAllFunding();
        vi.advanceTimersByTime(30_000);
      }
      expect(storedJob().priceWaitSince).toBe(waits ? since : undefined);
      expect((await sessionStatus(engine)).priceWaitSince).toBe(waits ? since : null);
      expect(storedJob().failure).toBe(waits ? undefined : "timeout");
      if (waits) expect(storedJob().state.workedMs).toBe(0);
    },
  );

  it("ends a wait on the price with the deposit window, keeps its start through a restart, a re-arm and a fault at the gate, and drops it once the conversion is out", async () => {
    armSeams();
    vi.useFakeTimers();
    const started = await freshEngine();
    await started.startFunding(JSON.stringify(HANDOFF));
    mocks.tickOnce.mockImplementation(failedAtSwap(PRICE_SHORT));
    const since = Date.now();
    await started.tickAllFunding();

    vi.advanceTimersByTime(86_400_000 + 1);
    const engine = await freshEngine();
    await engine.tickAllFunding();
    expect(storedJob()).toMatchObject({ phase: "failed", failure: "expired" });
    expect(storedJob().lastError).toContain("did not buy the target");

    await engine.startFunding(JSON.stringify(HANDOFF));
    mocks.tickOnce.mockRejectedValueOnce(new Error("rpc blip"));
    await engine.tickAllFunding();
    expect(storedJob()).toMatchObject({ lastError: "rpc blip", priceWaitSince: since });

    mocks.tickOnce.mockResolvedValueOnce(outcome("swap"));
    await engine.tickAllFunding();
    expect(storedJob().phase).toBe("swap");
    expect(storedJob().priceWaitSince).toBeUndefined();
  });

  it("registers the landed CASH under the burner's public key and follows the claim over one subscription", async () => {
    armSeams();
    const engine = await engineWithLandedJob();
    // 20.005 CASH on People: the claim floors to the coin unit, dust stays.
    mocks.settlementBalance.mockResolvedValueOnce(SETTLE + 5_000n);
    mocks.registerTopUp.mockResolvedValue(undefined);

    expect((await engine.tickAllFunding()).ticked).toBe(1);

    // The host is handed the burner's secret in schnorrkel's canonical layout.
    const { secretKey } = deriveKeypairWithSecret(SEED);
    expect(mocks.registerTopUp).toHaveBeenCalledExactlyOnceWith(
      SETTLE,
      toSchnorrkelSecret(secretKey),
      BURNER.publicKey,
    );
    expect(storedJob()).toMatchObject({
      done: true,
      claim: {
        phase: "claiming",
        attempt: 0,
        id: BURNER_ID,
        amount: SETTLE.toString(),
        attempts: 1,
      },
    });
    expect(storedJob().claim.registeredAt).toEqual(expect.any(Number));
    // Registered: the attempt's status is followed under its id from the same tick.
    expect(mocks.watches).toHaveLength(1);
    expect(openWatch().id).toEqual(BURNER.publicKey);

    // One read sized the claim; every word the host pushes is on the record, and in storage,
    // without a pass.
    for (const status of [{ type: "detecting" }, { type: "claiming" }, claimed(false)]) {
      pushStatus(status);
      expect((await sessionStatus(engine)).claim).toMatchObject({
        phase: "claiming",
        status: status.type,
      });
      await saved(() =>
        expect(storedJob().claim).toMatchObject({ phase: "claiming", status: status.type }),
      );
    }
    expect(mocks.settlementBalance).toHaveBeenCalledTimes(1);
    // A pass in between keeps the one subscription.
    expect((await engine.tickAllFunding()).ticked).toBe(1);
    expect(mocks.watches).toHaveLength(1);

    // The final word settles the job and closes the subscription.
    pushStatus(claimed(true));
    expect((await sessionStatus(engine)).claim).toMatchObject({
      phase: "claimed",
      amount: SETTLE.toString(),
    });
    expect(openWatches()).toHaveLength(0);
    await saved(() => expect(storedJob().claim.phase).toBe("claimed"));
    expect((await engine.tickAllFunding()).ticked).toBe(0);
  });

  it("claims a key sent home whole under ids past the ones it was paid under, held to the quote", async () => {
    armSeams();
    const engine = await freshEngine();
    const OFFSET = 1_000_000;
    // Refused up front: an offset the id's counter cannot hold, and a floor further under the
    // quote than a withdrawal's own slippage.
    for (const bad of [{ claimIdOffset: -1 }, { claimIdOffset: 2.5 }, { claimIdOffset: 2 ** 32 }]) {
      const refused = await engine.startFunding(JSON.stringify({ ...HANDOFF, ...bad }));
      expect(refused).toMatchObject({ error: "invalid" });
      expect(refused.reason).toContain("claimIdOffset");
    }
    const tooLow = await engine.startFunding(
      JSON.stringify({ ...HANDOFF, quoteFloorPct: DEFAULT_WITHDRAW_SLIPPAGE_PCT + 0.01 }),
    );
    expect(tooLow.reason).toContain("quoteFloorPct");

    await engine.startFunding(
      JSON.stringify({
        ...HANDOFF,
        settleAmount: "10000",
        claimIdOffset: OFFSET,
        quoteFloorPct: 0.5,
      }),
    );
    expect(storedJob()).toMatchObject({ claimIdOffset: OFFSET, quoteFloorPct: 0.5 });
    mocks.tickOnce.mockResolvedValueOnce(outcome("done"));
    mocks.settlementBalance.mockResolvedValueOnce(SETTLE);
    mocks.registerTopUp.mockResolvedValue(undefined);
    await engine.tickAllFunding();
    expect(mocks.tickOnce.mock.calls[0]![0]).toMatchObject({ quoteFloorPct: 0.5 });
    // Never the key's own public key, which its first payment was registered under.
    const firstId = topUpIdFor(BURNER.publicKey, OFFSET);
    expect(firstId).not.toEqual(BURNER.publicKey);
    expect(mocks.registerTopUp.mock.calls[0]![2]).toEqual(firstId);
    expect(storedJob().claim).toMatchObject({ phase: "claiming", attempt: 0, id: toHex(firstId) });

    // The subscription follows the same id, and a short settle moves on to the next one past it.
    expect(openWatch().id).toEqual(firstId);
    pushStatus(partially(SETTLE / 2n));
    expect((await sessionStatus(engine)).claim).toMatchObject({ phase: "sizing", attempt: 1 });
    mocks.settlementBalance.mockResolvedValueOnce(SETTLE / 2n);
    await engine.tickAllFunding();
    const nextId = topUpIdFor(BURNER.publicKey, OFFSET + 1);
    expect(mocks.registerTopUp.mock.calls[1]![2]).toEqual(nextId);
    expect(openWatch().id).toEqual(nextId);
  });

  it("keeps the registering marker across a failed call and takes AlreadyExists as registered", async () => {
    armSeams();
    vi.useFakeTimers();
    const engine = await engineWithLandedJob();
    mocks.settlementBalance.mockResolvedValue(SETTLE);
    mocks.registerTopUp.mockRejectedValueOnce(new Error("host busy"));

    expect((await engine.tickAllFunding()).ticked).toBe(1);
    let status = await sessionStatus(engine);
    expect(status.claim).toMatchObject({
      phase: "registering",
      id: BURNER_ID,
      amount: SETTLE.toString(),
      attempts: 1,
      error: "host busy",
    });
    expect(status.lastError).toBe("host busy");
    // Nothing is followed until the host has the claim.
    expect(mocks.watches).toHaveLength(0);

    // Inside the retry window nothing is re-called.
    vi.advanceTimersByTime(120_000);
    await engine.tickAllFunding();
    expect(mocks.registerTopUp).toHaveBeenCalledTimes(1);

    // Past the window the host already knows the id: the failed-looking call had registered.
    vi.advanceTimersByTime(61_000);
    mocks.registerTopUp.mockRejectedValueOnce(new PaymentTopUpErr.AlreadyExists());
    expect((await engine.tickAllFunding()).ticked).toBe(1);
    expect(mocks.registerTopUp).toHaveBeenCalledTimes(2);
    status = await sessionStatus(engine);
    expect(status.claim).toMatchObject({ phase: "claiming", attempts: 2 });
    expect(status.claim.error).toBeUndefined();
    expect(mocks.watches).toHaveLength(1);
    // The burner was sized once; the amount is fixed at registration.
    expect(mocks.settlementBalance).toHaveBeenCalledTimes(1);

    pushStatus(claimed(true));
    await saved(() =>
      expect(storedJob().claim).toMatchObject({ phase: "claimed", amount: SETTLE.toString() }),
    );
    expect((await engine.tickAllFunding()).ticked).toBe(0);
  });

  it("fails the job when the host refuses the burner as a top-up source", async () => {
    armSeams();
    const engine = await engineWithLandedJob();
    mocks.settlementBalance.mockResolvedValue(SETTLE);
    mocks.registerTopUp.mockRejectedValueOnce(new PaymentTopUpErr.InvalidSource());

    expect((await engine.tickAllFunding()).ticked).toBe(1);
    expect(storedJob()).toMatchObject({ phase: "failed", failure: "claim", done: true });
    expect(storedJob().claim).toMatchObject({ phase: "registering", attempts: 1 });
    expect((await engine.tickAllFunding()).ticked).toBe(0);
  });

  it("re-registers a claim the host does not know", async () => {
    armSeams();
    const engine = await engineWithLandedJob();
    mocks.settlementBalance.mockResolvedValue(SETTLE);
    mocks.registerTopUp.mockResolvedValue(undefined);
    await engine.tickAllFunding();
    expect(storedJob().claim.phase).toBe("claiming");

    interruptWatch(new PaymentTopUpStatusErr.NotFound());
    await saved(() =>
      expect(storedJob().claim).toMatchObject({ phase: "registering", attempts: 1 }),
    );
    expect(storedJob().lastError).toBeUndefined();

    expect((await engine.tickAllFunding()).ticked).toBe(1);
    expect(mocks.registerTopUp).toHaveBeenCalledTimes(2);
    expect(storedJob().claim).toMatchObject({ phase: "claiming", attempts: 2 });
    expect(mocks.watches).toHaveLength(2);
    expect(openWatch().id).toEqual(BURNER.publicKey);
  });

  it("records a dropped subscription on the job and reopens it on the next pass", async () => {
    armSeams();
    const engine = await engineWithLandedJob();
    mocks.settlementBalance.mockResolvedValue(SETTLE);
    mocks.registerTopUp.mockResolvedValue(undefined);
    await engine.tickAllFunding();

    interruptWatch(new Error("bridge down"));
    await saved(() =>
      expect(storedJob().claim).toMatchObject({ phase: "claiming", error: "bridge down" }),
    );
    expect(storedJob().lastError).toBe("bridge down");
    expect(openWatches()).toHaveLength(0);

    expect((await engine.tickAllFunding()).ticked).toBe(1);
    expect(mocks.watches).toHaveLength(2);
    pushStatus(claimed(true));
    await saved(() => expect(storedJob().claim).toMatchObject({ phase: "claimed" }));
    expect(storedJob().claim.error).toBeUndefined();
  });

  it("reopens the subscription after a restart, and only then", async () => {
    armSeams();
    const engine = await engineWithRegisteredClaim();
    await engine.tickAllFunding();
    expect(mocks.watches).toHaveLength(1);

    // A restarted worker holds none; its first pass opens one, and the host replays into it.
    mocks.getHostProvider.mockClear();
    const revived = await freshEngine();
    expect((await revived.tickAllFunding()).ticked).toBe(1);
    expect(mocks.watches).toHaveLength(2);
    expect(openWatch().id).toEqual(BURNER.publicKey);
    expect(mocks.getHostProvider).not.toHaveBeenCalled();
    pushStatus(claimed(true));
    await saved(() => expect(storedJob().claim.phase).toBe("claimed"));
  });

  it("ignores a word about an attempt that is no longer the live one", async () => {
    armSeams();
    const engine = await engineWithRegisteredClaim();
    const first = openWatch();
    pushStatus(partially(SETTLE / 4n));
    mocks.settlementBalance.mockResolvedValueOnce(SETTLE - SETTLE / 4n);
    await engine.tickAllFunding();
    expect(storedJob().claim).toMatchObject({ phase: "claiming", attempt: 1 });

    first.onStatus(claimed(true));
    first.onInterrupt(new PaymentTopUpStatusErr.NotFound());
    const { claim } = await sessionStatus(engine);
    expect(claim).toMatchObject({ phase: "claiming", attempt: 1 });
    expect(claim.status).toBeUndefined();

    pushStatus(claimed(true));
    await saved(() =>
      expect(storedJob().claim).toMatchObject({ phase: "claimed", amount: SETTLE.toString() }),
    );
  });

  it("claims what a partial top-up left on the burner under a fresh id, and sums the credit", async () => {
    armSeams();
    const engine = await engineWithRegisteredClaim();

    // The short verdict ends the attempt and its subscription; the next attempt is sized.
    pushStatus(partially(SETTLE / 4n));
    expect((await sessionStatus(engine)).claim).toMatchObject({
      phase: "sizing",
      attempt: 1,
      credited: (SETTLE / 4n).toString(),
    });
    expect(openWatches()).toHaveLength(0);

    // The remainder is still on the burner; the next pass registers it under its own id and
    // follows it there.
    const remainder = SETTLE - SETTLE / 4n;
    mocks.settlementBalance.mockResolvedValueOnce(remainder);
    expect((await engine.tickAllFunding()).ticked).toBe(1);
    const { secretKey } = deriveKeypairWithSecret(SEED);
    expect(mocks.registerTopUp).toHaveBeenLastCalledWith(
      remainder,
      toSchnorrkelSecret(secretKey),
      topUpIdFor(BURNER.publicKey, 1),
    );
    expect(storedJob().claim).toMatchObject({
      phase: "claiming",
      attempt: 1,
      id: toHex(topUpIdFor(BURNER.publicKey, 1)),
      amount: remainder.toString(),
    });
    expect(storedJob().phase).toBe("done");
    expect(openWatch().id).toEqual(topUpIdFor(BURNER.publicKey, 1));

    pushStatus(claimed(true));
    await saved(() =>
      expect(storedJob().claim).toMatchObject({
        phase: "claimed",
        amount: SETTLE.toString(),
        credited: SETTLE.toString(),
      }),
    );
    expect(storedJob().claim.partial).toBeUndefined();
    expect((await engine.tickAllFunding()).ticked).toBe(0);
  });

  it("settles on what was credited when the remainder is below the claim unit", async () => {
    armSeams();
    const engine = await engineWithRegisteredClaim();
    const credited = SETTLE - 5_000n;

    pushStatus(partially(credited));
    mocks.settlementBalance.mockResolvedValueOnce(5_000n);
    expect((await engine.tickAllFunding()).ticked).toBe(1);
    expect(mocks.registerTopUp).toHaveBeenCalledTimes(1);
    expect(storedJob().claim).toMatchObject({
      phase: "claimed",
      amount: credited.toString(),
      partial: true,
    });
    expect((await engine.tickAllFunding()).ticked).toBe(0);
  });

  it.each<[string, { held: bigint; credited?: bigint; settleAmount?: bigint }, bigint, bigint]>([
    ["a third of a cent over the target", { held: 10_003_400n }, 10_000_000n, 10_000_000n],
    ["just under two cents over", { held: 10_019_900n }, 10_000_000n, 10_010_000n],
    ["two cents over", { held: 10_020_000n }, 10_020_000n, 10_020_000n],
    ["well over", { held: 10_111_900n }, 10_110_000n, 10_110_000n],
    ["short of the target", { held: 9_987_600n }, 9_980_000n, 9_980_000n],
    [
      "the rest after a part was credited",
      { held: 4_013_400n, credited: 6_000_000n },
      4_000_000n,
      4_010_000n,
    ],
    [
      "what is left once the target was credited",
      { held: 13_400n, credited: 10_000_000n },
      0n,
      10_000n,
    ],
    [
      "a target off the claim unit",
      { held: 10_023_400n, settleAmount: 10_005_000n },
      10_010_000n,
      10_020_000n,
    ],
  ])("sizes a claim with and without the mark: %s", async (_name, landing, marked, plain) => {
    const { claimSize } = await freshEngine();
    const sizing = { credited: 0n, settleAmount: 10_000_000n, ...landing };
    expect(claimSize({ ...sizing, exactClaim: true })).toBe(marked);
    expect(claimSize({ ...sizing, exactClaim: false })).toBe(plain);
  });

  it("claims a marked job's target, and ends claimed in full when only the rest is left on the burner", async () => {
    armSeams();
    const engine = await freshEngine();
    await engine.startFunding(JSON.stringify({ ...HANDOFF, exactClaim: true }));
    mocks.tickOnce.mockImplementationOnce(async (_input, state) => {
      state.attempts = 1;
      state.nonceAtSubmit = 0;
      return outcome("done");
    });
    const rest = 13_400n;
    mocks.settlementBalance.mockResolvedValueOnce(SETTLE + rest);
    mocks.registerTopUp.mockResolvedValue(undefined);
    await engine.tickAllFunding();
    expect(mocks.registerTopUp).toHaveBeenCalledExactlyOnceWith(
      SETTLE,
      expect.any(Uint8Array),
      BURNER.publicKey,
    );
    expect(storedJob()).toMatchObject({
      exactClaim: true,
      claim: { phase: "claiming", amount: SETTLE.toString() },
    });

    // The conversion went out again before the host settled, so the burner is sized once more:
    // the target is credited and the rest is not a claim.
    mocks.tickOnce.mockImplementationOnce(async (_input, state) => {
      state.attempts = 2;
      state.nonceAtSubmit = null;
      return outcome("done");
    });
    await engine.tickAllFunding();
    pushStatus(claimed(true));
    expect((await sessionStatus(engine)).claim).toMatchObject({ phase: "sizing", attempt: 1 });
    mocks.settlementBalance.mockResolvedValueOnce(rest);
    expect((await engine.tickAllFunding()).ticked).toBe(1);
    expect(mocks.registerTopUp).toHaveBeenCalledTimes(1);
    expect(storedJob()).toMatchObject({
      phase: "done",
      claim: { phase: "claimed", amount: SETTLE.toString(), credited: SETTLE.toString() },
    });
    expect(storedJob().claim.partial).toBeUndefined();
    expect((await engine.tickAllFunding()).ticked).toBe(0);
  });

  it("retries a top-up the host never saw funds for while the burner still holds them", async () => {
    armSeams();
    const engine = await engineWithRegisteredClaim();

    pushStatus({ type: "notClaimed" });
    expect((await sessionStatus(engine)).claim).toMatchObject({
      phase: "sizing",
      attempt: 1,
      credited: "0",
    });

    mocks.settlementBalance.mockResolvedValueOnce(SETTLE);
    expect((await engine.tickAllFunding()).ticked).toBe(1);
    expect(mocks.registerTopUp).toHaveBeenLastCalledWith(
      SETTLE,
      expect.any(Uint8Array),
      topUpIdFor(BURNER.publicKey, 1),
    );
    expect(storedJob().claim).toMatchObject({ phase: "claiming", attempt: 1 });
  });

  it("waits with a claim nothing was credited for while the burner reads empty, until the run's bound, and a re-sent hand-off sizes it again", async () => {
    armSeams();
    vi.useFakeTimers();
    const engine = await engineWithRegisteredClaim();

    // The CASH left People with a discarded block, or the host is wrong: either way, wait.
    pushStatus({ type: "notClaimed" });
    mocks.settlementBalance.mockResolvedValue(0n);
    expect((await engine.tickAllFunding()).ticked).toBe(1);
    expect(storedJob()).toMatchObject({ phase: "done", done: true, claim: { phase: "sizing" } });
    expect(storedJob().failure).toBeUndefined();
    expect(storedJob().claim).toMatchObject({ phase: "sizing", attempt: 1 });

    // The wait is on the run's clock: fifteen minutes of ticks end it.
    expect(storedJob().state.workedMs).toBe(0);
    for (let tick = 0; tick < 30; tick += 1) {
      vi.advanceTimersByTime(30_000);
      expect((await engine.tickAllFunding()).ticked).toBe(1);
    }
    expect(storedJob()).toMatchObject({ phase: "done", state: { workedMs: 900_000 } });
    expect(storedJob().failure).toBeUndefined();
    vi.advanceTimersByTime(30_000);
    expect((await engine.tickAllFunding()).ticked).toBe(1);
    expect(storedJob()).toMatchObject({ phase: "failed", failure: "timeout", done: true });
    expect(storedJob().lastError).toContain("claim exceeded");
    expect((await engine.tickAllFunding()).ticked).toBe(0);

    mocks.settlementBalance.mockReset();
    await engine.startFunding(JSON.stringify(HANDOFF));
    mocks.settlementBalance.mockResolvedValueOnce(SETTLE);
    expect((await engine.tickAllFunding()).ticked).toBe(1);
    expect(storedJob().claim).toMatchObject({
      phase: "claiming",
      attempt: 1,
      id: toHex(topUpIdFor(BURNER.publicKey, 1)),
    });
  });

  it("stops registering after three short attempts and settles on the credit, until re-armed", async () => {
    armSeams();
    const engine = await engineWithRegisteredClaim();
    const slice = SETTLE / 10n;

    for (const attempt of [1, 2]) {
      pushStatus(partially(slice));
      expect((await sessionStatus(engine)).claim).toMatchObject({ phase: "sizing", attempt });
      mocks.settlementBalance.mockResolvedValueOnce(SETTLE - slice * BigInt(attempt));
      await engine.tickAllFunding();
      expect(storedJob().claim).toMatchObject({ phase: "claiming", attempt });
    }
    expect(mocks.registerTopUp).toHaveBeenCalledTimes(3);
    expect(mocks.watches).toHaveLength(3);

    // The third short verdict is the last one acted on by the worker itself.
    pushStatus(partially(slice));
    await saved(() =>
      expect(storedJob().claim).toMatchObject({
        phase: "claimed",
        attempt: 2,
        amount: (slice * 3n).toString(),
        partial: true,
      }),
    );
    expect(openWatches()).toHaveLength(0);
    expect((await engine.tickAllFunding()).ticked).toBe(0);
  });

  it("re-arms a claim that credited nothing in three attempts with a fourth", async () => {
    armSeams();
    const engine = await engineWithRegisteredClaim();

    for (const attempt of [1, 2]) {
      pushStatus({ type: "notClaimed" });
      mocks.settlementBalance.mockResolvedValueOnce(SETTLE);
      await engine.tickAllFunding();
      expect(storedJob().claim).toMatchObject({ phase: "claiming", attempt });
    }
    pushStatus({ type: "notClaimed" });
    await saved(() => expect(storedJob()).toMatchObject({ phase: "failed", failure: "claim" }));
    expect(storedJob().claim).toMatchObject({ phase: "claiming", attempt: 2 });
    // A failed job holds no subscription.
    expect(openWatches()).toHaveLength(0);

    await engine.startFunding(JSON.stringify(HANDOFF));
    expect(storedJob().claim).toMatchObject({ phase: "sizing", attempt: 3 });
    mocks.settlementBalance.mockResolvedValueOnce(SETTLE);
    await engine.tickAllFunding();
    expect(mocks.registerTopUp).toHaveBeenLastCalledWith(
      SETTLE,
      expect.any(Uint8Array),
      topUpIdFor(BURNER.publicKey, 3),
    );
    expect(storedJob().claim).toMatchObject({ phase: "claiming", attempt: 3 });
  });

  it("does not register a claim on an empty read", async () => {
    // Nothing to claim yet; the job waits for a read it can act on.
    armSeams();
    const engine = await engineWithLandedJob();
    mocks.settlementBalance.mockResolvedValueOnce(0n);
    expect((await engine.tickAllFunding()).ticked).toBe(1);
    expect(mocks.registerTopUp).not.toHaveBeenCalled();
    expect(storedJob()).toMatchObject({ done: true });
    expect(storedJob().claim).toBeUndefined();

    mocks.settlementBalance.mockResolvedValue(SETTLE);
    mocks.registerTopUp.mockResolvedValue(undefined);
    expect((await engine.tickAllFunding()).ticked).toBe(1);
    expect(storedJob().claim).toMatchObject({ phase: "claiming", amount: SETTLE.toString() });
  });

  it("gives up registering after the run bound of worker time, and a re-sent hand-off tries again", async () => {
    armSeams();
    vi.useFakeTimers();
    const engine = await engineWithLandedJob();
    mocks.settlementBalance.mockResolvedValue(SETTLE);
    mocks.registerTopUp.mockRejectedValue(new Error("host busy"));

    // Ticks every 30s (each gap counts in full) for the whole bound, retrying every 3 minutes.
    const ticks = Math.ceil(900_000 / 30_000) + 2;
    for (let tick = 0; tick < ticks; tick += 1) {
      await engine.tickAllFunding();
      vi.advanceTimersByTime(30_000);
    }
    expect(mocks.registerTopUp).toHaveBeenCalledTimes(6);
    expect(storedJob()).toMatchObject({ phase: "failed", failure: "timeout", done: true });
    expect(storedJob().lastError).toContain("claim exceeded");
    expect((await engine.tickAllFunding()).ticked).toBe(0);

    // Re-opening the request re-arms the registration: no retry window to wait out.
    mocks.registerTopUp.mockResolvedValue(undefined);
    const rearmed = await engine.startFunding(JSON.stringify(HANDOFF));
    expect(rearmed).toMatchObject({ phase: "done", done: true });
    expect((await engine.tickAllFunding()).ticked).toBe(1);
    expect(storedJob().claim).toMatchObject({ phase: "claiming", attempts: 1 });
  });

  it("stops the worker's clock once the host owns the claim, and fails it only past the tracking window", async () => {
    armSeams();
    vi.useFakeTimers();
    const engine = await engineWithLandedJob();
    mocks.settlementBalance.mockResolvedValue(SETTLE);
    mocks.registerTopUp.mockResolvedValue(undefined);
    await engine.tickAllFunding();
    expect(storedJob().claim.phase).toBe("claiming");
    pushStatus({ type: "claiming" });

    // Well past the run bound the job is still live: the host is claiming, not the worker.
    const ticks = Math.ceil(900_000 / 30_000) + 2;
    for (let tick = 0; tick < ticks; tick += 1) {
      vi.advanceTimersByTime(30_000);
      await engine.tickAllFunding();
    }
    expect(storedJob().phase).toBe("done");
    expect(storedJob().state.workedMs).toBe(0);
    expect(mocks.watches).toHaveLength(1);

    // Ninety minutes after registration with no verdict, the job is failed and let go of,
    // subscription included.
    vi.advanceTimersByTime(5_400_000 - ticks * 30_000);
    await engine.tickAllFunding();
    expect(storedJob().phase).toBe("done");
    vi.advanceTimersByTime(30_000);
    await engine.tickAllFunding();
    expect(storedJob()).toMatchObject({ phase: "failed", failure: "timeout" });
    expect(storedJob().lastError).toContain("has not settled");
    expect(openWatches()).toHaveLength(0);
    expect((await engine.tickAllFunding()).ticked).toBe(0);

    // A re-sent hand-off re-arms the tracking and the subscription; the host's verdict settles
    // the job.
    await engine.startFunding(JSON.stringify(HANDOFF));
    expect((await engine.tickAllFunding()).ticked).toBe(1);
    expect(mocks.watches).toHaveLength(2);
    pushStatus(claimed(true));
    await saved(() =>
      expect(storedJob().claim).toMatchObject({ phase: "claimed", amount: SETTLE.toString() }),
    );
    expect(mocks.registerTopUp).toHaveBeenCalledTimes(1);
  });

  it("connects to no chain while the host has the claim, and to People alone to size one", async () => {
    armSeams();
    vi.useFakeTimers();
    const engine = await engineWithLandedJob();
    mocks.settlementBalance.mockResolvedValue(SETTLE);
    mocks.registerTopUp.mockRejectedValueOnce(new Error("host busy"));
    // The landing tick converts over both chains and sizes over its own People connection.
    await engine.tickAllFunding();
    expect(storedJob().claim.phase).toBe("registering");
    expect(mocks.getHostProvider.mock.calls.map((call) => call[0])).toEqual([
      ASSET_HUB_GENESIS,
      PEOPLE_GENESIS,
    ]);
    mocks.getHostProvider.mockClear();

    // A registration retry needs the host alone.
    vi.advanceTimersByTime(180_001);
    mocks.registerTopUp.mockResolvedValue(undefined);
    await engine.tickAllFunding();
    expect(storedJob().claim.phase).toBe("claiming");
    expect(mocks.getHostProvider).not.toHaveBeenCalled();

    // So does following the claim.
    pushStatus({ type: "claiming" });
    await engine.tickAllFunding();
    expect(mocks.getHostProvider).not.toHaveBeenCalled();
    expect(mocks.settlementBalance).toHaveBeenCalledTimes(1);

    // Sizing the next attempt reads People, and People only.
    pushStatus({ type: "notClaimed" });
    await engine.tickAllFunding();
    expect(storedJob().claim).toMatchObject({ phase: "claiming", attempt: 1 });
    expect(mocks.getHostProvider.mock.calls.map((call) => call[0])).toEqual([PEOPLE_GENESIS]);
  });

  it("keeps a word that lands while the pass is saving the same job", async () => {
    armSeams();
    const engine = await engineWithRegisteredClaim();
    mocks.holdWrites = true;
    const pass = engine.tickAllFunding();
    await vi.waitFor(() => expect(mocks.heldWrites).toHaveLength(1));

    // The pass's write is in flight with a snapshot from before the word arrived.
    pushStatus(claimed(false));
    expect((await sessionStatus(engine)).claim.status).toBe("claimed");
    await turn();
    expect(mocks.heldWrites).toHaveLength(1);

    mocks.heldWrites.shift()!();
    await pass;
    expect(storedJob().claim.status).toBeUndefined();
    await vi.waitFor(() => expect(mocks.heldWrites).toHaveLength(1));
    mocks.heldWrites.shift()!();
    await saved(() => expect(storedJob().claim.status).toBe("claimed"));
  });

  it("loads the job map once, however many callers race for it at boot", async () => {
    armSeams();
    const engine = await freshEngine();
    await Promise.all([
      engine.startFunding(JSON.stringify(HANDOFF)),
      engine.startFunding(JSON.stringify({ ...HANDOFF, sessionId: "s-2" })),
      engine.tickAllFunding(),
    ]);
    const stored = mocks.stored.get("getsome.funding.jobs") as { [id: string]: unknown };
    expect(Object.keys(stored).sort()).toEqual(["s-1", "s-2"]);
  });
});

describe("worker job store", () => {
  it("writes one save at a time, in order, so a later map never lands under an earlier one", async () => {
    armSeams();
    vi.resetModules();
    const { createJobStore } = await import("../worker/src/shared.js");
    const store = createJobStore("jobs", "test");
    const jobs: { [key: string]: number } = await store.load();
    mocks.holdWrites = true;

    jobs.a = 1;
    const first = store.save();
    await vi.waitFor(() => expect(mocks.heldWrites).toHaveLength(1));
    jobs.b = 2;
    const second = store.save();
    await turn();
    // The second write waits for the first to land.
    expect(mocks.heldWrites).toHaveLength(1);

    mocks.heldWrites.shift()!();
    await first;
    expect(mocks.stored.get("jobs")).toEqual({ a: 1 });
    await vi.waitFor(() => expect(mocks.heldWrites).toHaveLength(1));
    mocks.heldWrites.shift()!();
    await second;
    expect(mocks.stored.get("jobs")).toEqual({ a: 1, b: 2 });
  });
});
