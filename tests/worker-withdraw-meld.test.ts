// The worker's side of a fiat sale, offline: the provider, the payment, the message leg and the
// funding engine are scripted; the engine's records and the rail leg between them are real. What
// this pins is the glue: a Meld hand-off must carry its exact figure and its adapter, the key pays
// that figure and only after the provider's record agrees, a payment whose answer was lost is read
// off the chain before the provider, the residue goes home through the funding engine only once
// the payment is out, a sale that ends before its provider is paid sends the whole key home, and a
// payment that cannot be confirmed stops the job with nothing sent anywhere. A direct withdrawal
// shares the way home: its key takes it when the least its destination may receive cannot land.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DepositUnpricedError } from "@getsome/funding";

const mocks = vi.hoisted(() => ({
  stored: new Map<string, unknown>(),
  railFor: vi.fn(),
  payRailExact: vi.fn(),
  exactPaymentOut: vi.fn(),
  /** What became of a payment seen in a best block. */
  paymentOutcome: vi.fn(),
  /** The head each read of the key on People was made at. */
  peopleReads: [] as unknown[],
  status: vi.fn(),
  channel: vi.fn(),
  startFunding: vi.fn(),
  fundingStatus: vi.fn(),
  amendFunding: vi.fn(),
  cancelFunding: vi.fn(),
  withdrawTickOnce: vi.fn(),
  chooseRoute: vi.fn(),
  quoteDepositValue: vi.fn(),
  submits: [] as { args: unknown; options: unknown }[],
  keyFree: 0n,
  /** The key's native at Asset Hub's finalized head, when it lags the best one. */
  keyFreeFinalized: null as bigint | null,
  keyCash: 0n,
  /** The key's holding of the sale's token on Asset Hub, when the sale landed a stable. */
  keyToken: 0n,
  /** The key's nonce on Asset Hub. */
  keyNonce: 1,
  keyReadHangs: false,
}));

vi.mock("../worker/src/host.js", () => ({
  deriveEntropy: vi.fn(),
  getHostProvider: vi.fn(),
  getHostLocalStorage: async () => ({
    // A copy, as the host's storage reads back: what the worker holds in memory is not stored
    // until it writes it.
    readJSON: async (key: string) => {
      const value = mocks.stored.get(key);
      return value === undefined ? null : JSON.parse(JSON.stringify(value));
    },
    writeJSON: async (key: string, value: unknown) => {
      mocks.stored.set(key, JSON.parse(JSON.stringify(value)));
    },
  }),
}));

vi.mock("../worker/src/providers.js", () => ({
  PAY_TIMEOUT_MS: 300_000,
  railFor: mocks.railFor,
  payRailExact: mocks.payRailExact,
  exactPaymentOut: mocks.exactPaymentOut,
  paymentOutcome: mocks.paymentOutcome,
}));

vi.mock("../worker/src/engine.js", () => ({
  CLAIM_UNIT: 10_000n,
  startFunding: mocks.startFunding,
  fundingStatus: mocks.fundingStatus,
  amendFunding: mocks.amendFunding,
  cancelFunding: mocks.cancelFunding,
}));

// The message leg is scripted: what it does to the chain is the withdraw package's own business.
vi.mock("@getsome/withdraw", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  withdrawTickOnce: mocks.withdrawTickOnce,
}));

// How the CASH moves to Asset Hub is the chains' answer, and the scripted leg does not read it;
// the route a stable residue takes home is the PSM's answer, and what a key's balance converts to
// on its way home the pool's, both scripted here.
vi.mock("@getsome/funding", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  chooseCashTransfer: async () => "teleport",
  chooseRoute: mocks.chooseRoute,
  quoteDepositValue: mocks.quoteDepositValue,
}));

// The residue is read off the key on Asset Hub through a client the engine opens for it: the
// native from the account, a stable from its pallet-assets holding; the CASH on People from its
// holding under the CASH location. The real hand that pays submits through the same client.
vi.mock("../worker/src/shared.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../worker/src/shared.js")>();
  const { bestBlockWatch } = await import("@getsome/testing");
  return {
    ...actual,
    keypairFor: async () => ({ address: "5Key", signer: {} }),
    connectChain: async () => ({
      getBestBlocks: async () => [{ hash: "0xbest", number: 1 }],
      getTypedApi: () => ({
        tx: {
          Assets: {
            transfer_keep_alive: (args: unknown) => ({
              decodedCall: { transfer: args },
              signSubmitAndWatch: bestBlockWatch(async (_signer: unknown, options: unknown) => {
                mocks.submits.push({ args, options });
                return { ok: true, txHash: "0xpaid", block: { number: 2 } };
              }),
            }),
          },
        },
        apis: {
          DryRunApi: {
            dry_run_call: async () => ({
              success: true,
              value: { execution_result: { success: true } },
            }),
          },
        },
        query: {
          Assets: {
            Account: {
              getValue: (id: unknown, _who: unknown, options?: { at?: string }) => {
                // The CASH on People is keyed by its location; a token on Asset Hub by its id.
                if (typeof id !== "number") mocks.peopleReads.push(options?.at);
                return Promise.resolve({
                  balance: typeof id === "number" ? mocks.keyToken : mocks.keyCash,
                });
              },
            },
          },
          System: {
            Account: {
              getValue: (_who: unknown, options?: { at?: string }) => {
                if (mocks.keyReadHangs) return new Promise(() => {});
                const lagging = options?.at === "finalized" ? mocks.keyFreeFinalized : null;
                return Promise.resolve({
                  data: { free: lagging ?? mocks.keyFree },
                  nonce: mocks.keyNonce,
                });
              },
            },
          },
        },
        constants: { Balances: { ExistentialDeposit: async () => 1_000_000_000n } },
      }),
      destroy: () => {},
    }),
  };
});

vi.mock("@polkadot-api/descriptors", () => ({
  paseo_next_v2: { fake: "asset-hub" },
  paseo_people_next: { fake: "people" },
}));

vi.mock("@getsome/people", () => ({ CASH_LOCATION: { fake: "cash" } }));

type Engine = typeof import("../worker/src/withdraw-engine.js");
type StoredJob = Record<string, any>;

const WITHDRAW_KEY = "getsome.withdraw.jobs";
const hash32 = (fill: number) => `0x${fill.toString(16).padStart(2, "0").repeat(32)}`;
const NOW = Date.UTC(2026, 8, 30, 12, 0, 0);
const DAY = 86_400_000;
const AMOUNT = "20000000000";
const DEPOSIT = "14Kt4HmnCzMqUKvWcGZdLaWkLNcL4TcUSXYvKyKdbMhsvRxM";

/** What a key's balance converts to on its way home, unless a test says otherwise. */
const VALUE = { receive: 6_540_000n, remoteFeeBuffer: 1_200n, keepNativeForFees: 150_000_000n };

const channel = {
  id: "funding-sell-1",
  address: DEPOSIT,
  openedAt: NOW - 60_000,
  expiresAt: 0,
  expectedEgress: "9012",
  amount: AMOUNT,
};

/** The hand-off the page sends once the provider named its deposit address. */
const handoff = (overrides: Record<string, unknown> = {}) => ({
  sessionId: "s-1",
  label: "wd:eph:meld-bank:1",
  keyAddress: "5Key",
  keyPublicKeyHex: hash32(0x07),
  amount: "100000000",
  destination: { chain: "Bank transfer", asset: "EUR", address: "" },
  landingHex: hash32(0x07),
  rail: "meld",
  tier: "pool",
  assetHubGenesis: hash32(0x11),
  peopleGenesis: hash32(0x22),
  peopleParaId: 1004,
  assetHubParaId: 1000,
  poolAccount: "5Pool",
  slippagePct: 0.5,
  paymentExpiresAt: NOW + DAY,
  channel,
  meld: { baseUrl: "https://adapter.test", productId: "getcash.dot", auth: "personhood" },
  ...overrides,
});

/** A Meld job whose message leg is done: the PAS is on the key, the provider still to be paid. */
function landedJob(): StoredJob {
  return {
    v: 1,
    ...handoff(),
    phase: "handoff",
    landed: true,
    done: false,
    createdAt: NOW - DAY,
    armedAt: NOW - DAY,
    lastTickAt: null,
    state: {
      attempts: 1,
      rejections: 0,
      submitted: true,
      destinationPasBefore: "0",
      expectedLanding: "21000000000",
      fundsSeenAt: NOW - DAY,
      workedMs: 0,
    },
    leg: {
      handoff: { id: channel.id, address: DEPOSIT, openedAt: channel.openedAt, expiresAt: 0 },
      paid: false,
      exact: { nonce: 0, inFlight: false, balanceBefore: null, rejections: 0 },
      reading: null,
    },
    txs: [],
  };
}

// The funding job carrying a key home, as the worker reads it back: running, unless a test says not.
beforeEach(() => {
  mocks.fundingStatus.mockReset();
  mocks.fundingStatus.mockResolvedValue({ phase: "convert", claim: null });
  mocks.amendFunding.mockReset();
  mocks.cancelFunding.mockReset();
  mocks.quoteDepositValue.mockReset();
  mocks.quoteDepositValue.mockResolvedValue(VALUE);
  mocks.keyCash = 0n;
  mocks.keyFreeFinalized = null;
  mocks.paymentOutcome.mockReset();
  mocks.peopleReads.length = 0;
});

async function engineWith(jobs: Record<string, StoredJob>): Promise<Engine> {
  mocks.stored.set(WITHDRAW_KEY, jobs);
  vi.resetModules();
  return await import("../worker/src/withdraw-engine.js");
}

const storedJob = (): StoredJob =>
  (mocks.stored.get(WITHDRAW_KEY) as Record<string, StoredJob>)["s-1"]!;

