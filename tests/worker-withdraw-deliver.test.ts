// The worker's delivery of a direct withdrawal, offline: the message leg and the funding engine
// are scripted, Asset Hub is a scripted account for the key, and the engine, the delivery and the
// hand that pays are real.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { AccountId } from "polkadot-api";
import { PAY_MORTAL_PERIOD } from "@getsome/withdraw";

const mocks = vi.hoisted(() => ({
  stored: new Map<string, unknown>(),
  /** The message leg's inputs, tick by tick. */
  ticks: [] as { destinationHex: string; minLanding: () => Promise<bigint> }[],
  /** What the message leg saw land on its destination. */
  landed: 0n,
  /** The People block the message was seen in, null once it is final. */
  xcmBlock: 500 as number | null,
  /** The key's native and nonce on Asset Hub, per head. */
  key: { best: { free: 0n, nonce: 0 }, finalized: { free: 0n, nonce: 0 } },
  /** Asset Hub's finalized head, and the hash it holds for the block the transfer was seen in. */
  finalized: 5,
  transferBlockHash: "0xblock-7",
  submits: [] as { args: { value: bigint }; options: unknown }[],
  startFunding: vi.fn(),
}));

/** The transfer's fee and the existential deposit: with the fee's quarter of headroom, its cost. */
const FEE = 8_000_000n;
const ED = 100_000_000n;
const COST = (FEE * 125n) / 100n + ED;

vi.mock("../worker/src/host.js", () => ({
  deriveEntropy: vi.fn(),
  getHostProvider: vi.fn(),
  getHostLocalStorage: async () => ({
    readJSON: async (key: string) => mocks.stored.get(key) ?? null,
    writeJSON: async (key: string, value: unknown) => {
      mocks.stored.set(key, JSON.parse(JSON.stringify(value)));
    },
  }),
}));

vi.mock("../worker/src/engine.js", () => ({
  CLAIM_UNIT: 10_000n,
  startFunding: mocks.startFunding,
  fundingStatus: vi.fn(),
  amendFunding: vi.fn(),
  cancelFunding: vi.fn(),
}));

// The message leg is scripted: it reports the landing it was asked to watch for.
vi.mock("@getsome/withdraw", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  withdrawTickOnce: async (input: (typeof mocks.ticks)[number], state: object) => {
    mocks.ticks.push(input);
    Object.assign(state, {
      submitted: true,
      arrived: true,
      destinationBefore: 0n,
      received: mocks.landed,
      fundsSeenAt: 1,
      xcmBlock: mocks.xcmBlock,
      xcmHash: mocks.xcmBlock === null ? null : "0xpeople-500",
    });
    return { step: "done", balances: { cash: 0n, pas: 0n }, submitted: false };
  },
}));

vi.mock("@getsome/funding", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  chooseCashTransfer: async () => "teleport",
  quoteDepositValue: async () => ({ receive: 1n, remoteFeeBuffer: 0n, keepNativeForFees: 0n }),
}));

