// A direct deposit that has waited ten minutes on the pool's price is priced as a mismatch is:
// what its account holds, on the top-up's own route, and again once the price has aged. Continue
// takes that figure as the top-up's new amount; the deposit's way back stops the worker first.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { depositWindowFor } from "../app/funding/config";
import { migrateRecord } from "../app/funding/requests/migrate";
import {
  FUNDING_PAUSED_REASON,
  setRequestsClock,
  type TopUpRecord,
  type WorkerHandoffPayload,
} from "../app/funding/requests/model";
import {
  createMemoryKeyedStorage,
  setMirrorStorage,
  setRecordStorage,
  WORKER_JOBS_KEY,
  type KeyedStorage,
} from "../app/funding/requests/storage";
import { useRequestsStore } from "../app/stores/requests";
import { useSessionStore } from "../app/stores/session";
import { requestRefOf } from "../app/utils/request-index";
import { awaitingDepositCryptoRecord, FIXTURE_NOW } from "./fixtures/requests";

const { quote, call } = vi.hoisted(() => ({ quote: vi.fn(), call: vi.fn(async () => {}) }));
vi.mock("@getsome/funding", async (importActual) => ({
  ...(await importActual<typeof import("@getsome/funding")>()),
  quoteDepositValue: quote,
}));
vi.mock("../lib/worker-rpc", () => ({ getStorageWorkerManager: () => ({ call }) }));
vi.mock("../lib/host-chain", () => ({
  ASSET_HUB: "asset-hub",
  PEOPLE: "people",
  connectChain: async (chain: string) => chain,
}));

const MINUTE = 60_000;
const REF = requestRefOf("dot-assethub", 3);
/** 16.08 DOT asked, 16.5 DOT on the account. */
const ASKED = 160_800_000_000n;
const HELD = 165_000_000_000n;
const value = (receive: bigint) => ({ receive, remoteFeeBuffer: 0n, keepNativeForFees: 0n });

/** A top-up of 25 CASH that took its deposit at the fixture's instant, whose worker has waited on
 *  the price since. */
function waiting(): TopUpRecord {
  const record = migrateRecord(awaitingDepositCryptoRecord, REF, FIXTURE_NOW);
  if (record?.kind !== "top-up") throw new Error("fixture did not migrate");
  return {
    ...record,
    deposit: {
      address: "5Burner",
      amount: ASKED.toString(),
      formatted: "16.08",
      assetSymbol: "DOT",
      expiresAt: 0,
    },
    handoff: {
      tier: "pool",
      settleAmount: "25000000",
      depositExpiresAt: 0,
    } as WorkerHandoffPayload,
    status: { kind: "deposit-seen", at: FIXTURE_NOW, assurance: "finalized", via: "chain" },
    witnesses: {
      chain: { best: { burnerNative: HELD.toString(), at: FIXTURE_NOW } },
      worker: {
        known: true,
        phase: "await-native",
        done: false,
        fundsSeenAt: null,
        priceWaitSince: FIXTURE_NOW,
        lastTickAt: FIXTURE_NOW,
        at: FIXTURE_NOW,
      },
    },
  };
}

