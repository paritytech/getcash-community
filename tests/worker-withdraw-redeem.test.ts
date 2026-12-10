// The worker's redeem step, offline: the chains are scripted through the clients the engine opens,
// the tick and the records are real. What this pins is the glue the tick's own tests cannot see:
// the exit is signed at the key's Asset Hub nonce with Asset Hub's anchor, not People's, the
// exit's state, nonce and anchor included, is persisted and read back, the user's switch makes
// the same step sell on the pool, an exit that cannot land the least the withdrawal is held to is
// not signed, and a direct withdrawal's wait for the PSM's room ends in the hold.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AccountId } from "polkadot-api";
import { TOKENS } from "@getsome/core";
import { PAY_MORTAL_PERIOD } from "@getsome/withdraw";

const mocks = vi.hoisted(() => ({
  stored: new Map<string, unknown>(),
  /** Pallet-assets holdings on Asset Hub, by `${assetId}:${ss58}`. */
  holdings: new Map<string, bigint>(),
  /** The PSM's debt against USDT: the room for a redeem. */
  psmDebt: 0n,
  /** The key's nonce on Asset Hub. */
  keyNonce: 0,
  /** Asset Hub's finalized head, and the hash it holds for the block the exit was seen in. */
  finalizedAh: 5,
  exitBlockHash: "0xblock-7",
  /** The transactions the key signed on Asset Hub. */
  submits: [] as { pallet: string; name: string; args: unknown; options: unknown }[],
}));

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

vi.mock("../worker/src/providers.js", () => ({ PAY_TIMEOUT_MS: 300_000, railFor: vi.fn() }));

// How the CASH moves to Asset Hub is the chains' answer; the XCM has left already here.
vi.mock("@getsome/funding", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  chooseCashTransfer: async () => "teleport",
}));

