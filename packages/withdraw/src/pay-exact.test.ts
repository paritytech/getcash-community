// The exact payment over a scripted Asset Hub: one transfer of the quoted figure at the key's
// nonce, persisted before it leaves; a lost answer read back from the nonce and the balance; the
// cases the chain cannot decide stopping instead of paying again; refusals moving the nonce on;
// a payment that empties the key read from what the key still holds.

import { describe, expect, it } from "vitest";
import { TOKENS } from "@getsome/core";
import { bestBlockWatch } from "@getsome/testing";
import {
  exactPaymentCost,
  exactPaymentFloor,
  exactPaymentLanded,
  freshExactPayState,
  payExactOnce,
  PaymentUnresolvedError,
  type ExactPayInput,
  type ExactPayState,
} from "./pay-exact";
import { MAX_REJECTIONS, WithdrawRejectedError } from "./tick";

const DEPOSIT = "5Deposit";
const KEY = "5Key";
const AMOUNT = 20_000_000_000n;
const SIGNER = {} as never;
/** Asset Hub's best block number. */
const BEST = 250;

type Outcome = { ok: true } | { ok: false; error: string };
type Reading = { free: bigint; nonce: number };

/** An Asset Hub whose key readings come from one script, dry runs from another, and submits
 *  answer from a third. */
function world(
  readings: Reading[],
  outcomes: Outcome[] = [],
  opts: { dryRunFails?: string; overrides?: Partial<ExactPayInput> } = {},
) {
  const submits: { pallet: string; args: unknown; options: unknown }[] = [];
  const events: string[] = [];
  const transferKeepAlive = (pallet: string) => (args: unknown) => ({
    decodedCall: { transfer: args },
    getEstimatedFees: async () => 1_000_000n,
    signSubmitAndWatch: bestBlockWatch(async (_signer: unknown, options: unknown) => {
      submits.push({ pallet, args, options });
      events.push("submit");
      const outcome = outcomes.shift() ?? { ok: true };
      return outcome.ok
        ? {
            ok: true,
            txHash: `0x${submits.length}`,
            block: {
              number: 200 + submits.length,
              hash: `0xblock-${200 + submits.length}`,
            },
          }
        : {
            ok: false,
            txHash: `0x${submits.length}`,
            dispatchError: {
              type: "Module",
              value: { type: pallet, value: { type: outcome.error } },
            },
          };
    }),
  });
  const api = {
    tx: {
      Balances: { transfer_keep_alive: transferKeepAlive("Balances") },
      Assets: { transfer_keep_alive: transferKeepAlive("Assets") },
    },
    query: {
      Assets: { Asset: { getValue: async () => ({ min_balance: 70_000n }) } },
      System: { Number: { getValue: async () => BEST } },
    },
    apis: {
      // The native fee at a thousandth in the stable.
      AssetConversionApi: {
        quote_price_tokens_for_exact_tokens: async (_a: unknown, _b: unknown, fee: bigint) =>
          fee / 1_000n,
      },
      DryRunApi: {
        dry_run_call: async () =>
          opts.dryRunFails === undefined
            ? { success: true, value: { execution_result: { success: true } } }
            : {
                success: true,
                value: {
                  execution_result: {
                    success: false,
                    value: {
                      error: {
                        type: "Module",
                        value: { type: "Balances", value: { type: opts.dryRunFails } },
                      },
                    },
                  },
                },
              },
      },
    },
    constants: { Balances: { ExistentialDeposit: async () => 100_000_000n } },
  } as unknown as ExactPayInput["assetHubApi"];
  const txs: { call: string; txHash: string; block?: number }[] = [];
  const input: ExactPayInput = {
    assetHubApi: api,
    key: { address: KEY, signer: SIGNER },
    to: DEPOSIT,
    amount: AMOUNT,
    token: TOKENS.PAS,
    tickTimeoutMs: 1_000,
    submitTimeoutMs: 1_000,
    signOptions: { at: "0xbest" },
    readKey: async () => readings.shift() ?? { free: 0n, nonce: 0 },
    onBeforeSubmit: () => {
      events.push("persist");
    },
    onTx: (info) => txs.push(info),
    ...opts.overrides,
  };
  return { input, submits, events, txs };
}