describe("the worker's side of a fiat sale", () => {
  beforeEach(() => {
    mocks.stored.clear();
    for (const fn of [
      mocks.railFor,
      mocks.payRailExact,
      mocks.exactPaymentOut,
      mocks.status,
      mocks.channel,
      mocks.startFunding,
      mocks.withdrawTickOnce,
    ]) {
      fn.mockReset();
    }
    mocks.channel.mockResolvedValue({
      depositAddress: DEPOSIT,
      payout: "off-chain",
      expired: false,
      expectedAmount: BigInt(AMOUNT),
    });
    mocks.railFor.mockReturnValue({ status: mocks.status, channel: mocks.channel });
    mocks.payRailExact.mockResolvedValue(undefined);
    mocks.exactPaymentOut.mockResolvedValue(false);
    mocks.status.mockResolvedValue({ status: "receiving" });
    mocks.startFunding.mockResolvedValue({ sessionId: "s-1/residue" });
    mocks.keyFree = 7_000_000_000n;
    mocks.keyReadHangs = false;
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("refuses a sale's hand-off without its exact figure, or without its adapter", async () => {
    const engine = await engineWith({});
    const { amount: _dropped, ...noAmount } = channel;
    expect(await engine.startWithdraw(handoff({ channel: noAmount }))).toMatchObject({
      error: "invalid",
      reason: expect.stringMatching(/exact amount/),
    });
    expect(await engine.startWithdraw(handoff({ meld: undefined }))).toMatchObject({
      error: "invalid",
      reason: expect.stringMatching(/adapter/),
    });
    expect(await engine.startWithdraw(handoff())).toMatchObject({ sessionId: "s-1" });
    expect(storedJob()).toMatchObject({
      channel: { amount: AMOUNT },
      meld: { baseUrl: "https://adapter.test", productId: "getcash.dot", auth: "personhood" },
      leg: { exact: { nonce: 0, inFlight: false } },
    });
  });

  it("pays exactly the committed figure, once the provider's record agrees", async () => {
    const engine = await engineWith({ "s-1": landedJob() });
    await engine.tickAllWithdraw();
    expect(mocks.channel).toHaveBeenCalledWith("funding-sell-1");
    expect(mocks.payRailExact).toHaveBeenCalledTimes(1);
    const [, paidHandoff, paidAmount, exact] = mocks.payRailExact.mock.calls[0]!;
    expect(paidHandoff).toMatchObject({ id: "funding-sell-1", address: DEPOSIT });
    expect(paidAmount).toBe(BigInt(AMOUNT));
    expect(exact).toMatchObject({ nonce: 0 });
    expect(storedJob().leg.paid).toBe(true);
  });

  it("pays nothing when the provider expects another figure, and sends the whole key home", async () => {
    mocks.channel.mockResolvedValue({
      depositAddress: DEPOSIT,
      payout: "off-chain",
      expired: false,
      expectedAmount: BigInt(AMOUNT) + 1n,
    });
    const engine = await engineWith({ "s-1": landedJob() });
    await engine.tickAllWithdraw();
    expect(mocks.payRailExact).not.toHaveBeenCalled();
    expect(storedJob()).toMatchObject({ phase: "failed", failure: "channel-mismatch" });
    expect(storedJob().residue).toMatchObject({ whole: true, returning: true });
  });

  it("sends the residue home through the funding engine once the payment is out", async () => {
    // A claim unit of CASH is on the key on People before its way home starts.
    mocks.keyCash = 10_000n;
    const engine = await engineWith({ "s-1": landedJob() });
    await engine.tickAllWithdraw();
    // Valued as the funding job will read it, under the sale's own bound.
    expect(mocks.quoteDepositValue).toHaveBeenCalledTimes(1);
    expect(mocks.quoteDepositValue.mock.calls[0]![0]).toMatchObject({
      route: { tier: "pool" },
      deposit: 7_000_000_000n,
      slippagePct: 0.5,
      peopleParaId: 1004,
    });
    expect(mocks.startFunding).toHaveBeenCalledTimes(1);
    expect(mocks.startFunding.mock.calls[0]![0]).toMatchObject({
      sessionId: "s-1/residue",
      label: "wd:eph:meld-bank:1",
      burnerAddress: "5Key",
      // The CASH on People and what the PAS converts to: the job is not done before the PAS is
      // converted.
      settleAmount: "6550000",
      remoteFeeBuffer: "1200",
      keepNativeForFees: "150000000",
      peopleParaId: 1004,
      tier: "pool",
      // Held to the bound the sale went out under, and claimed under ids the purse's payment to
      // the key never used.
      quoteFloorPct: 0.5,
      claimIdOffset: 1_000_000,
    });
    expect(storedJob().residue).toMatchObject({
      amount: "7000000000",
      returning: true,
      sessionId: "s-1/residue",
      terms: { settleAmount: "6550000", remoteFeeBuffer: "1200", keepNativeForFees: "150000000" },
    });
    // Once only: the next pass follows the provider and starts nothing more.
    await engine.tickAllWithdraw();
    expect(mocks.startFunding).toHaveBeenCalledTimes(1);
  });

  it("holds the residue's way home while the finalized head still shows the key before it paid", async () => {
    // The payment is in a best block; the funding engine sizes the way home from the finalized
    // head, which still holds what the key paid out.
    mocks.keyFreeFinalized = 27_000_000_000n;
    const engine = await engineWith({ "s-1": landedJob() });
    await engine.tickAllWithdraw();
    expect(storedJob().leg.paid).toBe(true);
    expect(mocks.startFunding).not.toHaveBeenCalled();
    expect(storedJob().residue).toBeUndefined();
    // Final: both heads agree, and the way home starts with what is left.
    mocks.keyFreeFinalized = null;
    await engine.tickAllWithdraw();
    expect(mocks.startFunding).toHaveBeenCalledTimes(1);
    expect(storedJob().residue).toMatchObject({ amount: "7000000000", returning: true });
  });

  /** A sale whose payment was seen in a best block the finalized chain has not settled yet. */
  const paidAtBest = (): StoredJob => {
    const job = landedJob();
    job.leg.paid = true;
    job.leg.exact = {
      nonce: 0,
      inFlight: true,
      balanceBefore: "27000000000",
      rejections: 0,
      seen: { number: 7, hash: "0xpaid" },
    };
    return job;
  };

  it("keeps what is left on the key while the payment's block is still to be settled", async () => {
    mocks.paymentOutcome.mockResolvedValue("pending");
    const engine = await engineWith({ "s-1": paidAtBest() });
    await engine.tickAllWithdraw();
    // A block replaced or too old to name says nothing of the payment: the chain is asked for its
    // effect on the key instead.
    expect(mocks.paymentOutcome).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "s-1" }),
      { number: 7, hash: "0xpaid" },
      expect.any(Function),
    );
    // The payment's effect: past its nonce, the balance down by the figure.
    const shows = mocks.paymentOutcome.mock.calls[0]![2] as (key: object) => boolean;
    expect(shows({ nonce: 1, free: 27_000_000_000n - BigInt(AMOUNT) })).toBe(true);
    expect(shows({ nonce: 1, free: 27_000_000_000n - BigInt(AMOUNT) + 1n })).toBe(false);
    expect(shows({ nonce: 0, free: 0n })).toBe(false);
    // The provider is followed meanwhile; nothing is paid again and nothing goes home.
    expect(mocks.status).toHaveBeenCalledTimes(1);
    expect(mocks.payRailExact).not.toHaveBeenCalled();
    expect(mocks.startFunding).not.toHaveBeenCalled();
    expect(storedJob().leg).toMatchObject({
      paid: true,
      exact: { seen: { number: 7, hash: "0xpaid" } },
    });
  });

  it("lets the payment's block go once it is final, and sends the residue home", async () => {
    mocks.paymentOutcome.mockResolvedValue("final");
    const engine = await engineWith({ "s-1": paidAtBest() });
    await engine.tickAllWithdraw();
    expect(storedJob().leg).toMatchObject({ paid: true, exact: { seen: null } });
    expect(mocks.payRailExact).not.toHaveBeenCalled();
    expect(mocks.startFunding).toHaveBeenCalledTimes(1);
    // Settled once: the chain is not asked about that block again.
    await engine.tickAllWithdraw();
    expect(mocks.paymentOutcome).toHaveBeenCalledTimes(1);
  });

  it("pays again when the payment shows nowhere, the attempt still in flight at its nonce", async () => {
    mocks.paymentOutcome.mockResolvedValue("gone");
    const engine = await engineWith({ "s-1": paidAtBest() });
    await engine.tickAllWithdraw();
    // The chain is asked first whether the attempt landed in another block after all.
    expect(mocks.exactPaymentOut).toHaveBeenCalledTimes(1);
    expect(mocks.payRailExact).toHaveBeenCalledTimes(1);
    const [, , , exact] = mocks.payRailExact.mock.calls[0]!;
    expect(exact).toMatchObject({
      nonce: 0,
      inFlight: true,
      balanceBefore: "27000000000",
      seen: null,
    });
  });

  it("leaves a failed sale's lost payment to the settling of an attempt that may still land", async () => {
    mocks.paymentOutcome.mockResolvedValue("gone");
    const job = paidAtBest();
    Object.assign(job, { phase: "failed", failure: "rail-failed", failedAt: NOW });
    const engine = await engineWith({ "s-1": job });
    await engine.tickAllWithdraw();
    expect(storedJob().leg).toMatchObject({ paid: false, exact: { inFlight: true, seen: null } });
    // Unpaid again with the attempt in flight: the chain says whether it lands before anything
    // goes home.
    expect(mocks.exactPaymentOut).toHaveBeenCalledTimes(1);
    expect(mocks.payRailExact).not.toHaveBeenCalled();
    expect(mocks.startFunding).not.toHaveBeenCalled();
  });

  it("keeps a residue too small to be worth the way back", async () => {
    mocks.keyFree = 200_000_000n;
    const engine = await engineWith({ "s-1": landedJob() });
    await engine.tickAllWithdraw();
    expect(mocks.startFunding).not.toHaveBeenCalled();
    expect(storedJob().residue).toEqual({ amount: "200000000", returning: false });
  });

  it("keeps a residue its own fees would take", async () => {
    mocks.quoteDepositValue.mockResolvedValue(null);
    const engine = await engineWith({ "s-1": landedJob() });
    await engine.tickAllWithdraw();
    expect(mocks.startFunding).not.toHaveBeenCalled();
    expect(storedJob().residue).toEqual({ amount: "7000000000", returning: false });
  });

  it("stops the job when the payment cannot be confirmed, and sends nothing home", async () => {
    const engine = await engineWith({ "s-1": landedJob() });
    const { PaymentUnresolvedError } = await import("@getsome/withdraw");
    mocks.payRailExact.mockRejectedValue(new PaymentUnresolvedError("the key moved on"));
    await engine.tickAllWithdraw();
    expect(storedJob()).toMatchObject({ phase: "failed", failure: "unresolved", done: false });
    expect(storedJob().leg.paid).toBe(false);
    expect(mocks.startFunding).not.toHaveBeenCalled();
  });

  it("describes the residue to the page", async () => {
    const engine = await engineWith({ "s-1": landedJob() });
    await engine.tickAllWithdraw();
    expect(await engine.withdrawStatus({ sessionId: "s-1" })).toMatchObject({
      residue: { amount: "7000000000", returning: true },
    });
  });
});