describe("a top-up on screen that waits on the price", () => {
  let host: KeyedStorage;

  beforeEach(() => {
    vi.useFakeTimers({ now: FIXTURE_NOW + 10 * MINUTE, toFake: ["Date"] });
    setRequestsClock(() => Date.now());
    setActivePinia(createPinia());
    host = createMemoryKeyedStorage();
    setRecordStorage(host);
    setMirrorStorage(null);
    quote.mockReset();
    call.mockReset();
  });
  afterEach(async () => {
    await useRequestsStore().flush();
    vi.useRealTimers();
    setRequestsClock(Date.now);
  });

  /** The top-up on screen, priced once: its deposit buys 23.30 CASH. */
  async function priced(record = waiting()) {
    const requests = useRequestsStore();
    await requests.create(record.ref, record);
    // The record stands as given: nothing polls, and the test moves the second hand.
    requests.pausePolls();
    requests.setForeground(record.ref);
    quote.mockResolvedValueOnce(value(23_300_000n));
    const session = useSessionStore();
    await vi.waitFor(() =>
      expect(session.heldDeposit).toEqual({ amount: "16.5", symbol: "DOT", buys: 23_300_000n }),
    );
    return { requests, session };
  }

  it("prices what its account holds on its own route, and again once the price has aged", async () => {
    const { requests, session } = await priced();
    expect(quote).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ route: { tier: "pool" }, deposit: HELD, probeAddress: "5Burner" }),
    );

    // The figure stays up while it is taken again.
    let repriced = (_: ReturnType<typeof value>): void => {};
    quote.mockReturnValueOnce(new Promise((resolve) => (repriced = resolve)));
    vi.setSystemTime(Date.now() + 2 * MINUTE);
    requests.tick = Date.now();
    await vi.waitFor(() => expect(quote).toHaveBeenCalledTimes(2));
    expect(session.heldDeposit?.buys).toBe(23_300_000n);
    repriced(value(22_900_000n));
    await vi.waitFor(() => expect(session.heldDeposit?.buys).toBe(22_900_000n));
  });

  it("continues with that figure, on a fresh deposit window", async () => {
    const { requests, session } = await priced();
    const restarted = vi.spyOn(requests, "restartDepositWatch");
    const depositExpiresAt = Date.now() + depositWindowFor("crypto");

    expect(await session.acceptDepositMismatch()).toBe(true);
    expect(call).toHaveBeenCalledExactlyOnceWith(
      "amendFunding",
      expect.objectContaining({
        sessionId: "dot-assethub:3",
        settleAmount: "23300000",
        depositExpiresAt,
      }),
    );
    expect(requests.get(REF)).toMatchObject({
      amountHuman: "23.3",
      handoff: { settleAmount: "23300000", depositExpiresAt },
    });
    expect(session.amountHuman).toBe("23.3");
    expect(restarted).not.toHaveBeenCalled();
  });

  /** The worker's answer to a stop, as it stores the job before it answers. */
  const workerLeaves = (job: object, sessionId = "dot-assethub:3") =>
    call.mockImplementationOnce(() =>
      host.write(WORKER_JOBS_KEY, JSON.stringify({ [sessionId]: { done: false, ...job } })),
    );

  it("pauses once the worker let the deposit go, before the buyer takes it back", async () => {
    const { requests, session } = await priced();
    workerLeaves({ phase: "failed", failure: "cancelled", priceWaitSince: FIXTURE_NOW });

    expect(await session.stopPriceWait()).toBe(true);
    expect(call).toHaveBeenCalledExactlyOnceWith("cancelFunding", { sessionId: "dot-assethub:3" });
    expect(requests.get(REF)).toMatchObject({
      status: { kind: "failed", recoverable: true },
      failure: { message: FUNDING_PAUSED_REASON },
    });
    expect(session.heldDeposit).toBeNull();
    expect(session.mismatchError).toBeNull();
  });

  describe("as a found deposit that asks first, with no world of its own", () => {
    const FOUND = requestRefOf("dot-assethub", 3, 1);
    /** Registered a second ago, with claim ids of its own. */
    function asking(): TopUpRecord {
      const record = waiting();
      const handoff = { ...record.handoff!, claimIdOffset: 1_000_000 };
      return { ...record, ref: FOUND, asksFirst: true, handoff };
    }
    beforeEach(() => vi.setSystemTime(FIXTURE_NOW + 1_000));

    it("continues at the figure shown at once, on its own claim ids, as one that converts", async () => {
      const { requests, session } = await priced(asking());

      expect(await session.acceptDepositMismatch()).toBe(true);
      expect(call).toHaveBeenCalledExactlyOnceWith("amendFunding", {
        sessionId: "dot-assethub:3/1",
        tier: "pool",
        settleAmount: "23300000",
        remoteFeeBuffer: "0",
        keepNativeForFees: "0",
        claimIdOffset: 1_000_000,
        depositExpiresAt: Date.now() + depositWindowFor("crypto"),
      });
      const continued = requests.get(FOUND);
      expect(continued).toMatchObject({
        amountHuman: "23.3",
        handoff: { settleAmount: "23300000", claimIdOffset: 1_000_000 },
      });
      expect(continued).not.toHaveProperty("asksFirst");
    });

    it("stays paused once the worker let the deposit go", async () => {
      const { requests, session } = await priced(asking());
      workerLeaves(
        { phase: "failed", failure: "cancelled", priceWaitSince: FIXTURE_NOW },
        "dot-assethub:3/1",
      );

      expect(await session.stopPriceWait()).toBe(true);
      expect(call).toHaveBeenCalledExactlyOnceWith("cancelFunding", {
        sessionId: "dot-assethub:3/1",
      });
      expect(requests.get(FOUND)).toMatchObject({
        asksFirst: true,
        status: { kind: "failed", recoverable: true },
        failure: { message: FUNDING_PAUSED_REASON },
      });
    });
  });

  it("leaves a deposit the worker is converting where it is", async () => {
    const { requests, session } = await priced();
    workerLeaves({ phase: "swap", state: { fundsSeenAt: Date.now() } });

    expect(await session.stopPriceWait()).toBe(false);
    expect(requests.get(REF)?.status.kind).toBe("converting");
    expect(session.mismatchError).toBeNull();
  });

  it("says so when the worker could not be asked, and keeps waiting", async () => {
    const { requests, session } = await priced();
    call.mockRejectedValueOnce(new Error("timeout"));

    expect(await session.stopPriceWait()).toBe(false);
    expect(session.mismatchError).toBe("Couldn't pause this top-up. Try again in a moment.");
    expect(requests.get(REF)?.status.kind).toBe("deposit-seen");
    expect(session.heldDeposit).not.toBeNull();
  });
});