// One scripted chain serves both clients: the key's account per head on Asset Hub, a transfer
// that moves its value and fee off the best head, and no CASH left on People.
vi.mock("../worker/src/shared.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../worker/src/shared.js")>();
  const { bestBlockWatch } = await import("@getsome/testing");
  const api = {
    tx: {
      Balances: {
        transfer_keep_alive: (args: { value: bigint }) => ({
          decodedCall: { transfer: args },
          getEstimatedFees: async () => FEE,
          signSubmitAndWatch: bestBlockWatch(async (_signer: unknown, options: unknown) => {
            mocks.submits.push({ args, options });
            const { free, nonce } = mocks.key.best;
            mocks.key.best = { free: free - args.value - FEE, nonce: nonce + 1 };
            return { ok: true, txHash: "0xpaid", block: { number: 7, hash: "0xblock-7" } };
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
      Assets: { Account: { getValue: async () => ({ balance: 0n }) } },
      System: {
        Account: {
          getValue: async (_who: string, { at }: { at: "best" | "finalized" }) => {
            const { free, nonce } = mocks.key[at];
            return { nonce, data: { free, frozen: 0n, reserved: 0n } };
          },
        },
        Number: { getValue: async () => mocks.finalized },
        BlockHash: { getValue: async () => mocks.transferBlockHash },
      },
    },
    constants: { Balances: { ExistentialDeposit: async () => ED } },
  };
  return {
    ...actual,
    keypairFor: async () => ({ address: "5Key", signer: {} }),
    connectChain: async () => ({
      getBestBlocks: async () => [{ hash: "0xbest", number: 6 }],
      getFinalizedBlock: async () => ({ number: mocks.finalized }),
      getTypedApi: () => api,
      destroy: () => {},
    }),
  };
});

vi.mock("@polkadot-api/descriptors", () => ({
  paseo_next_v2: { fake: "asset-hub" },
  paseo_people_next: { fake: "people" },
}));

type StoredJob = Record<string, any>;

const WITHDRAW_KEY = "getsome.withdraw.jobs";
const hash32 = (fill: number) => `0x${fill.toString(16).padStart(2, "0").repeat(32)}`;
const KEY_HEX = hash32(0x07);
const USER_HEX = hash32(0xaa);
const USER_SS58 = AccountId().dec(USER_HEX);
/** The least the user confirmed, and what the sale lands on the key. */
const MIN = 20_000_000_000n;
const LANDED = 20_500_000_000n;
const SENT = LANDED - COST;

/** A direct hand-off to the user's address, through `sale`. */
const handoff = (sale: Record<string, unknown>) => ({
  sessionId: "s-1",
  label: "wd:eph:pas-assethub:1",
  keyAddress: "5Key",
  keyPublicKeyHex: KEY_HEX,
  amount: "10500000",
  destination: { chain: "Asset Hub", asset: "PAS", address: USER_SS58 },
  landingHex: USER_HEX,
  rail: "direct",
  minLanding: MIN.toString(),
  assetHubGenesis: hash32(0x11),
  peopleGenesis: hash32(0x22),
  peopleParaId: 1004,
  assetHubParaId: 1000,
  poolAccount: "5Pool",
  slippagePct: 1,
  paymentExpiresAt: Date.now() + 3_600_000,
  ...sale,
});

const storedJob = (): StoredJob =>
  (mocks.stored.get(WITHDRAW_KEY) as Record<string, StoredJob>)["s-1"]!;

/** A fresh engine module, over the stored jobs. */
async function freshEngine() {
  vi.resetModules();
  return await import("../worker/src/withdraw-engine.js");
}

type Engine = Awaited<ReturnType<typeof freshEngine>>;
const statusOf = (engine: Engine) => engine.withdrawStatus({ sessionId: "s-1" });

/** A fresh engine holding the hand-off's job, `landed` of the native on the key at both heads. */
async function started(sale: Record<string, unknown>, landed = LANDED) {
  mocks.landed = landed;
  mocks.key = { best: { free: landed, nonce: 0 }, finalized: { free: landed, nonce: 0 } };
  const engine = await freshEngine();
  await engine.startWithdraw(JSON.stringify(handoff(sale)));
  return engine;
}

const TRANSFER = {
  args: { dest: { type: "Id", value: USER_SS58 }, value: SENT },
  options: { at: "0xbest", nonce: 0, mortality: { mortal: true, period: PAY_MORTAL_PERIOD } },
};

describe("the worker's delivery of a direct withdrawal", () => {
  beforeEach(() => {
    mocks.stored.clear();
    mocks.ticks.length = 0;
    mocks.submits.length = 0;
    mocks.finalized = 5;
    mocks.xcmBlock = 500;
    mocks.transferBlockHash = "0xblock-7";
    mocks.startFunding.mockReset().mockResolvedValue({});
  });

  it("lands on the key, held to the user's minimum and the transfer's cost, and sends on all but that cost", async () => {
    const engine = await started({ tier: "pool" });
    await engine.tickAllWithdraw();
    expect(mocks.ticks[0]!.destinationHex).toBe(KEY_HEX);
    expect(await mocks.ticks[0]!.minLanding()).toBe(MIN + COST);
    expect(mocks.submits).toEqual([TRANSFER]);
    expect(storedJob()).toMatchObject({
      deliver: true,
      phase: "done",
      landed: true,
      done: true,
      leg: { paid: true, amount: SENT.toString(), exact: { seen: { number: 7 } } },
      txs: [{ call: "pay", txHash: "0xpaid", block: 7, ok: true }],
    });
    expect(await statusOf(engine)).toMatchObject({
      done: true,
      received: SENT.toString(),
      residue: null,
    });
  });

  it("sends nothing under the user's minimum once the landing is final, and the key goes home whole", async () => {
    mocks.xcmBlock = null;
    const engine = await started({ tier: "pool" }, MIN + COST - 1n);
    await engine.tickAllWithdraw();
    expect(mocks.submits).toEqual([]);
    expect(storedJob()).toMatchObject({
      phase: "failed",
      failure: "unfundable",
      done: false,
      residue: { whole: true, returning: true },
    });
    expect(mocks.startFunding).toHaveBeenCalledTimes(1);
  });

  it("waits for a landing that is off the key's best head and not final, giving nothing up", async () => {
    const engine = await started({ tier: "pool" });
    mocks.key.best = { free: 0n, nonce: 0 };
    await engine.tickAllWithdraw();
    expect(mocks.submits).toEqual([]);
    expect(storedJob()).toMatchObject({ phase: "deliver", landed: true, done: false });
    expect(storedJob().lastError).toMatch(/waiting for the landing/);
  });

  it("is live again when the transfer's block is replaced, and pays again at the same nonce, never twice", async () => {
    const engine = await started({ tier: "pool" });
    await engine.tickAllWithdraw();
    // A fork replaced the block: the funds are back on the key, which never signed there.
    mocks.key.best = { free: LANDED, nonce: 0 };
    mocks.finalized = 8;
    mocks.transferBlockHash = "0xfork-7";
    await engine.tickAllWithdraw();
    expect(storedJob()).toMatchObject({ phase: "deliver", done: false, leg: { paid: false } });
    expect(await statusOf(engine)).toMatchObject({ done: false, received: null });

    await engine.tickAllWithdraw();
    expect(mocks.submits).toEqual([TRANSFER, TRANSFER]);
    expect(storedJob()).toMatchObject({ phase: "done", done: true, leg: { paid: true } });
    // The block stands: the transfer is final, the landing with it, and nothing is left to do.
    mocks.transferBlockHash = "0xblock-7";
    await engine.tickAllWithdraw();
    expect(storedJob()).toMatchObject({
      done: true,
      leg: { paid: true, exact: { seen: null } },
      state: { xcmBlock: null },
    });
    expect(await engine.tickAllWithdraw()).toMatchObject({ ticked: 0 });
    expect(mocks.submits).toHaveLength(2);
  });

  it("leaves a PSM-tier job, and one stored without the mark, to end with the message", async () => {
    const unmarked = (job: StoredJob) => {
      const { deliver: _mark, ...rest } = job;
      return { ...rest, leg: { handoff: null, paid: false, reading: null } };
    };
    for (const [sale, strip] of [
      [{ tier: "psm", external: "USDT", feeRate: 5_000 }, false],
      [{ tier: "pool" }, true],
    ] as const) {
      mocks.stored.clear();
      mocks.ticks.length = 0;
      let engine = await started(sale);
      if (strip) {
        mocks.stored.set(WITHDRAW_KEY, { "s-1": unmarked(storedJob()) });
        engine = await freshEngine();
      }
      expect(storedJob().deliver).toBeUndefined();
      await engine.tickAllWithdraw();
      expect(mocks.ticks[0]!.destinationHex).toBe(USER_HEX);
      expect(await mocks.ticks[0]!.minLanding()).toBe(MIN);
      expect(mocks.submits).toEqual([]);
      expect(storedJob()).toMatchObject({ phase: "done", landed: true, done: true });
      expect(await statusOf(engine)).toMatchObject({ received: LANDED.toString() });
    }
  });
});