/** A landed job whose payment went out and whose answer was lost. */
function inFlightJob(): StoredJob {
  const job = landedJob();
  job.leg.exact = {
    nonce: 0,
    inFlight: true,
    balanceBefore: "21000000000",
    rejections: 0,
  };
  return job;
}

describe("a sale's payment whose answer was lost", () => {
  beforeEach(() => {
    mocks.stored.clear();
    for (const fn of [
      mocks.railFor,
      mocks.payRailExact,
      mocks.exactPaymentOut,
      mocks.status,
      mocks.channel,
      mocks.startFunding,
    ]) {
      fn.mockReset();
    }
    mocks.railFor.mockReturnValue({ status: mocks.status, channel: mocks.channel });
    mocks.exactPaymentOut.mockResolvedValue(false);
    mocks.status.mockResolvedValue({ status: "receiving" });
    mocks.startFunding.mockResolvedValue({ sessionId: "s-1/residue" });
    mocks.keyFree = 1_000_000_000n;
    mocks.keyReadHangs = false;
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("is read off the chain before the adapter, which has closed the order it filled", async () => {
    // The provider saw the funds and concluded the order, so the adapter no longer discloses it.
    mocks.channel.mockResolvedValue(null);
    mocks.exactPaymentOut.mockResolvedValue(true);
    const engine = await engineWith({ "s-1": inFlightJob() });
    await engine.tickAllWithdraw();
    const [, amount, exact] = mocks.exactPaymentOut.mock.calls[0]!;
    expect(amount).toBe(BigInt(AMOUNT));
    expect(exact).toMatchObject({ nonce: 0, inFlight: true });
    expect(mocks.channel).not.toHaveBeenCalled();
    expect(mocks.payRailExact).not.toHaveBeenCalled();
    expect(storedJob()).toMatchObject({ phase: "handoff", leg: { paid: true } });
    expect(storedJob().failure).toBeUndefined();
    // Paid, so what is left goes home as a residue, not as the whole key.
    expect(storedJob().residue).toMatchObject({ amount: "1000000000", returning: true });
  });

  it("holds, sending nothing anywhere, while the provider refuses and the attempt may still land", async () => {
    // The chain does not show the attempt yet, and it may still land: the refusal proves nothing.
    mocks.channel.mockResolvedValue({
      depositAddress: DEPOSIT,
      payout: "off-chain",
      expired: true,
      expectedAmount: BigInt(AMOUNT),
    });
    const engine = await engineWith({ "s-1": inFlightJob() });
    await engine.tickAllWithdraw();
    expect(storedJob().phase).toBe("handoff");
    expect(storedJob().failure).toBeUndefined();
    expect(storedJob().lastError).toMatch(/may still land/);
    await engine.tickAllWithdraw();
    expect(mocks.payRailExact).not.toHaveBeenCalled();
    expect(mocks.startFunding).not.toHaveBeenCalled();
    expect(storedJob().residue).toBeUndefined();
  });

  it("lets the refusal stand once the attempt has outlived its mortality unlanded", async () => {
    mocks.channel.mockResolvedValue({
      depositAddress: DEPOSIT,
      payout: "off-chain",
      expired: true,
      expectedAmount: BigInt(AMOUNT),
    });
    const engine = await engineWith({ "s-1": inFlightJob() });
    await engine.tickAllWithdraw();
    // The chain is now past the attempt's era with the nonce unmoved: it can never land.
    mocks.exactPaymentOut.mockImplementation(
      async (_record: unknown, _amount: unknown, exact: { inFlight: boolean }) => {
        exact.inFlight = false;
        return false;
      },
    );
    await engine.tickAllWithdraw();
    expect(storedJob()).toMatchObject({ phase: "failed", failure: "channel-expired" });
    expect(mocks.payRailExact).not.toHaveBeenCalled();
    expect(storedJob().residue).toMatchObject({ whole: true, returning: true });
  });

  it("carries on as paid when the held attempt lands after all", async () => {
    mocks.channel.mockResolvedValue({
      depositAddress: DEPOSIT,
      payout: "off-chain",
      expired: true,
      expectedAmount: BigInt(AMOUNT),
    });
    const engine = await engineWith({ "s-1": inFlightJob() });
    await engine.tickAllWithdraw();
    mocks.exactPaymentOut.mockResolvedValue(true);
    await engine.tickAllWithdraw();
    expect(storedJob()).toMatchObject({ phase: "handoff", leg: { paid: true } });
    expect(storedJob().residue).toMatchObject({ returning: true });
    expect(storedJob().residue.whole).toBeUndefined();
  });
});

describe("a sale that ends before its provider is paid", () => {
  beforeEach(() => {
    mocks.stored.clear();
    for (const fn of [
      mocks.railFor,
      mocks.payRailExact,
      mocks.exactPaymentOut,
      mocks.status,
      mocks.channel,
      mocks.startFunding,
      mocks.withdrawTickOnce,
    ]) {
      fn.mockReset();
    }
    mocks.railFor.mockReturnValue({ status: mocks.status, channel: mocks.channel });
    mocks.exactPaymentOut.mockResolvedValue(false);
    mocks.startFunding.mockResolvedValue({ sessionId: "s-1/residue" });
    mocks.keyFree = 21_000_000_000n;
    mocks.keyReadHangs = false;
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const closed = {
    depositAddress: DEPOSIT,
    payout: "off-chain",
    expired: true,
    expectedAmount: BigInt(AMOUNT),
  };

  it("sends the whole key home when the provider closed the order, and never pays it after", async () => {
    mocks.channel.mockResolvedValue(closed);
    const engine = await engineWith({ "s-1": landedJob() });
    await engine.tickAllWithdraw();
    expect(storedJob()).toMatchObject({ phase: "failed", failure: "channel-expired" });
    expect(mocks.payRailExact).not.toHaveBeenCalled();
    expect(mocks.startFunding).toHaveBeenCalledTimes(1);
    expect(mocks.startFunding.mock.calls[0]![0]).toMatchObject({
      sessionId: "s-1/residue",
      settleAmount: "6540000",
      tier: "pool",
      // Held to the floor the sale itself went out under, the hand-off's.
      quoteFloorPct: 0.5,
      claimIdOffset: 1_000_000,
    });
    expect(storedJob().residue).toMatchObject({ whole: true, returning: true });
    expect(storedJob().residue.amount).toBeUndefined();

    // A re-sent hand-off does not re-arm it, even once the provider's record looks right again.
    mocks.channel.mockResolvedValue({ ...closed, expired: false });
    await engine.startWithdraw(handoff());
    expect(storedJob()).toMatchObject({ phase: "failed", failure: "channel-expired" });
    await engine.tickAllWithdraw();
    expect(mocks.payRailExact).not.toHaveBeenCalled();
    expect(mocks.startFunding).toHaveBeenCalledTimes(1);
  });

  it("sends the whole key home when the order no longer matches the sale", async () => {
    mocks.channel.mockResolvedValue(null);
    const engine = await engineWith({ "s-1": landedJob() });
    await engine.tickAllWithdraw();
    expect(storedJob()).toMatchObject({ phase: "failed", failure: "channel-mismatch" });
    expect(storedJob().residue).toMatchObject({ whole: true, returning: true });
  });

  it("sends the CASH home when the price moved past the promise before anything left People", async () => {
    const job = landedJob();
    Object.assign(job, { landed: false, phase: "convert" });
    const engine = await engineWith({ "s-1": job });
    // The class of the module the engine was loaded with.
    const { CommitmentUnfundableError } = await import("@getsome/withdraw");
    mocks.withdrawTickOnce.mockRejectedValue(new CommitmentUnfundableError(1n, 2n));
    await engine.tickAllWithdraw();
    expect(storedJob()).toMatchObject({ phase: "failed", failure: "unfundable" });
    // Held to the hand-off's floor, as every way home is.
    expect(mocks.startFunding.mock.calls[0]![0]).toMatchObject({ quoteFloorPct: 0.5 });
    expect(storedJob().residue).toMatchObject({ whole: true, returning: true });
  });

  it("tries the way home again on a later pass until it starts, the job done or not", async () => {
    // Paid on the first pass, and the residue's job could not be registered.
    mocks.channel.mockResolvedValue({ ...closed, expired: false });
    mocks.payRailExact.mockResolvedValue(undefined);
    mocks.startFunding.mockResolvedValueOnce({ error: "invalid", reason: "storage down" });
    mocks.fundingStatus.mockResolvedValue({ sessionId: "s-1/residue", known: false });
    const engine = await engineWith({ "s-1": landedJob() });
    await engine.tickAllWithdraw();
    expect(storedJob().leg.paid).toBe(true);
    // The way home is on the job, though its funding job is not there yet.
    expect(storedJob().residue).toMatchObject({
      amount: "21000000000",
      returning: true,
      sessionId: "s-1/residue",
    });
    expect(storedJob().residueError).toMatch(/storage down/);

    // The provider settles on the next pass: the job is done and ticked no more, but the key
    // still goes home.
    mocks.status.mockResolvedValue({ status: "complete" });
    mocks.startFunding.mockRejectedValueOnce(new Error("still down"));
    await engine.tickAllWithdraw();
    expect(storedJob()).toMatchObject({ done: true, phase: "done" });
    expect(storedJob().residueError).toMatch(/still down/);
    await engine.tickAllWithdraw();
    expect(mocks.status).toHaveBeenCalledTimes(1);
    expect(storedJob().residueError).toBeUndefined();
    // A first start is not a restart: the way home keeps all its retries.
    expect(storedJob().residue.rearms).toBeUndefined();
    expect(mocks.startFunding).toHaveBeenCalledTimes(3);
    mocks.fundingStatus.mockResolvedValue({ phase: "convert", claim: null });
    await engine.tickAllWithdraw();
    expect(mocks.startFunding).toHaveBeenCalledTimes(3);
  });

  it("stores the way home before its funding job starts, so a worker stopped between follows it", async () => {
    mocks.channel.mockResolvedValue(closed);
    let atStart: StoredJob | undefined;
    mocks.startFunding.mockImplementation(async () => {
      atStart = JSON.parse(JSON.stringify(storedJob()));
      return { sessionId: "s-1/residue" };
    });
    const engine = await engineWith({ "s-1": landedJob() });
    await engine.tickAllWithdraw();
    // What a worker stopped inside the start would load: the sale over, its way home open.
    expect(atStart).toMatchObject({
      phase: "failed",
      failure: "channel-expired",
      residue: { whole: true, returning: true, sessionId: "s-1/residue" },
    });

    // Loaded again from that, with the funding job running: nothing is started or read twice.
    mocks.startFunding.mockClear();
    const reloaded = await engineWith({ "s-1": atStart! });
    await reloaded.tickAllWithdraw();
    expect(mocks.startFunding).not.toHaveBeenCalled();
    expect(mocks.payRailExact).not.toHaveBeenCalled();
    expect(storedJob().residue).toMatchObject({ whole: true, returning: true });
  });

  it("starts no way home while the pool cannot price what the key holds, and tries it again", async () => {
    mocks.channel.mockResolvedValue(closed);
    mocks.quoteDepositValue.mockRejectedValueOnce(new DepositUnpricedError());
    const engine = await engineWith({ "s-1": landedJob() });
    await engine.tickAllWithdraw();
    expect(mocks.startFunding).not.toHaveBeenCalled();
    expect(storedJob().residue).toBeUndefined();
    expect(storedJob().residueError).toMatch(/cannot price/);
    await engine.tickAllWithdraw();
    expect(mocks.startFunding).toHaveBeenCalledTimes(1);
    expect(storedJob().residue).toMatchObject({ whole: true, returning: true });
    expect(storedJob().residueError).toBeUndefined();
  });

  it("gives up a residue read that hangs, and tries it again", async () => {
    mocks.channel.mockResolvedValue({ ...closed, expired: false });
    mocks.payRailExact.mockResolvedValue(undefined);
    mocks.keyReadHangs = true;
    const engine = await engineWith({ "s-1": landedJob() });
    const pass = engine.tickAllWithdraw();
    await vi.advanceTimersByTimeAsync(30_000);
    await pass;
    expect(storedJob().leg.paid).toBe(true);
    expect(storedJob().residueError).toMatch(/residue read timed out/);
    expect(mocks.startFunding).not.toHaveBeenCalled();
    mocks.keyReadHangs = false;
    await engine.tickAllWithdraw();
    expect(storedJob().residue).toMatchObject({ returning: true });
  });
});

describe("a sale's time to pay its provider", () => {
  beforeEach(() => {
    mocks.stored.clear();
    for (const fn of [
      mocks.railFor,
      mocks.payRailExact,
      mocks.exactPaymentOut,
      mocks.status,
      mocks.channel,
      mocks.startFunding,
    ]) {
      fn.mockReset();
    }
    mocks.channel.mockResolvedValue({
      depositAddress: DEPOSIT,
      payout: "off-chain",
      expired: false,
      expectedAmount: BigInt(AMOUNT),
    });
    mocks.railFor.mockReturnValue({ status: mocks.status, channel: mocks.channel });
    mocks.exactPaymentOut.mockResolvedValue(false);
    mocks.startFunding.mockResolvedValue({ sessionId: "s-1/residue" });
    mocks.keyFree = 21_000_000_000n;
    mocks.keyReadHangs = false;
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** A landed job whose channel the provider must be paid by `expiresAt`. */
  const dueBy = (expiresAt: number): StoredJob => {
    const job = landedJob();
    job.channel = { ...job.channel, expiresAt };
    job.leg.handoff = { ...job.leg.handoff, expiresAt };
    return job;
  };

  it("pays nothing once the sale's time is up, and sends the whole key home", async () => {
    // Meld names no expiry for the order: a worker that resumes late must not pay an order the
    // provider may have dropped.
    const engine = await engineWith({ "s-1": dueBy(NOW + 60_000) });
    await engine.tickAllWithdraw();
    expect(mocks.payRailExact).not.toHaveBeenCalled();
    expect(storedJob()).toMatchObject({ phase: "failed", failure: "channel-expired" });
    expect(storedJob().residue).toMatchObject({ whole: true, returning: true });
  });

  it("pays inside the sale's time", async () => {
    const engine = await engineWith({ "s-1": dueBy(NOW + 3_600_000) });
    await engine.tickAllWithdraw();
    expect(mocks.payRailExact).toHaveBeenCalledTimes(1);
  });

  it("takes a later deadline from a re-sent hand-off for the same order, never an earlier one", async () => {
    const engine = await engineWith({ "s-1": dueBy(NOW + 600_000) });
    const later = NOW + 3_600_000;
    await engine.startWithdraw(handoff({ channel: { ...channel, expiresAt: later } }));
    expect(storedJob().leg.handoff.expiresAt).toBe(later);
    expect(storedJob().channel.expiresAt).toBe(later);
    await engine.startWithdraw(handoff({ channel: { ...channel, expiresAt: NOW + 60_000 } }));
    expect(storedJob().leg.handoff.expiresAt).toBe(later);
  });

  it("keeps a sale's one order and its payment's state when a hand-off names another", async () => {
    const job = inFlightJob();
    const engine = await engineWith({ "s-1": job });
    await engine.startWithdraw(handoff({ channel: { ...channel, id: "funding-sell-2" } }));
    expect(storedJob().leg.handoff.id).toBe("funding-sell-1");
    expect(storedJob().leg.exact).toMatchObject({ nonce: 0, inFlight: true });
  });

  it("does not re-arm a payment that could not be confirmed on a re-sent hand-off", async () => {
    const job = inFlightJob();
    Object.assign(job, { phase: "failed", failure: "unresolved", lastError: "the key moved on" });
    const engine = await engineWith({ "s-1": job });
    await engine.startWithdraw(handoff());
    expect(storedJob()).toMatchObject({ phase: "failed", failure: "unresolved" });
    await engine.tickAllWithdraw();
    expect(mocks.payRailExact).not.toHaveBeenCalled();
    expect(mocks.startFunding).not.toHaveBeenCalled();
  });
});

describe("a sale's way to the provider and back", () => {
  beforeEach(() => {
    mocks.stored.clear();
    for (const fn of [
      mocks.railFor,
      mocks.payRailExact,
      mocks.exactPaymentOut,
      mocks.status,
      mocks.channel,
      mocks.startFunding,
      mocks.withdrawTickOnce,
    ]) {
      fn.mockReset();
    }
    mocks.channel.mockResolvedValue({
      depositAddress: DEPOSIT,
      payout: "off-chain",
      expired: false,
      expectedAmount: BigInt(AMOUNT),
    });
    mocks.railFor.mockReturnValue({ status: mocks.status, channel: mocks.channel });
    mocks.exactPaymentOut.mockResolvedValue(false);
    mocks.status.mockResolvedValue({ status: "receiving" });
    mocks.startFunding.mockResolvedValue({ sessionId: "s-1/residue" });
    mocks.keyFree = 21_000_000_000n;
    mocks.keyReadHangs = false;
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.doUnmock("@getsome/core");
  });

  /** A job whose CASH is on the key, not yet sold, due to pay its provider by `expiresAt`. */
  const unsold = (expiresAt: number): StoredJob => {
    const job = landedJob();
    Object.assign(job, { landed: false, phase: "convert" });
    job.state.submitted = false;
    job.channel = { ...job.channel, expiresAt };
    job.leg.handoff = { ...job.leg.handoff, expiresAt };
    return job;
  };

  it("does not sell a sale whose time is up, and sends its CASH home as it is", async () => {
    const engine = await engineWith({ "s-1": unsold(NOW + 60_000) });
    await engine.tickAllWithdraw();
    expect(mocks.withdrawTickOnce).not.toHaveBeenCalled();
    expect(storedJob()).toMatchObject({ phase: "failed", failure: "channel-expired" });
    expect(storedJob().residue).toMatchObject({ whole: true, returning: true });
  });

  it("lets a sale already submitted finish its message, whatever the clock says", async () => {
    const job = unsold(NOW + 60_000);
    job.state.submitted = true;
    mocks.withdrawTickOnce.mockResolvedValue({ step: "deliver" });
    const engine = await engineWith({ "s-1": job });
    await engine.tickAllWithdraw();
    expect(mocks.withdrawTickOnce).toHaveBeenCalledTimes(1);
  });

  it("hands the message leg the chains' way to move the CASH and the payment's floor", async () => {
    mocks.withdrawTickOnce.mockResolvedValue({ step: "deliver" });
    const engine = await engineWith({ "s-1": unsold(NOW + 3_600_000) });
    await engine.tickAllWithdraw();
    expect(mocks.withdrawTickOnce.mock.calls[0]![0]).toMatchObject({
      transfer: "teleport",
      minLanding: expect.any(Function),
    });
  });

  it("keeps the arrival floor the message leg sets, and hands it back on the next pass", async () => {
    const job = unsold(NOW + 3_600_000);
    job.state.arrivalFloor = "17000000000";
    const seen: unknown[] = [];
    mocks.withdrawTickOnce.mockImplementation(
      async (_input: unknown, state: { arrivalFloor: bigint | null }) => {
        seen.push(state.arrivalFloor);
        state.arrivalFloor = 18_000_000_000n;
        return { step: "deliver" };
      },
    );
    const engine = await engineWith({ "s-1": job });
    await engine.tickAllWithdraw();
    expect(seen).toEqual([17_000_000_000n]);
    expect(storedJob().state.arrivalFloor).toBe("18000000000");
  });

  /** What the message leg keeps of its blocks between passes. */
  type Blocks = {
    submitted: boolean;
    xcmSigned: boolean;
    xcmBlock: number | null;
    xcmHash: string | null;
    arrived: boolean;
    redeemBlock: number | null;
    redeemHash: string | null;
  };
  type MessageInput = {
    readKeyOnPeople: (ss58: string, at: "best" | "finalized") => Promise<unknown>;
  };

  it("keeps the blocks the message leg's transactions were seen in for the next pass, and reads the key at the head it is asked", async () => {
    const seen: unknown[] = [];
    mocks.withdrawTickOnce.mockImplementation(async (input: MessageInput, state: Blocks) => {
      seen.push({ ...state });
      await input.readKeyOnPeople("5Key", "best");
      await input.readKeyOnPeople("5Key", "finalized");
      Object.assign(state, {
        submitted: true,
        xcmSigned: true,
        xcmBlock: 500,
        xcmHash: "0xpeople-500",
        redeemBlock: 1_001,
        redeemHash: "0xah-1001",
      });
      return { step: "redeem" };
    });
    const engine = await engineWith({ "s-1": unsold(NOW + 3_600_000) });
    await engine.tickAllWithdraw();
    expect(mocks.withdrawTickOnce.mock.calls[0]![0]).toMatchObject({
      signOptions: { at: "0xbest" },
    });
    expect(mocks.peopleReads).toEqual(["best", "finalized"]);
    const kept = {
      xcmSigned: true,
      xcmBlock: 500,
      xcmHash: "0xpeople-500",
      redeemBlock: 1_001,
      redeemHash: "0xah-1001",
    };
    expect(storedJob().state).toMatchObject(kept);
    await engine.tickAllWithdraw();
    expect(seen[0]).toMatchObject({ xcmSigned: false, xcmBlock: null, redeemBlock: null });
    expect(seen[1]).toMatchObject(kept);
  });

  /** A sale landed at the best block, its XCM's block still to be settled by the finalized chain. */
  const unsettled = (): StoredJob => {
    const job = landedJob();
    Object.assign(job.state, { arrived: true, xcmSigned: true, xcmBlock: 500, xcmHash: "0xp" });
    return job;
  };

  it("holds the provider's payment while a block of the message leg is still to be settled, and pays once it is final", async () => {
    mocks.payRailExact.mockResolvedValue(undefined);
    mocks.withdrawTickOnce.mockResolvedValue({ step: "done" });
    const engine = await engineWith({ "s-1": unsettled() });
    await engine.tickAllWithdraw();
    // The message leg is ticked on, and nothing is paid out of a landing the chain may take back.
    expect(mocks.withdrawTickOnce).toHaveBeenCalledTimes(1);
    expect(mocks.payRailExact).not.toHaveBeenCalled();
    expect(storedJob()).toMatchObject({ landed: true, phase: "handoff", done: false });
    // The finalized chain holds the block: the message leg lets it go.
    mocks.withdrawTickOnce.mockImplementation(async (_input: unknown, state: Blocks) => {
      state.xcmBlock = null;
      state.xcmHash = null;
      return { step: "done" };
    });
    await engine.tickAllWithdraw();
    expect(mocks.payRailExact).not.toHaveBeenCalled();
    await engine.tickAllWithdraw();
    expect(mocks.withdrawTickOnce).toHaveBeenCalledTimes(2);
    expect(mocks.payRailExact).toHaveBeenCalledTimes(1);
    expect(storedJob().leg.paid).toBe(true);
  });

  it("takes the landing back when a block of the message leg was replaced, and pays nothing", async () => {
    mocks.withdrawTickOnce.mockImplementation(async (_input: unknown, state: Blocks) => {
      Object.assign(state, { submitted: false, arrived: false, xcmBlock: null, xcmHash: null });
      return { step: "convert" };
    });
    const engine = await engineWith({ "s-1": unsettled() });
    await engine.tickAllWithdraw();
    expect(storedJob()).toMatchObject({ landed: false, done: false, phase: "convert" });
    expect(mocks.payRailExact).not.toHaveBeenCalled();
  });

  it("takes the landing back when the tick found the block replaced and failed after that", async () => {
    mocks.withdrawTickOnce.mockImplementation(async (_input: unknown, state: Blocks) => {
      Object.assign(state, { submitted: false, arrived: false, xcmBlock: null, xcmHash: null });
      throw new Error("withdrawal sizing timed out after 30000ms");
    });
    const engine = await engineWith({ "s-1": unsettled() });
    await engine.tickAllWithdraw();
    expect(storedJob()).toMatchObject({
      landed: false,
      done: false,
      lastError: expect.stringMatching(/timed out/),
      state: { arrived: false, submitted: false },
    });
  });

  /** A withdrawal to Asset Hub itself, done at the best block with its XCM's block unsettled. */
  const directDone = (): StoredJob => {
    const job = unsettled();
    Object.assign(job, { rail: "direct", done: true, phase: "done" });
    return job;
  };

  it("ticks a done job on until its blocks are final, and no further", async () => {
    mocks.withdrawTickOnce.mockResolvedValue({ step: "done" });
    const engine = await engineWith({ "s-1": directDone() });
    expect(await engine.tickAllWithdraw()).toMatchObject({ ticked: 1, holding: 1 });
    expect(storedJob()).toMatchObject({ done: true, landed: true, phase: "done" });
    mocks.withdrawTickOnce.mockImplementation(async (_input: unknown, state: Blocks) => {
      state.xcmBlock = null;
      state.xcmHash = null;
      return { step: "done" };
    });
    await engine.tickAllWithdraw();
    expect(mocks.withdrawTickOnce).toHaveBeenCalledTimes(2);
    // Final: nothing is left to watch, and the worker is not kept awake for it.
    expect(await engine.tickAllWithdraw()).toMatchObject({ ticked: 0, holding: 0 });
    expect(mocks.withdrawTickOnce).toHaveBeenCalledTimes(2);
    expect(storedJob()).toMatchObject({ done: true, landed: true });
  });

  it("takes a done back when its XCM's block was replaced, and the job is live again", async () => {
    mocks.withdrawTickOnce.mockImplementation(async (_input: unknown, state: Blocks) => {
      Object.assign(state, { submitted: false, arrived: false, xcmBlock: null, xcmHash: null });
      return { step: "convert" };
    });
    const engine = await engineWith({ "s-1": directDone() });
    await engine.tickAllWithdraw();
    expect(storedJob()).toMatchObject({ done: false, landed: false, phase: "convert" });
    // Live again: the next pass sends the XCM once more.
    await engine.tickAllWithdraw();
    expect(mocks.withdrawTickOnce).toHaveBeenCalledTimes(2);
  });

  it("does not call a sale unfundable while an earlier submit may still land", async () => {
    const job = unsold(NOW + 3_600_000);
    job.submitting = { call: "withdraw", at: NOW - 60_000 };
    const engine = await engineWith({ "s-1": job });
    const { CommitmentUnfundableError } = await import("@getsome/withdraw");
    mocks.withdrawTickOnce.mockRejectedValue(new CommitmentUnfundableError(1n, 2n));
    await engine.tickAllWithdraw();
    expect(storedJob().failure).toBeUndefined();
    expect(mocks.startFunding).not.toHaveBeenCalled();
    // Past the submit's mortality nothing more can land: the CASH goes home.
    vi.setSystemTime(NOW + 600_000);
    await engine.tickAllWithdraw();
    expect(storedJob()).toMatchObject({ phase: "failed", failure: "unfundable" });
    expect(mocks.startFunding).toHaveBeenCalledTimes(1);
  });

  it("starts the way home again when its funding job failed, then leaves it stuck for a person", async () => {
    const engine = await engineWith({ "s-1": landedJob() });
    mocks.payRailExact.mockResolvedValue(undefined);
    await engine.tickAllWithdraw();
    expect(mocks.startFunding).toHaveBeenCalledTimes(1);
    mocks.fundingStatus.mockResolvedValue({ phase: "failed", failure: "timeout", claim: null });
    for (let pass = 1; pass <= 3; pass += 1) {
      await engine.tickAllWithdraw();
      expect(mocks.startFunding).toHaveBeenCalledTimes(1 + pass);
      expect(storedJob().residue.rearms).toBe(pass);
    }
    await engine.tickAllWithdraw();
    expect(mocks.startFunding).toHaveBeenCalledTimes(4);
    expect(storedJob().residue.stuck).toBe(true);
    // Every start carried the terms the way home recorded, sized once.
    for (const [params] of mocks.startFunding.mock.calls) {
      expect(params).toMatchObject({ settleAmount: "6540000", remoteFeeBuffer: "1200" });
    }
    expect(mocks.quoteDepositValue).toHaveBeenCalledTimes(1);
  });

  it("sizes the way home again while its funding job waits for a deposit its gate does not take", async () => {
    const engine = await engineWith({ "s-1": landedJob() });
    mocks.payRailExact.mockResolvedValue(undefined);
    await engine.tickAllWithdraw();
    expect(storedJob().residue.terms).toMatchObject({ settleAmount: "6540000" });
    // The price fell before the job's gate took the PAS.
    mocks.fundingStatus.mockResolvedValue({ phase: "await-native", claim: null });
    mocks.quoteDepositValue.mockResolvedValue({ ...VALUE, receive: 6_100_000n });
    mocks.amendFunding.mockResolvedValue({ sessionId: "s-1/residue" });
    await engine.tickAllWithdraw();
    expect(mocks.amendFunding).toHaveBeenCalledTimes(1);
    expect(mocks.amendFunding.mock.calls[0]![0]).toMatchObject({
      sessionId: "s-1/residue",
      burnerAddress: "5Key",
      settleAmount: "6100000",
      remoteFeeBuffer: "1200",
      keepNativeForFees: "150000000",
      tier: "pool",
    });
    expect(storedJob().residue.terms).toMatchObject({ settleAmount: "6100000" });
    // The conversion went out since: the job keeps the terms it was sent on, and so does the way
    // home.
    mocks.quoteDepositValue.mockResolvedValue({ ...VALUE, receive: 5_900_000n });
    mocks.amendFunding.mockResolvedValue({ error: "invalid", reason: "no longer waiting" });
    await engine.tickAllWithdraw();
    expect(storedJob().residue.terms).toMatchObject({ settleAmount: "6100000" });
    expect(storedJob().residueError).toBeUndefined();
    mocks.fundingStatus.mockResolvedValue({ phase: "await-arrival", claim: null });
    await engine.tickAllWithdraw();
    expect(mocks.amendFunding).toHaveBeenCalledTimes(2);
  });

  it("has the way home's job claim the CASH on People once the key holds nothing left to convert", async () => {
    const engine = await engineWith({ "s-1": landedJob() });
    mocks.payRailExact.mockResolvedValue(undefined);
    await engine.tickAllWithdraw();
    mocks.fundingStatus.mockResolvedValue({ phase: "await-native", claim: null });
    mocks.quoteDepositValue.mockResolvedValue(null);
    mocks.keyCash = 10_000n;
    // A job that took its deposit meanwhile keeps the terms it was sent on.
    mocks.amendFunding.mockResolvedValue({ error: "invalid", reason: "no longer waiting" });
    await engine.tickAllWithdraw();
    expect(storedJob().residue.terms).toMatchObject({ settleAmount: "6540000" });
    mocks.amendFunding.mockResolvedValue({ sessionId: "s-1/residue" });
    await engine.tickAllWithdraw();
    // One claim unit, which the CASH on People already meets, and no figure for a gate.
    const amended = mocks.amendFunding.mock.calls[1]![0];
    expect(amended).toMatchObject({ sessionId: "s-1/residue", settleAmount: "10000" });
    expect(amended.remoteFeeBuffer).toBeUndefined();
    expect(storedJob().residue).toMatchObject({ amount: "21000000000", returning: true });
    expect(storedJob().residue.terms).toBeUndefined();
    expect(mocks.cancelFunding).not.toHaveBeenCalled();
    // Claim-only from here: it is not sized again.
    await engine.tickAllWithdraw();
    expect(mocks.amendFunding).toHaveBeenCalledTimes(2);
  });

  it("cancels the way home's job and ends it once the key holds nothing anywhere", async () => {
    const engine = await engineWith({ "s-1": landedJob() });
    mocks.payRailExact.mockResolvedValue(undefined);
    mocks.status.mockResolvedValue({ status: "complete" });
    await engine.tickAllWithdraw();
    await engine.tickAllWithdraw();
    expect(storedJob()).toMatchObject({ done: true, residue: { returning: true } });
    mocks.fundingStatus.mockResolvedValue({ phase: "await-native", claim: null });
    mocks.keyFree = 0n;
    mocks.quoteDepositValue.mockClear();
    // A job that took a deposit meanwhile is not cancelled, and is followed on.
    mocks.cancelFunding.mockResolvedValueOnce({ phase: "swap" });
    await engine.tickAllWithdraw();
    expect(storedJob().residue).toMatchObject({ returning: true });
    mocks.cancelFunding.mockResolvedValue({ phase: "failed", failure: "cancelled" });
    await engine.tickAllWithdraw();
    expect(mocks.cancelFunding).toHaveBeenLastCalledWith({ sessionId: "s-1/residue" });
    expect(mocks.amendFunding).not.toHaveBeenCalled();
    // An empty key is not valued.
    expect(mocks.quoteDepositValue).not.toHaveBeenCalled();
    expect(storedJob().residue).toMatchObject({
      amount: "21000000000",
      returning: false,
      sessionId: "s-1/residue",
    });
    expect(storedJob().residueError).toBeUndefined();
    // Nothing is owed any more: the next pass has no work, and holds no keep-alive.
    expect(await engine.tickAllWithdraw()).toMatchObject({ ticked: 0, holding: 0 });
  });

  it("leaves the way home stuck at once when its program trapped, with no start again", async () => {
    const engine = await engineWith({ "s-1": landedJob() });
    mocks.payRailExact.mockResolvedValue(undefined);
    await engine.tickAllWithdraw();
    expect(mocks.startFunding).toHaveBeenCalledTimes(1);
    // The way home is told apart from a top-up, so a trap on it fails the job.
    expect(mocks.startFunding.mock.calls[0]![0]).toMatchObject({ wayHome: true });
    mocks.fundingStatus.mockResolvedValue({ phase: "failed", failure: "trapped", claim: null });
    await engine.tickAllWithdraw();
    expect(mocks.startFunding).toHaveBeenCalledTimes(1);
    expect(storedJob().residue.stuck).toBe(true);
    expect(storedJob().residue.rearms).toBeUndefined();
  });

  it("notes the way home over once its funding job claimed the funds, and reads it no more", async () => {
    const engine = await engineWith({ "s-1": landedJob() });
    mocks.payRailExact.mockResolvedValue(undefined);
    mocks.status.mockResolvedValue({ status: "complete" });
    await engine.tickAllWithdraw();
    await engine.tickAllWithdraw();
    mocks.fundingStatus.mockResolvedValue({ phase: "done", claim: { phase: "claimed" } });
    await engine.tickAllWithdraw();
    expect(storedJob().residue.returned).toBe(true);
    const reads = mocks.fundingStatus.mock.calls.length;
    await engine.tickAllWithdraw();
    expect(mocks.fundingStatus.mock.calls.length).toBe(reads);
  });

  it("sends the whole key home when this build cannot read the sale", async () => {
    mocks.railFor.mockReturnValue(null);
    const engine = await engineWith({ "s-1": landedJob() });
    await engine.tickAllWithdraw();
    expect(storedJob()).toMatchObject({ phase: "failed", failure: "no-rail" });
    expect(storedJob().residue).toMatchObject({ whole: true, returning: true });
  });

  it("keeps a later deadline a re-sent hand-off brings while a rail tick is reading the provider", async () => {
    const job = landedJob();
    job.leg.handoff = { ...job.leg.handoff, expiresAt: NOW + 1_800_000 };
    const engine = await engineWith({ "s-1": job });
    let release: (value: unknown) => void = () => {};
    mocks.channel.mockImplementation(() => new Promise((resolve) => (release = resolve)));
    mocks.payRailExact.mockResolvedValue(undefined);
    const pass = engine.tickAllWithdraw();
    await vi.waitFor(() => expect(mocks.channel).toHaveBeenCalled());
    const later = NOW + 3_600_000;
    await engine.startWithdraw(handoff({ channel: { ...channel, expiresAt: later } }));
    release({
      depositAddress: DEPOSIT,
      payout: "off-chain",
      expired: false,
      expectedAmount: BigInt(AMOUNT),
    });
    await pass;
    expect(storedJob().leg.handoff.expiresAt).toBe(later);
  });

  it("refuses the stand-in sale's hand-off and the demo skip on a live network", async () => {
    vi.doMock("@getsome/core", async (importOriginal) => {
      const actual = await importOriginal<typeof import("@getsome/core")>();
      return { ...actual, NETWORK: { ...actual.NETWORK, testnet: false } };
    });
    const engine = await engineWith({});
    expect(await engine.startWithdraw(handoff({ meld: { offline: true } }))).toMatchObject({
      error: "invalid",
      reason: expect.stringMatching(/test network/),
    });
    expect(await engine.skipWithdrawRail({ sessionId: "s-1" })).toMatchObject({
      error: "invalid",
      reason: expect.stringMatching(/test network/),
    });
  });
});

describe("a sale that fails before its provider is paid", () => {
  beforeEach(() => {
    mocks.stored.clear();
    for (const fn of [
      mocks.railFor,
      mocks.payRailExact,
      mocks.exactPaymentOut,
      mocks.status,
      mocks.channel,
      mocks.startFunding,
      mocks.withdrawTickOnce,
    ]) {
      fn.mockReset();
    }
    mocks.railFor.mockReturnValue({ status: mocks.status, channel: mocks.channel });
    mocks.exactPaymentOut.mockResolvedValue(false);
    mocks.startFunding.mockResolvedValue({ sessionId: "s-1/residue" });
    mocks.keyFree = 21_000_000_000n;
    mocks.keyCash = 0n;
    mocks.keyReadHangs = false;
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.doUnmock("@getsome/core");
  });

  /** A sale's job the worker failed with `failure`, its funds on the key and nothing paid. */
  const failedWith = (failure: string): StoredJob => ({ ...landedJob(), phase: "failed", failure });

  it("sends the whole key home after any failure but a missed payment, a cancel or an unconfirmed one", async () => {
    for (const failure of [
      "rejected",
      "timeout",
      "no-rail",
      "rail-failed",
      "channel-expired",
      "unfundable",
    ]) {
      mocks.startFunding.mockClear();
      const engine = await engineWith({ "s-1": failedWith(failure) });
      await engine.tickAllWithdraw();
      expect(mocks.startFunding, failure).toHaveBeenCalledTimes(1);
      expect(storedJob().residue, failure).toMatchObject({ whole: true, returning: true });
    }
    for (const failure of ["expired", "cancelled", "unresolved"]) {
      mocks.startFunding.mockClear();
      const engine = await engineWith({ "s-1": failedWith(failure) });
      await engine.tickAllWithdraw();
      expect(mocks.startFunding, failure).not.toHaveBeenCalled();
      expect(storedJob().residue, failure).toBeUndefined();
    }
  });

  it("starts no way home for a key that holds nothing", async () => {
    mocks.keyFree = 0n;
    mocks.keyCash = 0n;
    const engine = await engineWith({ "s-1": failedWith("rejected") });
    await engine.tickAllWithdraw();
    expect(mocks.startFunding).not.toHaveBeenCalled();
    expect(storedJob().residue).toEqual({ whole: true, returning: false });
  });

  it("starts no way home for a key whose fees would take what it holds, with under a claim unit on People", async () => {
    mocks.quoteDepositValue.mockResolvedValue(null);
    mocks.keyCash = 9_999n;
    const engine = await engineWith({ "s-1": failedWith("rejected") });
    await engine.tickAllWithdraw();
    expect(mocks.startFunding).not.toHaveBeenCalled();
    expect(storedJob().residue).toEqual({ whole: true, returning: false });
    expect(await engine.tickAllWithdraw()).toMatchObject({ ticked: 0, holding: 0 });
  });

  it("sends the CASH home from People when the fees would take what is on Asset Hub", async () => {
    mocks.quoteDepositValue.mockResolvedValue(null);
    mocks.keyCash = 99_000_000n;
    const engine = await engineWith({ "s-1": failedWith("rejected") });
    await engine.tickAllWithdraw();
    expect(mocks.startFunding).toHaveBeenCalledTimes(1);
    expect(mocks.startFunding.mock.calls[0]![0]).toMatchObject({ settleAmount: "10000" });
    expect(storedJob().residue).toMatchObject({ whole: true, returning: true });
    expect(storedJob().residue.terms).toBeUndefined();
  });

  it("sends the CASH home from People when nothing reached Asset Hub", async () => {
    mocks.keyFree = 0n;
    mocks.keyCash = 99_000_000n;
    const engine = await engineWith({ "s-1": failedWith("rejected") });
    await engine.tickAllWithdraw();
    expect(mocks.startFunding).toHaveBeenCalledTimes(1);
    // Nothing to convert: one claim unit, which the CASH on People already meets.
    expect(mocks.startFunding.mock.calls[0]![0]).toMatchObject({ settleAmount: "10000" });
    expect(mocks.quoteDepositValue).not.toHaveBeenCalled();
    expect(storedJob().residue).toMatchObject({ whole: true, returning: true });
    expect(storedJob().residue.terms).toBeUndefined();
    // Nor is it sized while its job waits.
    mocks.fundingStatus.mockResolvedValue({ phase: "await-native", claim: null });
    await engine.tickAllWithdraw();
    expect(mocks.amendFunding).not.toHaveBeenCalled();
  });

  it("keeps a sale off the fifteen-minute clock once its PAS has landed", async () => {
    // The adapter is not answering; the sale is held to its own deadline, not to worker time.
    mocks.channel.mockRejectedValue(new Error("adapter down"));
    const job = landedJob();
    job.state.workedMs = 3_600_000;
    job.lastTickAt = NOW - 1_000;
    const engine = await engineWith({ "s-1": job });
    await engine.tickAllWithdraw();
    expect(storedJob().phase).not.toBe("failed");
    expect(storedJob().state.workedMs).toBe(3_600_000);
  });

  it("still times a sale out before its PAS has landed, and sends its funds home", async () => {
    const job = landedJob();
    Object.assign(job, { landed: false, phase: "convert" });
    job.state.workedMs = 3_600_000;
    mocks.withdrawTickOnce.mockResolvedValue({ step: "deliver" });
    const engine = await engineWith({ "s-1": job });
    await engine.tickAllWithdraw();
    expect(storedJob()).toMatchObject({ phase: "failed", failure: "timeout" });
    expect(mocks.startFunding).toHaveBeenCalledTimes(1);
  });

  it("takes a sale with a real adapter on a live network too", async () => {
    vi.doMock("@getsome/core", async (importOriginal) => {
      const actual = await importOriginal<typeof import("@getsome/core")>();
      return { ...actual, NETWORK: { ...actual.NETWORK, testnet: false } };
    });
    const engine = await engineWith({});
    expect(await engine.startWithdraw(handoff())).toMatchObject({ sessionId: "s-1" });
  });
});

describe("a failed sale whose payment may still land", () => {
  beforeEach(() => {
    mocks.stored.clear();
    for (const fn of [mocks.railFor, mocks.exactPaymentOut, mocks.startFunding]) fn.mockReset();
    mocks.startFunding.mockResolvedValue({ sessionId: "s-1/residue" });
    mocks.keyFree = 7_000_000_000n;
    mocks.keyCash = 0n;
    mocks.keyReadHangs = false;
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** Failed while its payment was in flight: nothing knows yet whether the provider was paid. */
  const inFlight = (): StoredJob => {
    const job = { ...landedJob(), phase: "failed", failure: "no-rail" };
    job.leg = {
      ...job.leg,
      exact: { ...job.leg.exact, inFlight: true, balanceBefore: "28000000000" },
    };
    return job;
  };

  it("takes a payment the chain shows landed as paid, and sends only what is left home", async () => {
    mocks.exactPaymentOut.mockResolvedValue(true);
    const engine = await engineWith({ "s-1": inFlight() });
    await engine.tickAllWithdraw();
    expect(storedJob().leg.paid).toBe(true);
    expect(storedJob().residue).toMatchObject({ amount: "7000000000", returning: true });
  });

  it("sends the whole key home once the attempt outlived its mortality unlanded", async () => {
    mocks.exactPaymentOut.mockImplementation(async (_record, _amount, exact) => {
      exact.inFlight = false;
      return false;
    });
    const engine = await engineWith({ "s-1": inFlight() });
    await engine.tickAllWithdraw();
    expect(storedJob().leg.paid).toBe(false);
    expect(storedJob().residue).toMatchObject({ whole: true, returning: true });
  });

  it("waits while the attempt may still land, sending nothing", async () => {
    const engine = await engineWith({ "s-1": inFlight() });
    await engine.tickAllWithdraw();
    expect(mocks.exactPaymentOut).toHaveBeenCalledTimes(1);
    expect(mocks.startFunding).not.toHaveBeenCalled();
    expect(storedJob().residue).toBeUndefined();
  });

  it("stops for a person when the chain contradicts the payment", async () => {
    const { PaymentUnresolvedError } = await import("@getsome/withdraw");
    mocks.exactPaymentOut.mockRejectedValue(
      new PaymentUnresolvedError("nonce moved, balance did not"),
    );
    const engine = await engineWith({ "s-1": inFlight() });
    await engine.tickAllWithdraw();
    expect(storedJob().failure).toBe("unresolved");
    expect(mocks.startFunding).not.toHaveBeenCalled();
  });
});

describe("a sale on the PSM tier, in USDT", () => {
  const USDT_AMOUNT = 20_000_000n;
  const psmJob = (): StoredJob => ({
    ...landedJob(),
    tier: "psm",
    external: "USDT",
    feeRate: 5_000,
    channel: { ...channel, amount: USDT_AMOUNT.toString() },
  });

  beforeEach(() => {
    mocks.stored.clear();
    for (const fn of [
      mocks.railFor,
      mocks.payRailExact,
      mocks.exactPaymentOut,
      mocks.status,
      mocks.channel,
      mocks.startFunding,
      mocks.chooseRoute,
      mocks.withdrawTickOnce,
    ]) {
      fn.mockReset();
    }
    mocks.submits.length = 0;
    mocks.channel.mockResolvedValue({
      depositAddress: DEPOSIT,
      payout: "off-chain",
      expired: false,
      expectedAmount: USDT_AMOUNT,
    });
    mocks.railFor.mockReturnValue({ status: mocks.status, channel: mocks.channel });
    mocks.payRailExact.mockResolvedValue(undefined);
    mocks.exactPaymentOut.mockResolvedValue(false);
    mocks.status.mockResolvedValue({ status: "receiving" });
    mocks.startFunding.mockResolvedValue({ sessionId: "s-1/residue" });
    mocks.chooseRoute.mockResolvedValue({ tier: "psm", external: "USDT", feeRate: 5_000 });
    mocks.keyFree = 0n;
    mocks.keyToken = 27_000_000n;
    mocks.keyNonce = 1;
    mocks.keyReadHangs = false;
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("pays the exact USDT figure through pallet-assets, the fee charged in USDT", async () => {
    const { TOKENS } = await import("@getsome/core");
    const providers = await vi.importActual<typeof import("../worker/src/providers.js")>(
      "../worker/src/providers.js",
    );
    const job = psmJob();
    // The key's first signature on Asset Hub, as the scripted account reports its nonce.
    const exact = { nonce: 1, inFlight: false, balanceBefore: null, anchor: null, rejections: 0 };
    await providers.payRailExact(job, job.leg.handoff, USDT_AMOUNT, exact);
    expect(mocks.submits).toEqual([
      {
        args: { id: 1984, target: { type: "Id", value: DEPOSIT }, amount: USDT_AMOUNT },
        options: {
          asset: TOKENS.USDT.location,
          at: "0xbest",
          nonce: 1,
          mortality: { mortal: true, period: 64 },
        },
      },
    ]);
    expect(exact).toMatchObject({ inFlight: true, balanceBefore: "27000000" });
  });

  it("seats a payment not yet attempted at the key's live nonce, past the redeem it signed", async () => {
    const providers = await vi.importActual<typeof import("../worker/src/providers.js")>(
      "../worker/src/providers.js",
    );
    const job = psmJob();
    mocks.keyNonce = 2;
    const exact = { nonce: 0, inFlight: false, balanceBefore: null, anchor: null, rejections: 0 };
    await providers.payRailExact(job, job.leg.handoff, USDT_AMOUNT, exact);
    expect(mocks.submits).toHaveLength(1);
    expect(mocks.submits[0]!.options).toMatchObject({ nonce: 2 });
    expect(exact).toMatchObject({ nonce: 2, inFlight: true, balanceBefore: "27000000" });
  });

  /** A sale whose CASH is on the key's Asset Hub account, due to pay its provider by `expiresAt`,
   *  with its exit out or not. */
  const atRedeem = (expiresAt: number, redeemSubmitted: boolean): StoredJob => {
    const job = psmJob();
    Object.assign(job, { landed: false, phase: "redeem" });
    job.state = { ...job.state, redeemSubmitted };
    job.channel = { ...job.channel, expiresAt };
    job.leg.handoff = { ...job.leg.handoff, expiresAt };
    return job;
  };

  it("does not redeem for a sale whose time is up while no exit is out, and sends the key home from Asset Hub", async () => {
    const engine = await engineWith({ "s-1": atRedeem(NOW + 60_000, false) });
    await engine.tickAllWithdraw();
    expect(mocks.withdrawTickOnce).not.toHaveBeenCalled();
    expect(storedJob()).toMatchObject({ phase: "failed", failure: "channel-expired" });
    expect(storedJob().residue).toMatchObject({ whole: true, returning: true });
    expect(mocks.startFunding).toHaveBeenCalledTimes(1);
  });

  it("lets a sale's exit that is out settle, whatever the clock says", async () => {
    mocks.withdrawTickOnce.mockResolvedValue({ step: "redeem", submitted: false });
    const engine = await engineWith({ "s-1": atRedeem(NOW + 60_000, true) });
    await engine.tickAllWithdraw();
    expect(mocks.withdrawTickOnce).toHaveBeenCalledTimes(1);
    expect(storedJob()).toMatchObject({ phase: "redeem" });
    expect(storedJob().failure).toBeUndefined();
    expect(mocks.startFunding).not.toHaveBeenCalled();
  });

  it("sends the USDT residue home on the mint route the worker chose for it", async () => {
    mocks.quoteDepositValue.mockResolvedValue({
      receive: 26_800_000n,
      remoteFeeBuffer: 1_200n,
      keepNativeForFees: 0n,
      quotedDeposit: 27_000_000n,
    });
    const engine = await engineWith({ "s-1": psmJob() });
    await engine.tickAllWithdraw();
    expect(mocks.payRailExact).toHaveBeenCalledTimes(1);
    expect(mocks.chooseRoute).toHaveBeenCalledTimes(1);
    expect(mocks.chooseRoute.mock.calls[0]![1]).toEqual({
      direction: "mint",
      internalAmount: 27_000_000n,
      deposit: "USDT",
    });
    expect(mocks.startFunding).toHaveBeenCalledTimes(1);
    expect(mocks.startFunding.mock.calls[0]![0]).toMatchObject({
      sessionId: "s-1/residue",
      burnerAddress: "5Key",
      tier: "psm",
      external: "USDT",
      feeRate: 5_000,
      // The fixed-rate gate takes the deposit that was valued.
      settleAmount: "26800000",
      quotedDeposit: "27000000",
      quoteFloorPct: 0.5,
      claimIdOffset: 1_000_000,
    });
    expect(storedJob().residue).toEqual({
      amount: "27000000",
      returning: true,
      sessionId: "s-1/residue",
      route: { tier: "psm", external: "USDT", feeRate: 5_000 },
      terms: {
        settleAmount: "26800000",
        remoteFeeBuffer: "1200",
        keepNativeForFees: "0",
        quotedDeposit: "27000000",
      },
    });
  });

  it("keeps a USDT residue under a tenth of a dollar, choosing no route for it", async () => {
    mocks.keyToken = 99_999n;
    const engine = await engineWith({ "s-1": psmJob() });
    await engine.tickAllWithdraw();
    expect(mocks.chooseRoute).not.toHaveBeenCalled();
    expect(mocks.startFunding).not.toHaveBeenCalled();
    expect(storedJob().residue).toEqual({ amount: "99999", returning: false });
  });
});

describe("a direct withdrawal held to the least its destination may receive", () => {
  beforeEach(() => {
    mocks.stored.clear();
    mocks.startFunding.mockReset();
    mocks.startFunding.mockResolvedValue({ sessionId: "s-1/residue" });
    mocks.withdrawTickOnce.mockReset();
    // The CASH is still on the key on People; nothing of it reached Asset Hub.
    mocks.keyFree = 0n;
    mocks.keyToken = 0n;
    mocks.keyCash = 99_000_000n;
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const { channel: _channel, meld: _meld, ...sale } = handoff();
  const direct = { ...sale, rail: "direct", landingHex: hash32(0xaa), minLanding: "19000000000" };

  /** The job between the swap and the XCM, as stored between wakes. */
  const converting = (): StoredJob => ({
    v: 1,
    ...direct,
    phase: "convert",
    landed: false,
    done: false,
    createdAt: NOW - DAY,
    armedAt: NOW - DAY,
    lastTickAt: null,
    state: { attempts: 1, rejections: 0, submitted: false, fundsSeenAt: NOW - DAY, workedMs: 0 },
    leg: { handoff: null, paid: false, reading: null },
    txs: [],
  });

  it("hands the message leg the hand-off's minimum, and sends the key home whole when it can no longer land", async () => {
    const { CommitmentUnfundableError } = await import("@getsome/withdraw");
    let held: bigint | undefined;
    mocks.withdrawTickOnce.mockImplementation(
      async (input: { minLanding: () => Promise<bigint> }) => {
        held = await input.minLanding();
        throw new CommitmentUnfundableError(held - 1n, held);
      },
    );
    const engine = await engineWith({ "s-1": converting() });
    await engine.tickAllWithdraw();
    expect(held).toBe(19_000_000_000n);
    expect(storedJob()).toMatchObject({ phase: "failed", failure: "unfundable" });
    expect(mocks.startFunding).toHaveBeenCalledTimes(1);
    expect(storedJob().residue).toMatchObject({ whole: true, returning: true });
    // Over for good: a re-sent hand-off does not send it out again.
    expect(await engine.startWithdraw(direct)).toMatchObject({ phase: "failed" });
    await engine.tickAllWithdraw();
    expect(mocks.withdrawTickOnce).toHaveBeenCalledTimes(1);
  });

  it("sends home what a sale that missed its floor left on the key's Asset Hub account: the CASH, ahead of the native that travelled with it, or the native a stable's first hop bought", async () => {
    const { CommitmentUnfundableError } = await import("@getsome/withdraw");
    mocks.withdrawTickOnce.mockRejectedValue(new CommitmentUnfundableError(0n, 19_000_000_000n));
    mocks.keyCash = 0n;
    const missed = [
      [{}, { cash: 4_995_779n, native: 2_000_000_000n }, { tier: "dotusd" }],
      [{ external: "USDC" }, { cash: 0n, native: 24_220_959_884n }, { tier: "pool" }],
    ] as const;
    for (const [sale, onKey, route] of missed) {
      mocks.keyToken = onKey.cash;
      mocks.keyFree = onKey.native;
      const engine = await engineWith({ "s-1": { ...converting(), ...sale } });
      await engine.tickAllWithdraw();
      expect(storedJob().residue, route.tier).toMatchObject({ whole: true, returning: true });
      expect(storedJob().residue.route, route.tier).toEqual(route);
    }
  });

  it("leaves the key where it is after any other failure, for the user to send again", async () => {
    for (const failure of ["rejected", "timeout", "held"]) {
      const engine = await engineWith({ "s-1": { ...converting(), phase: "failed", failure } });
      expect(await engine.tickAllWithdraw(), failure).toMatchObject({ ticked: 0 });
      expect(mocks.startFunding, failure).not.toHaveBeenCalled();
      expect(storedJob().residue, failure).toBeUndefined();
    }
  });
});