describe("the exact payment", () => {
  it("pays exactly the quoted figure at the key's nonce, persisted before it leaves", async () => {
    const { input, submits, events, txs } = world([{ free: 21_000_000_000n, nonce: 0 }]);
    const state = freshExactPayState();
    await payExactOnce(input, state);
    expect(submits).toEqual([
      {
        pallet: "Balances",
        args: { dest: { type: "Id", value: DEPOSIT }, value: AMOUNT },
        // Mortal for the period `exactPaymentLanded` counts on, whatever papi defaults to.
        options: { at: "0xbest", nonce: 0, mortality: { mortal: true, period: 64 } },
      },
    ]);
    expect(events).toEqual(["persist", "submit"]);
    expect(txs).toEqual([{ call: "pay", txHash: "0x1", block: 201, ok: true }]);
    // Still in flight, with the best block it was seen in kept: the driver watches that block
    // until it is final, and a payment whose block is replaced goes out again at the same nonce.
    expect(state).toMatchObject({
      nonce: 0,
      inFlight: true,
      balanceBefore: "21000000000",
      seen: { number: 201, hash: "0xblock-201" },
    });
  });

  it("pays again at the same nonce, from the balance of the first attempt, when its block was replaced", async () => {
    // The first attempt was seen in a block a fork replaced: the key is back at its nonce.
    const { input, submits } = world([
      { free: 21_000_000_000n, nonce: 0 },
      { free: 21_000_000_000n, nonce: 0 },
    ]);
    const state = freshExactPayState();
    await payExactOnce(input, state);
    await payExactOnce(input, state);
    expect(submits.map((s) => (s.options as { nonce: number }).nonce)).toEqual([0, 0]);
    expect(state).toMatchObject({
      balanceBefore: "21000000000",
      seen: { number: 202, hash: "0xblock-202" },
    });
  });

  it("keeps the block the attempt is anchored at with it, before it leaves", async () => {
    const seen: unknown[] = [];
    const state = freshExactPayState();
    const { input } = world([{ free: 21_000_000_000n, nonce: 0 }], [], {
      overrides: { anchorNumber: 1_000, onBeforeSubmit: () => void seen.push(state.anchor) },
    });
    await payExactOnce(input, state);
    expect(seen).toEqual([1_000]);
  });

  it("marks the attempt in flight before the driver persists it", async () => {
    const state = freshExactPayState();
    const seen: boolean[] = [];
    const { input } = world([{ free: 21_000_000_000n, nonce: 0 }], [], {
      overrides: {
        onBeforeSubmit: () => {
          seen.push(state.inFlight);
        },
      },
    });
    await payExactOnce(input, state);
    expect(seen).toEqual([true]);
  });

  it("reads a lost answer back from the nonce and the balance, and does not pay again", async () => {
    const state = { ...freshExactPayState(), inFlight: true, balanceBefore: "21000000000" };
    const { input, submits } = world([{ free: 999_000_000n, nonce: 1 }]);
    await payExactOnce(input, state);
    expect(submits).toEqual([]);
    // No block is known for it, so the driver watches it from the best head.
    expect(state.seen).toEqual({ number: BEST, hash: null });
  });

  it("sends again at the same nonce when the lost attempt never landed", async () => {
    const state = { ...freshExactPayState(), inFlight: true, balanceBefore: "21000000000" };
    const { input, submits } = world([{ free: 21_000_000_000n, nonce: 0 }]);
    await payExactOnce(input, state);
    expect(submits.map((s) => s.options)).toEqual([
      { at: "0xbest", nonce: 0, mortality: { mortal: true, period: 64 } },
    ]);
    // The balance before the first attempt stands: nothing had left.
    expect(state.balanceBefore).toBe("21000000000");
  });

  it("stops when the key moved past the nonce without the payment showing", async () => {
    const state = { ...freshExactPayState(), inFlight: true, balanceBefore: "21000000000" };
    const { input, submits } = world([{ free: 20_990_000_000n, nonce: 1 }]);
    await expect(payExactOnce(input, state)).rejects.toBeInstanceOf(PaymentUnresolvedError);
    expect(submits).toEqual([]);
  });

  it("stops when the key signed something with no payment in flight", async () => {
    const { input, submits } = world([{ free: 21_000_000_000n, nonce: 1 }]);
    await expect(payExactOnce(input, freshExactPayState())).rejects.toBeInstanceOf(
      PaymentUnresolvedError,
    );
    expect(submits).toEqual([]);
  });

  it("waits, sending nothing, while the key is behind the payment's nonce", async () => {
    const state = { ...freshExactPayState(), nonce: 2 };
    const { input, submits } = world([{ free: 21_000_000_000n, nonce: 1 }]);
    const error = await payExactOnce(input, state).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(PaymentUnresolvedError);
    expect(error).toMatchObject({ message: expect.stringMatching(/behind/) });
    expect(submits).toEqual([]);
  });

  it("sends nothing when the dry run says the transfer would fail", async () => {
    const state = freshExactPayState();
    const { input, submits } = world([{ free: 1_000n, nonce: 0 }], [], {
      dryRunFails: "InsufficientBalance",
    });
    await expect(payExactOnce(input, state)).rejects.toThrow(/fails on Asset Hub/);
    expect(submits).toEqual([]);
    expect(state.inFlight).toBe(false);
  });

  it("moves to the next nonce after a refusal and gives up after the bound", async () => {
    const state = freshExactPayState();
    const refusals: Outcome[] = Array.from({ length: MAX_REJECTIONS }, () => ({
      ok: false,
      error: "Frozen",
    }));
    const readings = Array.from({ length: MAX_REJECTIONS }, (_, i) => ({
      free: 21_000_000_000n,
      nonce: i,
    }));
    const { input, submits } = world(readings, refusals);
    for (let i = 1; i < MAX_REJECTIONS; i += 1) {
      await expect(payExactOnce(input, state)).rejects.toThrow(/payment rejected/);
      expect(state).toMatchObject({ nonce: i, inFlight: false, rejections: i });
    }
    await expect(payExactOnce(input, state)).rejects.toBeInstanceOf(WithdrawRejectedError);
    expect(submits.map((s) => (s.options as { nonce: number }).nonce)).toEqual([0, 1, 2]);
  });

  it("sizes the cost as the fee with its headroom and the existential deposit, and the floor as the amount on top", async () => {
    const { input } = world([]);
    const cost = await exactPaymentCost(input.assetHubApi, KEY, DEPOSIT, AMOUNT, TOKENS.PAS);
    expect(cost).toBe(1_250_000n + 100_000_000n);
    const floor = await exactPaymentFloor(input.assetHubApi, KEY, DEPOSIT, AMOUNT, TOKENS.PAS);
    expect(floor).toBe(AMOUNT + cost);
  });

  it("pays a stable through its own transfer with the fee charged in it, floored on its min_balance", async () => {
    const { input, submits } = world([{ free: 21_000_000n, nonce: 0 }], [], {
      overrides: { amount: 20_000_000n, token: TOKENS.USDT },
    });
    await payExactOnce(input, freshExactPayState());
    expect(submits).toEqual([
      {
        pallet: "Assets",
        args: { id: 1984, target: { type: "Id", value: DEPOSIT }, amount: 20_000_000n },
        options: {
          asset: TOKENS.USDT.location,
          at: "0xbest",
          nonce: 0,
          mortality: { mortal: true, period: 64 },
        },
      },
    ]);
    // The fee priced into USDT with its headroom, and the asset's min_balance in place of the
    // existential deposit.
    const floor = await exactPaymentFloor(
      input.assetHubApi,
      KEY,
      DEPOSIT,
      20_000_000n,
      TOKENS.USDT,
    );
    expect(floor).toBe(20_000_000n + 1_250n + 70_000n);
  });

  it("sizes the floor of a dotUSD payment as a stable's, the fee priced into it and its min_balance kept", async () => {
    const { input } = world([]);
    const floor = await exactPaymentFloor(
      input.assetHubApi,
      KEY,
      DEPOSIT,
      20_000_000n,
      TOKENS.DOTUSD,
    );
    expect(floor).toBe(20_000_000n + 1_250n + 70_000n);
  });
});