// Two chains, told apart by what the engine asks for: People holds nothing of the key's any
// more; Asset Hub holds its CASH, prices the exit's fee, has room in the PSM and a pool at a
// fixed rate, and takes whatever the key signs.
vi.mock("../worker/src/shared.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../worker/src/shared.js")>();
  const { bestBlockWatch } = await import("@getsome/testing");
  const assetHubTx = (pallet: string, name: string) => (args: unknown) => ({
    decodedCall: { type: pallet, value: { type: name, value: args } },
    getEstimatedFees: async () => 10_000_000n,
    signSubmitAndWatch: bestBlockWatch(async (_signer: unknown, options: unknown) => {
      mocks.submits.push({ pallet, name, args, options });
      return { ok: true, txHash: "0x1", block: { number: 7, hash: "0xblock-7" } };
    }),
  });
  const assetHubApi = {
    tx: {
      Psm: { redeem: assetHubTx("Psm", "redeem") },
      Assets: { transfer_all: assetHubTx("Assets", "transfer_all") },
      Utility: { batch_all: assetHubTx("Utility", "batch_all") },
      AssetConversion: {
        swap_exact_tokens_for_tokens: assetHubTx("AssetConversion", "swap_exact_tokens_for_tokens"),
      },
    },
    query: {
      Psm: {
        PsmDebt: { getValue: async () => mocks.psmDebt },
        ExternalAssets: { getValue: async () => ({ status: { type: "AllEnabled" } }) },
        Psm: { getValue: async () => ({ min_swap_amount: 1_000_000n }) },
      },
      System: {
        Account: { getValue: async () => ({ nonce: mocks.keyNonce, data: { free: 0n } }) },
        Number: { getValue: async () => mocks.finalizedAh },
        BlockHash: { getValue: async () => mocks.exitBlockHash },
      },
      Assets: {
        Asset: {
          getValue: async (id: number) => ({ min_balance: id === 1984 ? 70_000n : 1n }),
        },
        Account: {
          getValue: async (id: number, address: string) => {
            const balance = mocks.holdings.get(`${id}:${address}`);
            return balance === undefined ? undefined : { balance };
          },
        },
      },
    },
    apis: {
      AssetConversionApi: {
        // CASH, local to Asset Hub, sells for ten thousand times its units in the native's;
        // the native sells for a stable at 0.38 per CASH it came from.
        quote_price_exact_tokens_for_tokens: async (
          give: { parents: number },
          _want: unknown,
          amountIn: bigint,
        ) => (give.parents === 0 ? amountIn * 10_000n : ((amountIn / 10_000n) * 38n) / 100n),
        // The exit's dispatch fee, priced in CASH.
        quote_price_tokens_for_exact_tokens: async () => 3_251n,
      },
      DryRunApi: {
        dry_run_call: async () => ({
          success: true,
          value: { execution_result: { success: true, value: {} } },
        }),
      },
    },
  };
  const peopleApi = {
    query: {
      Assets: { Account: { getValue: async () => ({ balance: 0n }) } },
      System: { Account: { getValue: async () => ({ data: { free: 0n } }) } },
    },
    constants: { Balances: { ExistentialDeposit: async () => 1_000_000_000n } },
  };
  return {
    ...actual,
    keypairFor: async () => ({ address: "5Key", signer: {} }),
    connectChain: async (_genesis: string, what: string) => ({
      getBestBlocks: async () => [
        { hash: what === "asset hub" ? "0xah-best" : "0xpeople-best", number: 1 },
      ],
      getFinalizedBlock: async () => ({ number: mocks.finalizedAh }),
      getTypedApi: () => (what === "asset hub" ? assetHubApi : peopleApi),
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
const NOW = Date.UTC(2026, 9, 7, 12, 0, 0);
const DAY = 86_400_000;
/** The engine's bound on a direct withdrawal's wait for the PSM's room. */
const RUN_TIMEOUT_MS = 900_000;
const KEY_HEX = hash32(0x07);
const LANDING_HEX = hash32(0xaa);
const LANDING_SS58 = AccountId().dec(LANDING_HEX);
const KEY_SS58 = AccountId().dec(KEY_HEX);
const CASH_ID = TOKENS.CASH.assetHubId;
const USDT_ID = TOKENS.USDT.assetHubId;

/** A PSM-tier withdrawal to a USDT address whose XCM has left People: the CASH is due on the
 *  key's own Asset Hub account, its exit next, held to `minLanding` USDT at least. The pool's is
 *  the switch's own, beside a hand-off's that only the redeem can land. */
function convertingJob(exit?: "psm" | "pool", minLanding = "3000000"): StoredJob {
  return {
    v: 1,
    sessionId: "s-1",
    label: "wd:eph:usdt-assethub:1",
    keyAddress: "5Key",
    keyPublicKeyHex: KEY_HEX,
    amount: "10500000",
    destination: { chain: "Asset Hub", asset: "USDT", address: LANDING_SS58 },
    landingHex: LANDING_HEX,
    rail: "direct",
    tier: "psm",
    external: "USDT",
    feeRate: 5_000,
    ...(exit === "pool" ? { minLanding: "9000000", poolMinLanding: minLanding } : { minLanding }),
    assetHubGenesis: hash32(0x11),
    peopleGenesis: hash32(0x22),
    peopleParaId: 1004,
    assetHubParaId: 1000,
    poolAccount: "5Pool",
    slippagePct: 5,
    paymentExpiresAt: NOW + DAY,
    phase: "await-arrival",
    landed: false,
    done: false,
    createdAt: NOW - 60_000,
    armedAt: NOW - 60_000,
    lastTickAt: NOW - 10_000,
    state: {
      attempts: 2,
      rejections: 0,
      submitted: true,
      destinationBefore: null,
      expectedLanding: null,
      fundsSeenAt: NOW - 60_000,
      psmRefusals: 0,
      waitingSince: null,
      ...(exit === undefined ? {} : { exit }),
      workedMs: 0,
    },
    leg: { handoff: null, paid: false, reading: null },
    txs: [],
  };
}

async function engineWith(job: StoredJob): Promise<Engine> {
  mocks.stored.set(WITHDRAW_KEY, { "s-1": job });
  vi.resetModules();
  return await import("../worker/src/withdraw-engine.js");
}

const storedJob = (): StoredJob =>
  (mocks.stored.get(WITHDRAW_KEY) as Record<string, StoredJob>)["s-1"]!;

const hold = (id: number, ss58: string, balance: bigint) =>
  mocks.holdings.set(`${id}:${ss58}`, balance);

/** The exit's options: the fee in CASH, anchored on Asset Hub, signed at the key's nonce there
 *  and mortal. */
const EXIT_OPTIONS = {
  asset: TOKENS.CASH.location,
  at: "0xah-best",
  nonce: 0,
  mortality: { mortal: true, period: PAY_MORTAL_PERIOD },
};
/** The exit's second call: everything the key holds of USDT, sent on to the destination. */
const USDT_SENT_ON = {
  type: "Assets",
  value: {
    type: "transfer_all",
    value: { id: USDT_ID, dest: { type: "Id", value: LANDING_SS58 }, keep_alive: false },
  },
};
/** What 10 CASH on the key leaves for the exit once the fee's margin (3,577) and the account's
 *  minimum (1) stay behind. */
const CASH_IN = 9_996_422n;

describe("the worker's redeem step", () => {
  beforeEach(() => {
    mocks.stored.clear();
    mocks.holdings.clear();
    mocks.submits.length = 0;
    mocks.psmDebt = 500_000_000n;
    mocks.keyNonce = 0;
    mocks.finalizedAh = 5;
    mocks.exitBlockHash = "0xblock-7";
    hold(CASH_ID, KEY_SS58, 10_000_000n);
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("redeems the CASH on the key through the PSM, signed with Asset Hub's anchor, and reads the landing", async () => {
    const engine = await engineWith(convertingJob());
    await engine.tickAllWithdraw();
    expect(mocks.submits).toEqual([
      {
        pallet: "Utility",
        name: "batch_all",
        args: {
          calls: [
            {
              type: "Psm",
              value: {
                type: "redeem",
                value: {
                  internal_asset: TOKENS.CASH.location,
                  external_asset: TOKENS.USDT.location,
                  internal_amount: CASH_IN,
                  max_fee: 5_000,
                },
              },
            },
            USDT_SENT_ON,
          ],
        },
        options: EXIT_OPTIONS,
      },
    ]);
    expect(storedJob()).toMatchObject({
      phase: "redeem",
      landed: false,
      done: false,
      state: {
        attempts: 3,
        exit: "psm",
        redeemSubmitted: true,
        redeemNonce: 0,
        redeemAnchor: 1,
        // The best block the exit was seen in, kept until the finalized chain settles it.
        redeemBlock: 7,
        redeemHash: "0xblock-7",
        destinationBefore: "0",
        expectedLanding: "9946439",
        waitingSince: null,
      },
      txs: [{ call: "redeem", txHash: "0x1", block: 7 }],
    });

    // The redeem landed: the key signed past the exit's nonce and keeps its dust, the destination
    // has the net.
    mocks.keyNonce = 1;
    hold(CASH_ID, KEY_SS58, 327n);
    hold(USDT_ID, LANDING_SS58, 9_946_439n);
    await engine.tickAllWithdraw();
    expect(mocks.submits).toHaveLength(1);
    // Done at the best block, and watched on until the exit's block is final. What arrived is
    // kept on the job, where the page reads it for the success screen.
    expect(storedJob()).toMatchObject({
      phase: "done",
      landed: true,
      done: true,
      state: { arrived: true, redeemBlock: 7, received: "9946439" },
    });
    expect(await engine.tickAllWithdraw()).toMatchObject({ ticked: 1 });
    expect(storedJob().state.redeemBlock).toBe(7);
    // The finalized chain is past the block and holds it: let go, and the job is ticked no more.
    mocks.finalizedAh = 8;
    await engine.tickAllWithdraw();
    expect(storedJob()).toMatchObject({ done: true, state: { arrived: true, redeemBlock: null } });
    expect(await engine.tickAllWithdraw()).toMatchObject({ ticked: 0 });
    expect(mocks.submits).toHaveLength(1);
    // The page is told what the destination received: the redeem's net.
    expect(await engine.withdrawStatus({ sessionId: "s-1" })).toMatchObject({
      received: "9946439",
    });
  });

  it("takes the done back when the exit's block was replaced and nothing holds the exit, and redeems again at the same nonce once its mortality is out", async () => {
    const engine = await engineWith(convertingJob());
    await engine.tickAllWithdraw();
    expect(storedJob().state.redeemCashIn).toBe(String(CASH_IN));
    mocks.keyNonce = 1;
    hold(CASH_ID, KEY_SS58, 327n);
    hold(USDT_ID, LANDING_SS58, 9_946_439n);
    await engine.tickAllWithdraw();
    expect(storedJob()).toMatchObject({ done: true, landed: true });
    // A fork replaced the exit's block: the CASH is back on the key, which never signed there.
    mocks.keyNonce = 0;
    hold(CASH_ID, KEY_SS58, 10_000_000n);
    mocks.holdings.delete(`${USDT_ID}:${LANDING_SS58}`);
    mocks.finalizedAh = 8;
    mocks.exitBlockHash = "0xfork-7";
    await engine.tickAllWithdraw();
    // The copy that went out may still land: nothing is signed while its mortality runs.
    expect(mocks.submits).toHaveLength(1);
    expect(storedJob()).toMatchObject({
      phase: "redeem",
      done: false,
      landed: false,
      state: { arrived: false, redeemSubmitted: true, redeemNonce: 0, redeemBlock: null },
    });
    // Past it: signed afresh at the same nonce.
    mocks.finalizedAh = 1 + PAY_MORTAL_PERIOD + 1;
    await engine.tickAllWithdraw();
    expect(mocks.submits).toHaveLength(2);
    expect(mocks.submits[1]!.options).toEqual(EXIT_OPTIONS);
    expect(storedJob()).toMatchObject({
      phase: "redeem",
      state: { arrived: false, redeemSubmitted: true, redeemNonce: 0 },
    });
  });

  it("holds a direct withdrawal that has waited for the PSM's room for the run bound, and leaves a sale's wait to its own deadline", async () => {
    mocks.psmDebt = 0n;
    const waitingSince = NOW - RUN_TIMEOUT_MS;
    const waiting = (): StoredJob => {
      const job = convertingJob();
      return { ...job, state: { ...job.state, waitingSince } };
    };
    const engine = await engineWith(waiting());
    await engine.tickAllWithdraw();
    expect(storedJob()).toMatchObject({ phase: "redeem", state: { waitingSince } });
    vi.setSystemTime(NOW + 1);
    await engine.tickAllWithdraw();
    expect(storedJob()).toMatchObject({ phase: "failed", failure: "held" });

    const sale = await engineWith({
      ...waiting(),
      rail: "meld",
      channel: { expiresAt: NOW + DAY },
    });
    await sale.tickAllWithdraw();
    expect(storedJob()).toMatchObject({ phase: "redeem", state: { waitingSince } });
    expect(storedJob().failure).toBeUndefined();
    expect(mocks.submits).toEqual([]);
  });

  it("sells the CASH on the pool from the same step once the user chose it", async () => {
    const engine = await engineWith(convertingJob("pool"));
    await engine.tickAllWithdraw();
    expect(mocks.submits).toEqual([
      {
        pallet: "Utility",
        name: "batch_all",
        args: {
          calls: [
            {
              type: "AssetConversion",
              value: {
                type: "swap_exact_tokens_for_tokens",
                value: {
                  path: [TOKENS.CASH.location, TOKENS.PAS.location, TOKENS.USDT.location],
                  amount_in: CASH_IN,
                  amount_out_min: 3_608_708n,
                  send_to: KEY_SS58,
                  keep_alive: false,
                },
              },
            },
            USDT_SENT_ON,
          ],
        },
        options: EXIT_OPTIONS,
      },
    ]);
    expect(storedJob()).toMatchObject({
      phase: "redeem",
      state: { exit: "pool", redeemSubmitted: true, expectedLanding: "3608708" },
      txs: [{ call: "pool-exit", txHash: "0x1", block: 7 }],
    });
  });

  it("signs no exit that would land less than it is held to: the redeem ends the job for its key to go home, the pool leaves it held with the exit the PSM's again", async () => {
    // One unit over what each exit pays: the redeem's net, and the pool's floor.
    for (const [exit, minLanding, failure] of [
      ["psm", "9946440", "unfundable"],
      ["pool", "3608709", "held"],
    ] as const) {
      const engine = await engineWith(convertingJob(exit, minLanding));
      await engine.tickAllWithdraw();
      expect(mocks.submits, exit).toEqual([]);
      expect(storedJob(), exit).toMatchObject({
        phase: "failed",
        failure,
        state: { exit: "psm", redeemSubmitted: false },
      });
    }
  });
});
