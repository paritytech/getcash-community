// On the dev server a request key comes from the mock root and the trade number. The browser keeps
// the root, so a number that was given up must never be taken again.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { createFakeRail } from "@getsome/testing";
import { useSessionStore } from "../app/stores/session";
import { routeCardEverywhere } from "./fixtures/card-catalog";

const RECIPIENT = "13ENScfFZXQ8avXf6cphack516B8YCjdL4MJbodm7VxK8GE9";

/** The claim the session store reads. It has no browser storage here: a window makes it read the real chain. */
const claimed = vi.hoisted(() => ({ meld: 0 }));
vi.mock("../lib/coinage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/coinage")>()),
  claimedMockTrade: () => claimed.meld,
}));

describe("mock trade numbers", () => {
  beforeEach(() => setActivePinia(createPinia()));
  afterEach(() => vi.unstubAllGlobals());

  it("keeps the highest number a world claimed in browser storage", async () => {
    const kept = new Map<string, string>();
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (key: string) => kept.get(key) ?? null,
        setItem: (key: string, value: string) => void kept.set(key, value),
      },
    });
    const { claimedMockTrade, createMockCoinageSession } =
      await vi.importActual<typeof import("../lib/coinage")>("../lib/coinage");
    const world = (tradeN: number) =>
      createMockCoinageSession({ recipient: RECIPIENT, amount: 1n, sourceId: "meld", tradeN });
    await (await world(3)).advanceTrade();
    await (await world(2)).advanceTrade();
    expect(claimedMockTrade("meld")).toBe(3);
    expect(claimedMockTrade("dot-assethub")).toBe(0);
  });

  it("gives each trade number its own deposit address", async () => {
    const { createMockCoinageSession } =
      await vi.importActual<typeof import("../lib/coinage")>("../lib/coinage");
    const depositOf = async (tradeN: number) => {
      const rail = createFakeRail();
      const { session } = await createMockCoinageSession({
        recipient: RECIPIENT,
        amount: 10_000_000n,
        sourceId: "dot-assethub",
        tradeN,
        rail,
      });
      await session.ready;
      await session.quote();
      await session.start();
      session.dispose();
      return rail.stats.lastChannelArgs?.destAddress;
    };
    const first = await depositOf(1);
    expect(first).toBeTypeOf("string");
    expect(await depositOf(2)).not.toBe(first);
    expect(await depositOf(1)).toBe(first);
  });

  it("quotes above the claimed number, and claims the quoted one when its burner is given up", async () => {
    claimed.meld = 4;
    routeCardEverywhere();
    const store = useSessionStore();
    store.setMethod("card");
    store.setAmount("100");
    await store.fetchMeldQuote();
    const world = store.mock;
    if (world === null) throw new Error("no mock world was quoted");
    expect(world.tradeN).toBe(5);

    const claim = vi.spyOn(world, "advanceTrade");
    await store.skipMeldBurner();
    expect(claim).toHaveBeenCalledOnce();
  });
});