describe("a payment that empties the key, past its nonce", () => {
  const inFlight = () => ({
    ...freshExactPayState(),
    inFlight: true,
    balanceBefore: "21000000000",
    anchor: 1_000,
    seen: { number: 201, hash: "0xblock-201" },
  });

  it("was refused while the key still holds the funds, and goes again at the key's nonce", async () => {
    const { input, submits } = world(
      [
        { free: 20_990_000_000n, nonce: 2 },
        { free: 20_990_000_000n, nonce: 2 },
      ],
      [],
      { overrides: { emptiesKey: true } },
    );
    const state: ExactPayState = inFlight();
    await expect(exactPaymentLanded(input, state)).rejects.toThrow(/payment rejected/);
    expect(state).toEqual({ ...freshExactPayState(), nonce: 2, rejections: 1, seen: null });
    await payExactOnce(input, state);
    expect(submits.map((s) => (s.options as { nonce: number }).nonce)).toEqual([2]);
  });

  it("is out once the key holds under half of it, whatever was sent to the key since", async () => {
    // The balance fell by less than the amount: a deposit came in after the payment left.
    const { input, submits } = world(
      [
        { free: 1_500_000_000n, nonce: 1 },
        { free: 1_500_000_000n, nonce: 1 },
      ],
      [],
      { overrides: { emptiesKey: true } },
    );
    expect(await exactPaymentLanded(input, inFlight())).toBe(true);
    await payExactOnce(input, inFlight());
    expect(submits).toEqual([]);
  });
});

