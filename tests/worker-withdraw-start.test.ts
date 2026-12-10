// The worker's intake of a withdrawal hand-off: the sale it names is kept on the job as the
// surface froze it, and a hand-off without one, or with a psm route missing its fee rate, is
// refused before anything is stored, as is a direct one that does not say the least its
// destination may receive. The user's switch to the pool changes a held job's exit and that
// minimum, and nothing else. And its clock: a job waiting for PSM room is off it.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deriveKeypairWithSecret } from "@getsome/ephemeral";
import { DEFAULT_WITHDRAW_SLIPPAGE_PCT } from "@getsome/withdraw";

const mocks = vi.hoisted(() => ({ stored: new Map<string, unknown>() }));

vi.mock("../worker/src/host.js", () => ({
  // Every label derives the same key; the test signs nothing.
  deriveEntropy: async () => ({ ok: true, value: new Uint8Array(32).fill(7) }),
  getHostProvider: vi.fn(),
  getHostLocalStorage: async () => ({
    readJSON: async (key: string) => mocks.stored.get(key) ?? null,
    writeJSON: async (key: string, value: unknown) => {
      mocks.stored.set(key, JSON.parse(JSON.stringify(value)));
    },
  }),
}));
vi.mock("../worker/src/providers.js", () => ({ railFor: vi.fn() }));
vi.mock("@polkadot-api/descriptors", () => ({
  paseo_next_v2: { fake: "asset-hub" },
  paseo_people_next: { fake: "people" },
}));
vi.mock("@getsome/people", () => ({ CASH_LOCATION: { fake: "cash" } }));

type StoredJob = Record<string, unknown>;