describe("an earlier attempt, read from the chain alone", () => {
  const inFlight = () => ({
    ...freshExactPayState(),
    inFlight: true,
    balanceBefore: "21000000000",
  });

  it("says nothing landed without reading the key when no attempt is in flight", async () => {
    let reads = 0;
    const { input } = world([], [], {
      overrides: {
        readKey: async () => {
          reads += 1;
          return { free: 0n, nonce: 5 };
        },
      },
    });
    expect(await exactPaymentLanded(input, freshExactPayState())).toBe(false);
    expect(reads).toBe(0);
  });

  it("says it landed once the key signed past its nonce and fell by the amount, and watches it from the best block", async () => {
    const { input, submits } = world([{ free: 999_000_000n, nonce: 1 }]);
    const state: ExactPayState = inFlight();
    expect(await exactPaymentLanded(input, state)).toBe(true);
    expect(submits).toEqual([]);
    expect(state.seen).toEqual({ number: BEST, hash: null });
  });

  it("says nothing landed while the key still stands at the payment's nonce", async () => {
    const { input } = world([{ free: 21_000_000_000n, nonce: 0 }]);
    expect(await exactPaymentLanded(input, inFlight())).toBe(false);
  });

  it("takes an unlanded attempt out of flight once the chain is past its mortality, and only then", async () => {
    // Anchored at block 1000 and mortal for 64: past 1064 with the nonce unmoved, it never lands.
    const anchored = () => ({ ...inFlight(), anchor: 1_000 });
    for (const [finalized, stillInFlight] of [
      [1_064, true],
      [1_065, false],
    ] as const) {
      const { input } = world([{ free: 21_000_000_000n, nonce: 0 }], [], {
        overrides: { readFinalizedNumber: async () => finalized },
      });
      const state = anchored();
      expect(await exactPaymentLanded(input, state)).toBe(false);
      expect(state.inFlight).toBe(stillInFlight);
      if (!stillInFlight) expect(state).toMatchObject({ balanceBefore: null, anchor: null });
    }
    // With no anchor to count from, nothing can be told: it stays in flight.
    const { input } = world([{ free: 21_000_000_000n, nonce: 0 }], [], {
      overrides: { readFinalizedNumber: async () => 9_999 },
    });
    const unanchored = inFlight();
    await exactPaymentLanded(input, unanchored);
    expect(unanchored.inFlight).toBe(true);
  });

  it("reads the key again after the finalized head before it calls an attempt dead", async () => {
    // The first read is a best block on a fork without the payment; finality then went past its
    // mortality on the chain that holds it.
    const state = { ...inFlight(), anchor: 1_000 };
    const { input } = world(
      [
        { free: 21_000_000_000n, nonce: 0 },
        { free: 999_000_000n, nonce: 1 },
      ],
      [],
      { overrides: { readFinalizedNumber: async () => 1_065 } },
    );
    expect(await exactPaymentLanded(input, state)).toBe(true);
    expect(state).toMatchObject({ inFlight: true, anchor: 1_000 });
  });

  it("stops where the payment itself would", async () => {
    const { input } = world([{ free: 20_990_000_000n, nonce: 1 }]);
    await expect(exactPaymentLanded(input, inFlight())).rejects.toBeInstanceOf(
      PaymentUnresolvedError,
    );
  });
});