const WITHDRAW_KEY = "getsome.withdraw.jobs";
const hash32 = (fill: number) => `0x${fill.toString(16).padStart(2, "0").repeat(32)}`;
const toHex = (bytes: Uint8Array) =>
  `0x${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
const KEY = deriveKeypairWithSecret(new Uint8Array(32).fill(7));

/** A direct hand-off as the page sends it, with the sale fields of `sale` on top. */
const handoff = (sale: Record<string, unknown>) => ({
  sessionId: "s-1",
  label: "wd:eph:usdc-assethub:1",
  keyAddress: KEY.address,
  keyPublicKeyHex: toHex(KEY.publicKey),
  amount: "21000000",
  destination: {
    chain: "Asset Hub",
    asset: "USDC",
    address: "15oF4uVJwmo4TdGW7VfQxNLavjCXviqxT9S1MgbjMNHr6Sp5",
  },
  landingHex: hash32(0xaa),
  rail: "direct",
  minLanding: "20000000",
  assetHubGenesis: hash32(0x11),
  peopleGenesis: hash32(0x22),
  peopleParaId: 1004,
  assetHubParaId: 1000,
  poolAccount: "5Pool",
  slippagePct: DEFAULT_WITHDRAW_SLIPPAGE_PCT,
  paymentExpiresAt: Date.now() + 3_600_000,
  ...sale,
});

const storedJobs = () => (mocks.stored.get(WITHDRAW_KEY) ?? {}) as Record<string, StoredJob>;

const NOW = Date.UTC(2026, 9, 7, 12, 0, 0);
/** The engine's bound on a job's worked time. */
const RUN_TIMEOUT_MS = 900_000;

/** A PSM-tier job between the swap and the XCM, as stored between wakes, worked to the bound. */
const convertingJob = (sessionId: string, waitingSince: number | null): StoredJob => ({
  ...handoff({ tier: "psm", external: "USDT", feeRate: 5_000 }),
  v: 1,
  sessionId,
  phase: "convert",
  landed: false,
  done: false,
  createdAt: NOW - 60_000,
  armedAt: NOW - 60_000,
  lastTickAt: NOW - 10_000,
  state: {
    attempts: 1,
    rejections: 0,
    submitted: false,
    destinationBefore: null,
    expectedLanding: null,
    fundsSeenAt: NOW - 60_000,
    psmRefusals: 0,
    waitingSince,
    workedMs: RUN_TIMEOUT_MS,
  },
  leg: { handoff: null, paid: false, reading: null },
  txs: [],
});

async function freshEngine() {
  vi.resetModules();
  return await import("../worker/src/withdraw-engine.js");
}

describe("the worker's intake of a withdrawal", () => {
  beforeEach(() => {
    mocks.stored.clear();
  });

  it("keeps the sale the hand-off names, as the surface froze it", async () => {
    const engine = await freshEngine();
    const answer = await engine.startWithdraw(
      JSON.stringify(handoff({ tier: "pool", external: "USDC" })),
    );
    expect(answer).toMatchObject({ sessionId: "s-1", phase: "starting" });
    expect(storedJobs()["s-1"]).toMatchObject({
      tier: "pool",
      external: "USDC",
      rail: "direct",
      minLanding: "20000000",
    });
  });

  it("refuses a direct hand-off that does not say the least its destination may receive, storing nothing", async () => {
    const engine = await freshEngine();
    for (const minLanding of [undefined, "0", "1.5", "-1"]) {
      expect(
        await engine.startWithdraw(JSON.stringify({ ...handoff({ tier: "pool" }), minLanding })),
      ).toMatchObject({
        error: "invalid",
        reason: expect.stringMatching(/least its destination may receive/),
      });
    }
    expect(storedJobs()).toEqual({});
  });

  it("refuses a hand-off whose slippage is not a number above 0, or is more than the app's own, storing nothing", async () => {
    const engine = await freshEngine();
    for (const slippagePct of [undefined, 0, "1", DEFAULT_WITHDRAW_SLIPPAGE_PCT + 0.01]) {
      expect(
        await engine.startWithdraw(JSON.stringify({ ...handoff({ tier: "pool" }), slippagePct })),
      ).toMatchObject({ error: "invalid", reason: expect.stringMatching(/slippagePct/) });
    }
    expect(storedJobs()).toEqual({});
  });

  it("keeps a psm sale with the fee rate the surface was quoted", async () => {
    const engine = await freshEngine();
    await engine.startWithdraw(
      JSON.stringify(handoff({ tier: "psm", external: "USDT", feeRate: 5_000 })),
    );
    expect(storedJobs()["s-1"]).toMatchObject({ tier: "psm", external: "USDT", feeRate: 5_000 });
  });

  it("refuses a hand-off without a sale, a psm sale without its fee rate and a stable it does not know, storing nothing", async () => {
    const engine = await freshEngine();
    expect(await engine.startWithdraw(JSON.stringify(handoff({})))).toMatchObject({
      error: "invalid",
      reason: expect.stringMatching(/sale tier is required/),
    });
    expect(
      await engine.startWithdraw(JSON.stringify(handoff({ tier: "psm", external: "USDT" }))),
    ).toMatchObject({ error: "invalid", reason: expect.stringMatching(/Permill fee rate/) });
    expect(
      await engine.startWithdraw(JSON.stringify(handoff({ tier: "pool", external: "EUR" }))),
    ).toMatchObject({ error: "invalid", reason: expect.stringMatching(/unknown deposit asset/) });
    expect(storedJobs()).toEqual({});
  });
});

describe("the worker's switch of a held withdrawal to the pool", () => {
  /** A PSM-tier job the PSM refused three times with room, as the hold leaves it: its CASH on
   *  the key's Asset Hub account. */
  const heldJob = (): StoredJob => {
    const job = convertingJob("s-1", null);
    return {
      ...job,
      phase: "failed",
      failure: "held",
      lastError: "the PSM refused the redeem",
      state: { ...(job.state as object), submitted: true, psmRefusals: 3, workedMs: 0 },
    };
  };

  beforeEach(() => {
    mocks.stored.clear();
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("sets a held job's exit to the pool and re-arms it, keeping its sale and its minimum beside the pool's", async () => {
    mocks.stored.set(WITHDRAW_KEY, { "s-1": heldJob() });
    const engine = await freshEngine();
    const answer = await engine.switchWithdrawToPool(
      JSON.stringify({ sessionId: "s-1", minLanding: "19000000" }),
    );
    expect(answer).toMatchObject({
      sessionId: "s-1",
      phase: "starting",
      tier: "psm",
      exit: "pool",
      psmRefusals: 0,
      waitingSince: null,
    });
    const job = storedJobs()["s-1"]!;
    expect(job).toMatchObject({
      tier: "psm",
      external: "USDT",
      feeRate: 5_000,
      minLanding: "20000000",
      poolMinLanding: "19000000",
      phase: "starting",
      armedAt: NOW,
      state: { exit: "pool", submitted: true, psmRefusals: 0, waitingSince: null, workedMs: 0 },
    });
    expect(job.failure).toBeUndefined();
    expect(job.lastError).toBeUndefined();
  });

  it("refuses a switch that does not say the least the pool may land, changing nothing", async () => {
    mocks.stored.set(WITHDRAW_KEY, { "s-1": heldJob() });
    const engine = await freshEngine();
    for (const minLanding of [undefined, "0"]) {
      expect(
        await engine.switchWithdrawToPool(JSON.stringify({ sessionId: "s-1", minLanding })),
      ).toMatchObject({ error: "invalid", reason: expect.stringMatching(/least the destination/) });
    }
    expect(storedJobs()["s-1"]).toMatchObject({
      phase: "failed",
      failure: "held",
      minLanding: "20000000",
    });
    expect((storedJobs()["s-1"]!.state as Record<string, unknown>).exit).toBeUndefined();
  });

  it("refuses a job that is not held, changing nothing", async () => {
    const rejected = { ...heldJob(), failure: "rejected" };
    mocks.stored.set(WITHDRAW_KEY, { "s-1": rejected, "s-2": convertingJob("s-2", null) });
    const engine = await freshEngine();
    for (const sessionId of ["s-1", "s-2"]) {
      expect(await engine.switchWithdrawToPool(JSON.stringify({ sessionId }))).toEqual({
        error: "invalid",
        reason: "only a withdrawal the PSM holds can move to the pool",
      });
    }
    expect(storedJobs()["s-1"]).toMatchObject({ phase: "failed", failure: "rejected" });
    expect(storedJobs()["s-2"]).toMatchObject({ phase: "convert" });
    for (const job of Object.values(storedJobs())) {
      expect((job.state as Record<string, unknown>).exit).toBeUndefined();
    }
    expect(await engine.switchWithdrawToPool(JSON.stringify({ sessionId: "s-9" }))).toEqual({
      sessionId: "s-9",
      known: false,
    });
  });

  it("refuses a held sale whose key goes home whole, leaving its way home alone", async () => {
    const residue = { whole: true, returning: true, sessionId: "s-1/residue" };
    mocks.stored.set(WITHDRAW_KEY, { "s-1": { ...heldJob(), rail: "meld", residue } });
    const engine = await freshEngine();
    expect(await engine.switchWithdrawToPool(JSON.stringify({ sessionId: "s-1" }))).toEqual({
      error: "invalid",
      reason: "a withdrawal whose funds go home cannot move to the pool",
    });
    expect(storedJobs()["s-1"]).toMatchObject({ phase: "failed", failure: "held", residue });
    expect((storedJobs()["s-1"]!.state as Record<string, unknown>).exit).toBeUndefined();
  });

  it("refuses a held sale before its key is sent home, since a sale has one order", async () => {
    // The hold's record still carries a fresh submit marker, so the key is not yet going home.
    const sale = { ...heldJob(), rail: "meld", submitting: { call: "redeem", at: NOW - 1_000 } };
    mocks.stored.set(WITHDRAW_KEY, { "s-1": sale });
    const engine = await freshEngine();
    expect(await engine.switchWithdrawToPool(JSON.stringify({ sessionId: "s-1" }))).toEqual({
      error: "invalid",
      reason: "a sale cannot move to the pool",
    });
    expect(storedJobs()["s-1"]).toMatchObject({ phase: "failed", failure: "held" });
    expect((storedJobs()["s-1"]!.state as Record<string, unknown>).exit).toBeUndefined();
  });
});

describe("the worker's clock on a withdrawal waiting for PSM room", () => {
  beforeEach(() => {
    mocks.stored.clear();
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("neither counts worked time nor times out a waiting job, nor holds it past the wait's bound on a tick that read nothing, where the same job on the clock times out", async () => {
    // No chain is reachable here: the tick's read fails and is contained as a transient, and the
    // worked time is counted before it and judged after it, as on every pass.
    const waitingSince = NOW - RUN_TIMEOUT_MS - 1;
    mocks.stored.set(WITHDRAW_KEY, {
      waiting: { ...convertingJob("waiting", waitingSince), phase: "redeem" },
      clocked: convertingJob("clocked", null),
    });
    const engine = await freshEngine();
    await engine.tickAllWithdraw();
    expect(storedJobs()["waiting"]).toMatchObject({
      phase: "redeem",
      state: { workedMs: RUN_TIMEOUT_MS, waitingSince },
    });
    expect(storedJobs()["waiting"]!.failure).toBeUndefined();
    expect(storedJobs()["clocked"]).toMatchObject({
      phase: "failed",
      failure: "timeout",
      state: { workedMs: RUN_TIMEOUT_MS + 10_000 },
    });
  });
});
