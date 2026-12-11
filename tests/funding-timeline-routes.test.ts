import { describe, expect, it } from "vitest";
import { migrateRecord } from "../app/funding/requests/migrate";
import { DIRECT_RESEND_AFTER_MS } from "../app/funding/requests/views";
import type { RequestFailure, TopUpRecord } from "../app/funding/requests/model";
import { directRoute } from "../app/funding/timeline/direct";
import {
  CLOSE,
  CRYPTO_EXPIRED_TEXT,
  START_OVER,
  TRY_AGAIN,
  type FailureAction,
  type FailureDetails,
  type GetBackAction,
  type PartFailure,
} from "../app/funding/timeline/failure";
import { listHeadline } from "../app/funding/timeline/list";
import { meldBankRoute, meldCardRoute } from "../app/funding/timeline/meld";
import { lastReached, LINE_LIMIT } from "../app/funding/timeline/model";
import {
  pricePrompt,
  priceWaitStage,
  type HeldDeposit,
  type PricePrompt,
  type PriceWaitStage,
} from "../app/funding/timeline/price";
import type { TimelineMessage, TimelineRoute } from "../app/funding/timeline/route";
import { createTopUpTimelines, timelineRouteOf } from "../app/funding/timeline/timelines";
import {
  RECONNECT_AFTER_MS,
  topUpTimeline,
  type TopUpTimeline,
} from "../app/funding/timeline/top-up";
import type { TimelineView } from "../app/funding/timeline/types";
import { requestRefOf } from "../app/utils/request-index";
import { FIXTURE_NOW, awaitingDepositCryptoRecord, submittedCardRecord } from "./fixtures/requests";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const SENT = FIXTURE_NOW;
const RECEIVED = SENT + MINUTE;
const CONVERTED = RECEIVED + 20 * SECOND;
const MOVED = CONVERTED + MINUTE;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const SEEN_T = 30 * SECOND;
/** The worker's working time when it saw the conversion. */
const CONVERTED_WORKED = 20 * SECOND;
const converted = { txHash: "0x01", block: 120, at: CONVERTED, workedMs: CONVERTED_WORKED };
/** The fill of a part after `elapsed` of its expected time `t`. */
const timeFill = (elapsed: number, t: number) => 1 - Math.exp((-3 * elapsed) / t);

/** Expects the current line at `progress` through its parts, from 0 to 1. */
function expectCurrentLine(view: TimelineView, progress: number): void {
  expect(view.lines[lastReached(view)]).toBeCloseTo(LINE_LIMIT * progress, 10);
}

const route: TimelineRoute = {
  milestones: () => ({ started: { at: SENT - 2 * MINUTE }, accepted: { at: SENT - MINUTE } }),
  phase: () => ({ parts: [{ weight: 1, expectedMs: MINUTE }] }),
  seenExpectedMs: SEEN_T,
  lastReadAt: () => undefined,
  text: () => ({ message: { text: "Provider text", delay: false } }),
  failure: () => ({ text: "Provider failure", action: CLOSE }),
  failureDetails: () => ({}),
};
const sentRoute: TimelineRoute = {
  ...route,
  milestones: (record) => ({ ...route.milestones(record), sent: { at: SENT } }),
};

function cardRecord(): TopUpRecord {
  const record = migrateRecord(submittedCardRecord, requestRefOf("meld-card", 2), FIXTURE_NOW);
  if (record?.kind !== "top-up") throw new Error("fixture did not migrate");
  return record;
}

type Paid = Pick<TopUpRecord, "chain" | "asset">;
const POLKADOT_DOT: Paid = { chain: "Polkadot", asset: "DOT" };

/** A crypto top-up as the session stores it: a direct deposit of DOT on Polkadot. */
function cryptoRecord(paid: Paid = POLKADOT_DOT): TopUpRecord {
  const record = migrateRecord(
    awaitingDepositCryptoRecord,
    requestRefOf("dot-assethub", 3),
    FIXTURE_NOW,
  );
  if (record?.kind !== "top-up") throw new Error("fixture did not migrate");
  return { ...record, ...paid };
}

type Worker = Extract<NonNullable<TopUpRecord["witnesses"]["worker"]>, { known: true }>;

function record(facts: Partial<TopUpRecord> = {}, worker: Partial<Worker> = {}): TopUpRecord {
  return {
    ...cardRecord(),
    witnesses: {
      worker: {
        known: true,
        phase: "await-native",
        done: false,
        fundsSeenAt: null,
        lastTickAt: SENT + 10 * SECOND,
        at: SENT,
        ...worker,
      },
    },
    ...facts,
  };
}

/** `topUpTimeline` for a top-up whose timeline opened. */
function openedTimeline(...args: Parameters<typeof topUpTimeline>): TopUpTimeline {
  const timeline = topUpTimeline(...args);
  if (timeline === undefined) throw new Error("The timeline did not open");
  return timeline;
}

const received = { fundsSeenAt: RECEIVED };
const MARKS = { complete: "●", upcoming: "○", failed: "✕" } as const;
const marks = (view: TimelineView) => view.milestones.map((state) => MARKS[state]).join("");
const normal = (text: string): TimelineMessage => ({ text, delay: false });
const delay = (text: string): TimelineMessage => ({ text, delay: true });

describe("top-up timeline, shared route frame", () => {
  it.each([
    [
      "the provider sent the funds",
      record(),
      SENT + 12 * SECOND,
      { marks: "●●●○○○○", state: "active", line: timeFill(12 * SECOND, SEEN_T) },
      { message: normal("Your money is arriving") },
    ],
    [
      "the funds not seen an hour after Sent, with no evidence of a delay",
      record({}, { lastTickAt: SENT + HOUR }),
      SENT + HOUR,
      { marks: "●●●○○○○", state: "active", line: timeFill(HOUR, SEEN_T) },
      { message: normal("Your money is arriving") },
    ],
    [
      "the deposit watch sees the funds before the worker",
      record({
        status: { kind: "deposit-seen", at: SENT, assurance: "provisional", via: "chain" },
        observedAt: { "on-burner": SENT },
      }),
      SENT + 12 * SECOND,
      { marks: "●●●○○○○", state: "active", line: 1 },
      { message: normal("We've spotted your deposit") },
    ],
    [
      "the provider alone reports the funds",
      record({
        funded: SENT,
        status: { kind: "deposit-seen", at: SENT, assurance: "provisional", via: "core" },
      }),
      SENT + 12 * SECOND,
      { marks: "●●●○○○○", state: "active", line: timeFill(12 * SECOND, SEEN_T) },
      { message: normal("Your money is arriving") },
    ],
    [
      // The worker takes it at the best block, so nothing waits for the block to be final.
      "the worker follows the deposit into a block that is not final",
      record({ depositInBlock: { block: 110, finalizedAtSeen: 100, finalized: 105, best: 129 } }),
      SENT + 3 * MINUTE,
      { marks: "●●●○○○○", state: "active", line: 1 },
      { message: normal("We've spotted your deposit") },
    ],
    [
      "the deposit's block 20 blocks behind the best one and not final, which is no delay",
      record({ depositInBlock: { block: 110, finalizedAtSeen: 100, finalized: 105, best: 130 } }),
      SENT + 3 * MINUTE,
      { marks: "●●●○○○○", state: "active", line: 1 },
      { message: normal("We've spotted your deposit") },
    ],
    [
      "the deposit's block was final when seen",
      record({ depositInBlock: { block: 100, finalizedAtSeen: 100, finalized: 100, best: 140 } }),
      SENT,
      { marks: "●●●○○○○", state: "active", line: 1 },
      { message: normal("We've spotted your deposit") },
    ],
    [
      "the worker took the deposit",
      record({}, received),
      RECEIVED,
      { marks: "●●●●○○○", state: "active", line: 0 },
      { message: normal("Converting your money to CASH") },
    ],
    [
      "the worker worked 2 minutes since it took the deposit",
      record({}, { ...received, workedMs: 2 * MINUTE }),
      RECEIVED,
      { marks: "●●●●○○○", state: "active", line: 0 },
      { message: normal("Converting your money to CASH") },
    ],
    [
      "the worker worked over 2 minutes since it took the deposit",
      record({}, { ...received, workedMs: 2 * MINUTE + 1 }),
      RECEIVED,
      { marks: "●●●●○○○", state: "delayed", line: 0 },
      { message: normal("Converting your money to CASH") },
    ],
    [
      "the deposit taken an hour ago, with little worker time",
      record({}, { ...received, workedMs: 30 * SECOND, lastTickAt: RECEIVED + HOUR }),
      RECEIVED + HOUR,
      { marks: "●●●●○○○", state: "active", line: 1 / 3 },
      { message: normal("Converting your money to CASH") },
    ],
    [
      "the conversion passed its dry run",
      record({ conversionPreparedAt: RECEIVED }, received),
      RECEIVED,
      { marks: "●●●●○○○", state: "active", line: 1 / 3 },
      { message: normal("Converting your money to CASH") },
    ],
    [
      "the PSM refused the mint once",
      record({ conversionPreparedAt: RECEIVED }, { ...received, psmRefusals: 1 }),
      RECEIVED,
      { marks: "●●●●○○○", state: "delayed", line: 1 / 3 },
      { message: delay("The conversion paused for a moment and will retry automatically") },
    ],
    [
      "a dotUSD deposit converts",
      record({ handoff: undefined, conversion: { tier: "dotusd" } }, received),
      RECEIVED,
      { marks: "●●●●○○○", state: "active", line: 0 },
      { message: normal("Converting your money to CASH") },
    ],
    [
      "the conversion is in a block",
      record({ converted }, { ...received, workedMs: CONVERTED_WORKED }),
      CONVERTED,
      { marks: "●●●●●○○", state: "active", line: 0 },
      { message: normal("Moving your CASH to your account") },
    ],
    [
      "the worker worked over 5 minutes since the conversion",
      record({ converted }, { ...received, workedMs: CONVERTED_WORKED + 5 * MINUTE + 1 }),
      CONVERTED + 91 * SECOND,
      { marks: "●●●●●○○", state: "delayed", line: timeFill(91 * SECOND, 90 * SECOND) },
      { message: delay("Your CASH is ready and waiting for the network to confirm it") },
    ],
    [
      "the conversion an hour ago, with little worker time since",
      record(
        { converted },
        { ...received, workedMs: CONVERTED_WORKED + MINUTE, lastTickAt: CONVERTED + HOUR },
      ),
      CONVERTED + HOUR,
      { marks: "●●●●●○○", state: "active", line: 1 },
      { message: normal("Moving your CASH to your account") },
    ],
    [
      "the CASH is final on People",
      record({ observedAt: { "cash-on-people": MOVED } }, received),
      MOVED,
      { marks: "●●●●●●○", state: "active", line: 0 },
      { message: normal("Adding $50 CASH to your balance") },
    ],
    [
      "the Host is claiming a registered claim",
      record(
        {
          observedAt: { "cash-on-people": MOVED, "host-claiming": MOVED },
          claimRegisteredAt: MOVED,
        },
        received,
      ),
      MOVED,
      { marks: "●●●●●●○", state: "active", line: 2 / 3 },
      { message: normal("Adding $50 CASH to your balance") },
    ],
    [
      "the worker worked over 2 minutes since it registered the claim",
      record(
        { observedAt: { "cash-on-people": MOVED }, claimRegisteredAt: MOVED },
        { ...received, claimWorkedMs: 2 * MINUTE + 1 },
      ),
      MOVED,
      { marks: "●●●●●●○", state: "delayed", line: 1 / 3 },
      { message: normal("Adding $50 CASH to your balance") },
    ],
    [
      "the claim registered an hour ago, with little worker time since",
      record(
        { observedAt: { "cash-on-people": MOVED }, claimRegisteredAt: MOVED },
        { ...received, claimWorkedMs: 30 * SECOND, lastTickAt: MOVED + HOUR },
      ),
      MOVED + HOUR,
      { marks: "●●●●●●○", state: "active", line: 2 / 3 },
      { message: normal("Adding $50 CASH to your balance") },
    ],
    [
      "the Host added a part and the worker tries again",
      record(
        { observedAt: { "cash-on-people": MOVED } },
        { ...received, claimCredited: "30000000" },
      ),
      MOVED,
      { marks: "●●●●●●○", state: "active", line: 0 },
      { message: normal("Adding the rest of your CASH") },
    ],
    [
      "the Host added the top-up",
      record({ creditedAt: MOVED }),
      MOVED,
      { marks: "●●●●●●●", state: "done", line: undefined },
      {},
    ],
    [
      "a settled top-up whose claim in a block was not seen",
      record({ status: { kind: "settled", at: MOVED }, settledAt: MOVED }),
      MOVED,
      { marks: "●●●●●●●", state: "done", line: undefined },
      {},
    ],
    [
      "the conversion failed",
      record({ status: { kind: "failed", at: RECEIVED, recoverable: true } }, received),
      MOVED,
      { marks: "●●●●✕○○", state: "failed", line: 0 },
      {},
    ],
  ] satisfies [
    string,
    TopUpRecord,
    number,
    { marks: string; state: TimelineView["state"]; line: number | undefined },
    { message?: TimelineMessage; detail?: string },
  ][])("shows %s", (_, topUp, now, expected, text) => {
    const { view, message, detail } = openedTimeline(topUp, sentRoute, { now, watchingSince: now });

    expect({ marks: marks(view), state: view.state }).toEqual({
      marks: expected.marks,
      state: expected.state,
    });
    if (view.state !== "done") {
      expectCurrentLine(view, expected.line ?? 1);
    }
    expect({ message, detail }).toEqual(text);
  });

  it.each([
    ["5 minutes", 5 * MINUTE, record(), "active"],
    ["over 5 minutes", 5 * MINUTE + 1, record(), "delayed"],
    [
      "over 5 minutes, then the funds seen",
      5 * MINUTE + 1,
      record({ depositInBlock: { block: 110, finalizedAtSeen: 100, finalized: 105, best: 112 } }),
      "active",
    ],
  ] satisfies [string, number, TopUpRecord, TimelineView["state"]][])(
    "decides phase 3's delay on fresh reads without the funds for %s",
    (_, sentUnseenMs, topUp, state) => {
      const now = SENT + 12 * SECOND;
      const { view } = openedTimeline(topUp, sentRoute, { now, watchingSince: SENT, sentUnseenMs });
      expect(view.state).toBe(state);
    },
  );

  /** Evaluations one second apart from `from`. */
  const everySecond = (from: number, count: number) =>
    Array.from({ length: count }, (_, index) => from + index * SECOND);

  it.each([
    ["5 minutes of fresh reads", everySecond(SENT, 302), true, "active"],
    ["over 5 minutes of fresh reads", everySecond(SENT, 303), true, "delayed"],
    ["over 5 minutes of reads that stopped", everySecond(SENT, 303), false, "active"],
    ["an hour away between two reads", [SENT, SENT + HOUR, SENT + HOUR + SECOND], true, "active"],
  ] satisfies [string, number[], boolean, TimelineView["state"]][])(
    "counts this session's watch for the funds the provider sent: %s",
    (_, evaluations, fresh, state) => {
      const timelineOf = createTopUpTimelines();
      const sent = (now: number) =>
        record({ observedAt: { complete: SENT } }, { lastTickAt: fresh ? now : SENT });
      const views = evaluations.map((now) => timelineOf(sent(now), now)?.view);
      expect(views.at(-1)).toMatchObject({ phase: 2, state });
    },
  );

  it.each([
    ["the app's finalized read alone", RECEIVED, null, RECEIVED],
    ["the worker alone", undefined, RECEIVED, RECEIVED],
    ["the app's read before the worker", RECEIVED, RECEIVED + 2 * SECOND, RECEIVED],
    ["the worker before the app's read", RECEIVED + 2 * SECOND, RECEIVED, RECEIVED],
  ] satisfies [string, number | undefined, number | null, number][])(
    "reaches Received from %s",
    (_, finalOnBurner, fundsSeenAt, receivedAt) => {
      const now = RECEIVED + 3 * SECOND;
      const observedAt = finalOnBurner === undefined ? {} : { "final-on-burner": finalOnBurner };
      const { view } = openedTimeline(record({ observedAt }, { fundsSeenAt }), sentRoute, {
        now,
        watchingSince: now,
      });

      expect(marks(view)).toBe("●●●●○○○");
      expectCurrentLine(view, timeFill(now - receivedAt, 6 * SECOND) / 3);
    },
  );

  it("makes Sent green when the funds are final before the provider reports it", () => {
    const { view, message } = openedTimeline(record({}, received), route, {
      now: RECEIVED,
      watchingSince: RECEIVED,
    });

    expect(marks(view)).toBe("●●●●○○○");
    expect(message).toEqual(normal("Converting your money to CASH"));
  });
});

describe("top-up timeline, a deposit a fork took", () => {
  const LEFT = SENT + MINUTE;
  const DROPPED =
    "The network dropped your deposit and it hasn't come back yet. We'll keep watching and continue automatically.";

  it("waits on Received with the deposit arriving again, and says it was dropped an hour on", () => {
    const topUp = record({}, { depositLeftAt: LEFT });
    const soon = openedTimeline(topUp, sentRoute, { now: LEFT + MINUTE, watchingSince: SENT });
    expect(marks(soon.view)).toBe("●●●○○○○");
    expect(soon.view.state).toBe("active");
    expect(soon.message).toEqual(normal("Your money is arriving"));

    const later = openedTimeline(topUp, sentRoute, { now: LEFT + HOUR + 1, watchingSince: SENT });
    expect(marks(later.view)).toBe("●●●○○○○");
    expect(later.view.state).toBe("delayed");
    expect(later.message).toEqual(delay(DROPPED));
  });

  it("keeps a direct deposit's timeline open on Sent, as sent and awaited again", () => {
    const direct: TopUpRecord = {
      ...cryptoRecord(POLKADOT_DOT),
      witnesses: {
        worker: {
          known: true,
          phase: "await-native",
          done: false,
          fundsSeenAt: null,
          depositLeftAt: LEFT,
          lastTickAt: LEFT,
          at: LEFT,
        },
      },
    };
    const view = openedTimeline(direct, directRoute, { now: LEFT + MINUTE, watchingSince: SENT });
    expect(marks(view.view)).toBe("●●●○○○○");
    expect(view.message).toEqual(normal("Your money is arriving"));
    // Asked for again, it is awaited as any deposit is: the timeline closes on the deposit screen.
    const again = { now: LEFT + DIRECT_RESEND_AFTER_MS, watchingSince: SENT };
    expect(topUpTimeline(direct, directRoute, again)).toBeUndefined();
  });

  it("ends a direct deposit that expired after its transfer was dropped as one never sent", () => {
    const expiredDirect: TopUpRecord = {
      ...cryptoRecord(POLKADOT_DOT),
      status: { kind: "expired", at: LEFT + DAY },
      failure: { kind: "expired", step: "deposit", message: "expired", recoverable: false },
      witnesses: {
        worker: {
          known: true,
          phase: "failed",
          done: false,
          fundsSeenAt: null,
          depositLeftAt: LEFT,
          lastTickAt: LEFT + DAY,
          at: LEFT + DAY,
          failure: "deposit-lost",
        },
      },
    };
    const view = openedTimeline(expiredDirect, directRoute, {
      now: LEFT + DAY + MINUTE,
      watchingSince: SENT,
    });
    expect(marks(view.view)).toBe("✕○○○○○○");
  });

  it("reads a sighting the app took back as a deposit that left", () => {
    const later = openedTimeline(record({ depositDroppedAt: LEFT }), sentRoute, {
      now: LEFT + HOUR + 1,
      watchingSince: SENT,
    });
    expect(later.view.state).toBe("delayed");
    expect(later.message).toEqual(delay(DROPPED));

    const direct: TopUpRecord = {
      ...cryptoRecord(POLKADOT_DOT),
      depositDroppedAt: LEFT,
      witnesses: {
        worker: {
          known: true,
          phase: "await-native",
          done: false,
          fundsSeenAt: null,
          lastTickAt: LEFT,
          at: LEFT,
        },
      },
    };
    const view = openedTimeline(direct, directRoute, { now: LEFT + MINUTE, watchingSince: SENT });
    expect(marks(view.view)).toBe("●●●○○○○");
    expect(view.message).toEqual(normal("Your money is arriving"));
  });

  it("does not say a deposit seen on the account again was dropped", () => {
    const topUp = record({ observedAt: { "on-burner": LEFT + HOUR } }, { depositLeftAt: LEFT });
    const view = openedTimeline(topUp, sentRoute, { now: LEFT + 2 * HOUR, watchingSince: SENT });
    expect(view.message).toEqual(normal("We've spotted your deposit"));
  });
});

describe("top-up timeline, a wait on the pool price", () => {
  const seen: TopUpRecord["status"] = {
    kind: "deposit-seen",
    at: SENT,
    assurance: "provisional",
    via: "chain",
  };
  /** A top-up that took its deposit, whose worker waits on the price since `since`. */
  const waiting = (since: number, worker: Partial<Worker> = {}): TopUpRecord =>
    record({ status: seen }, { priceWaitSince: since, ...worker });

  it.each([
    ["no wait", record({ status: seen }, received), RECEIVED + HOUR, undefined],
    ["under a minute", waiting(RECEIVED), RECEIVED + MINUTE - 1, "quiet"],
    ["a minute", waiting(RECEIVED), RECEIVED + MINUTE, "trying"],
    ["under 10 minutes", waiting(RECEIVED), RECEIVED + 10 * MINUTE - 1, "trying"],
    ["10 minutes", waiting(RECEIVED), RECEIVED + 10 * MINUTE, "choosing"],
    [
      "10 minutes, with a stamp the worker renewed",
      waiting(RECEIVED + 9 * MINUTE, received),
      RECEIVED + 10 * MINUTE,
      "choosing",
    ],
    [
      "nothing once the top-up failed",
      { ...waiting(RECEIVED), status: { kind: "failed", at: RECEIVED + HOUR, recoverable: true } },
      RECEIVED + HOUR,
      undefined,
    ],
  ] satisfies [string, TopUpRecord, number, PriceWaitStage | undefined][])(
    "stages %s since Received",
    (_, topUp, now, stage) => {
      expect(priceWaitStage(topUp, now)).toBe(stage);
    },
  );

  it.each([
    [
      "nothing for the first minute",
      RECEIVED + MINUTE - 1,
      "active",
      normal("Converting your money to CASH"),
      { text: "Adding to your balance", delayed: false },
    ],
    [
      "the price moved from then on",
      RECEIVED + MINUTE,
      "delayed",
      delay("Prices moved. Trying to match your quoted price."),
      { text: "Price moved", delayed: true },
    ],
  ] satisfies [string, number, TimelineView["state"], TimelineMessage, object][])(
    "says %s",
    (_, now, state, message, headline) => {
      const timeline = openedTimeline(waiting(RECEIVED), sentRoute, { now, watchingSince: now });
      expect({ marks: marks(timeline.view), state: timeline.view.state }).toEqual({
        marks: "●●●●○○○",
        state,
      });
      expect(timeline.message).toEqual(message);
      expect(listHeadline("card", timeline)).toEqual(headline);
    },
  );

  const held = (symbol: string, buys: bigint): HeldDeposit => ({ amount: "16.08", symbol, buys });
  const offer = (token: string, cash: string): PricePrompt => ({
    message: delay(`The price moved. Your 16.08 ${token} buys ${cash} now.`),
    detail: "Still trying. You can wait or continue.",
    actions: [
      { kind: "continue", cash },
      { kind: "get-back", source: token, from: "deposit-account" },
    ],
  });

  it.each([
    ["nothing before the deposit is priced", cryptoRecord(), null, undefined],
    [
      "nothing while the deposit buys the 25 asked",
      cryptoRecord(),
      held("DOT", 25_000_000n),
      undefined,
    ],
    ["what DOT buys now", cryptoRecord(), held("DOT", 23_300_000n), offer("DOT", "$23.30 CASH")],
    ["what USDC buys now", cryptoRecord(), held("USDC", 24_990_000n), offer("USDC", "$24.99 CASH")],
    ["nothing on a card top-up", record(), held("DOT", 23_300_000n), undefined],
  ] satisfies [string, TopUpRecord, HeldDeposit | null, PricePrompt | undefined][])(
    "offers %s",
    (_, topUp, deposit, prompt) => {
      expect(pricePrompt(topUp, deposit)).toEqual(prompt);
    },
  );

  /** A found deposit whose worker has waited on the price since Received. */
  const found = (facts: Partial<TopUpRecord> = {}): TopUpRecord => ({
    ...cryptoRecord(),
    ref: requestRefOf("dot-assethub", 3, 1),
    status: seen,
    witnesses: waiting(RECEIVED).witnesses,
    ...facts,
  });

  it("gives a found deposit that asks first its choice at once, in its own words", () => {
    const asking = found({ asksFirst: true });
    expect(priceWaitStage(asking, RECEIVED)).toBe("choosing");

    const timeline = openedTimeline(asking, directRoute, { now: RECEIVED, watchingSince: SENT });
    expect(timeline.view.state).toBe("delayed");
    expect(timeline.message).toEqual(delay("This deposit is large for the market."));
    expect(listHeadline("crypto", timeline)).toEqual({ text: "Waiting for you", delayed: true });
    expect(pricePrompt(asking, held("DOT", 23_300_000n))).toEqual({
      ...offer("DOT", "$23.30 CASH"),
      message: delay("This deposit is large for the market. Your 16.08 DOT buys $23.30 CASH now."),
      detail: "You can continue or get it back.",
    });
  });

  it("keeps a found deposit that converts on the timing and words of a price that moved", () => {
    const converting = found();
    expect(priceWaitStage(converting, RECEIVED + MINUTE - 1)).toBe("quiet");
    expect(priceWaitStage(converting, RECEIVED + 10 * MINUTE - 1)).toBe("trying");

    const now = RECEIVED + 10 * MINUTE;
    const timeline = openedTimeline(converting, directRoute, { now, watchingSince: now });
    expect(timeline.message).toEqual(delay("Prices moved. Trying to match your quoted price."));
    expect(listHeadline("crypto", timeline)).toEqual({ text: "Price moved", delayed: true });
    expect(pricePrompt(converting, held("DOT", 23_300_000n))).toEqual(offer("DOT", "$23.30 CASH"));
  });

  const SHORT = { kind: "short", asset: "DOT", amount: "1", at: SENT } as const;

  it.each([
    ["still awaited", {}, undefined],
    ["short of the amount asked", { depositMismatch: SHORT }, undefined],
    [
      "expired short",
      {
        depositMismatch: SHORT,
        status: { kind: "expired", at: SENT + DAY },
        failure: { kind: "expired", step: "deposit", message: "expired", recoverable: false },
      },
      "✕○○○○○○",
    ],
  ] satisfies [string, Partial<TopUpRecord>, string | undefined][])(
    "does not take the worker's stamp for a direct deposit %s",
    (_, facts, expected) => {
      const direct: TopUpRecord = {
        ...cryptoRecord(),
        ...facts,
        witnesses: {
          worker: {
            known: true,
            phase: "await-native",
            done: false,
            fundsSeenAt: null,
            priceWaitSince: SENT,
            lastTickAt: SENT,
            at: SENT,
          },
        },
      };
      const now = SENT + DAY + HOUR;
      expect(priceWaitStage(direct, now)).toBeUndefined();
      const timeline = topUpTimeline(direct, directRoute, { now, watchingSince: SENT });
      expect(timeline && marks(timeline.view)).toBe(expected);
    },
  );
});

describe("top-up timeline, Sent on the provider routes", () => {
  const EARLIER = SENT - 10 * SECOND;
  const NOW = SENT + 12 * SECOND;
  const providerRoutes = [
    ["Meld card", meldCardRoute, cardRecord(), "complete"],
    ["Meld bank", meldBankRoute, cardRecord(), "complete"],
  ] as const;
  const cases = [
    ["the burner sighting alone", undefined, SENT, SENT],
    ["the provider's report alone", SENT, undefined, SENT],
    ["the burner sighting before the report", SENT, EARLIER, EARLIER],
    ["the report before the burner sighting", EARLIER, SENT, EARLIER],
  ] satisfies [string, number | undefined, number | undefined, number][];

  it.each(
    providerRoutes.flatMap(([name, route, base, status]) =>
      cases.map(([source, reportedAt, onBurner, sentAt]) => {
        const observedAt = {
          ...(reportedAt === undefined ? {} : { [status]: reportedAt }),
          ...(onBurner === undefined ? {} : { "on-burner": onBurner }),
        };
        const topUp = { ...base, meldSubmittedAt: undefined, observedAt, witnesses: {} };
        return [name, source, route, topUp, onBurner !== undefined, sentAt] as const;
      }),
    ),
  )("reaches Sent on the %s route from %s", (_, __, route, topUp, seen, sentAt) => {
    const timeline = openedTimeline(topUp, route, { now: NOW, watchingSince: NOW });

    expect(marks(timeline.view)).toBe("●●●○○○○");
    // Seen on the burner, the phase is full: nothing waits for the deposit to be final.
    expectCurrentLine(timeline.view, seen ? 1 : timeFill(NOW - sentAt, SEEN_T));
    expect({ message: timeline.message, awaiting: timeline.awaitingSentFunds }).toEqual(
      seen
        ? { message: normal("We've spotted your deposit"), awaiting: undefined }
        : { message: normal("Your money is arriving"), awaiting: true },
    );
  });
});

describe("top-up timeline, Meld routes", () => {
  const DAY = 24 * 60 * MINUTE;
  const START = FIXTURE_NOW;
  const routes = { card: meldCardRoute, bank: meldBankRoute };
  const BANK_FIRST = "Waiting for your bank transfer";
  /** Local times, so that the sent line reads the same in every timezone. */
  const BANK_SENT = new Date(2025, 4, 6, 10, 42).getTime();
  const NEXT_MORNING = new Date(2025, 4, 7, 9, 0).getTime();

  /** A Meld record with `facts`, polled 3 s before `now`, its rail in Meld `ERROR` when `error`. */
  function meldRecord(now: number, facts: Partial<TopUpRecord>, error = false): TopUpRecord {
    const base = cardRecord();
    return {
      ...base,
      meldSubmittedAt: undefined,
      rail: { ...base.rail, delayed: error },
      witnesses: { provider: { status: "transaction_seen", at: now - 3 * SECOND } },
      ...facts,
    };
  }

  it.each([
    [
      "card",
      "the review, from the widget finished before the first transaction",
      meldRecord(START + MINUTE, {
        meldSubmittedAt: START,
        observedAt: { receiving: START + 30 * SECOND },
      }),
      START + MINUTE,
      { marks: "●○○○○○○", state: "active", line: timeFill(MINUTE, 2 * MINUTE) },
      { message: normal("Checking your payment") },
    ],
    [
      "card",
      "Meld ERROR in the review",
      meldRecord(START + MINUTE, { observedAt: { receiving: START } }, true),
      START + MINUTE,
      { marks: "●○○○○○○", state: "delayed", line: timeFill(MINUTE, 2 * MINUTE) },
      { message: delay("The payment provider hit a problem and is retrying. Don't pay again.") },
    ],
    [
      "card",
      "a review an hour long, with no Meld ERROR",
      meldRecord(START + 60 * MINUTE, { meldSubmittedAt: START }),
      START + 60 * MINUTE,
      { marks: "●○○○○○○", state: "active", line: 1 },
      { message: normal("Checking your payment") },
    ],
    [
      "card",
      "an accepted payment",
      meldRecord(START + 2 * MINUTE, { observedAt: { receiving: START, sending: START + MINUTE } }),
      START + 2 * MINUTE,
      { marks: "●●○○○○○", state: "active", line: timeFill(MINUTE, 5 * MINUTE) },
      { message: normal("Your money is on its way") },
    ],
    [
      "card",
      "Meld ERROR after the payment was accepted",
      meldRecord(
        START + 2 * MINUTE,
        { observedAt: { receiving: START, sending: START + MINUTE } },
        true,
      ),
      START + 2 * MINUTE,
      { marks: "●●○○○○○", state: "delayed", line: timeFill(MINUTE, 5 * MINUTE) },
      { message: delay("The payment provider is retrying the transfer. Don't pay again.") },
    ],
    [
      "card",
      "a sent payment",
      meldRecord(START + 3 * MINUTE + 12 * SECOND, {
        observedAt: { receiving: START, sending: START + MINUTE, complete: START + 3 * MINUTE },
      }),
      START + 3 * MINUTE + 12 * SECOND,
      { marks: "●●●○○○○", state: "active", line: timeFill(12 * SECOND, SEEN_T) },
      { message: normal("Your money is arriving") },
    ],
    [
      "card",
      "SETTLED read with no status before it",
      meldRecord(START + MINUTE, { observedAt: { complete: START + MINUTE } }),
      START + MINUTE,
      { marks: "●●●○○○○", state: "active", line: 0 },
      { message: normal("Your money is arriving") },
    ],
    [
      "bank",
      "a transfer just sent",
      meldRecord(BANK_SENT, { meldSubmittedAt: BANK_SENT }),
      BANK_SENT,
      { marks: "●○○○○○○", state: "active", line: 0 },
      { message: normal(BANK_FIRST), detail: "Sent today at 10:42" },
    ],
    [
      "bank",
      "a transfer sent yesterday",
      meldRecord(NEXT_MORNING, { meldSubmittedAt: BANK_SENT }),
      NEXT_MORNING,
      { marks: "●○○○○○○", state: "active", line: timeFill(NEXT_MORNING - BANK_SENT, 3 * DAY) },
      { message: normal(BANK_FIRST), detail: "Sent yesterday at 10:42" },
    ],
    [
      "bank",
      "a transfer after 6 days, with Meld ERROR",
      meldRecord(BANK_SENT + 6 * DAY, { meldSubmittedAt: BANK_SENT }, true),
      BANK_SENT + 6 * DAY,
      { marks: "●○○○○○○", state: "active", line: timeFill(6 * DAY, 3 * DAY) },
      { message: normal(BANK_FIRST), detail: "Sent 6 May at 10:42" },
    ],
    [
      "bank",
      "Meld ERROR after the transfer was accepted",
      meldRecord(START + DAY, { observedAt: { receiving: START, sending: START + DAY } }, true),
      START + DAY,
      { marks: "●●○○○○○", state: "delayed", line: 0 },
      {
        message: delay(
          "The payment provider is retrying the transfer. Don't send the money again.",
        ),
      },
    ],
  ] satisfies [
    keyof typeof routes,
    string,
    TopUpRecord,
    number,
    { marks: string; state: TimelineView["state"]; line: number },
    { message: TimelineMessage; detail?: string },
  ][])("shows on the %s route %s", (route, _, topUp, now, expected, text) => {
    const { view, message, detail } = openedTimeline(topUp, routes[route], {
      now,
      watchingSince: now,
      locale: "en-GB",
    });

    expect({ marks: marks(view), state: view.state }).toEqual({
      marks: expected.marks,
      state: expected.state,
    });
    if (view.state !== "done") expectCurrentLine(view, expected.line);
    expect({ message, detail }).toEqual(text);
  });
});

describe("top-up timeline, reconnect line", () => {
  const LONG_AGO = SENT - 60 * MINUTE;
  const settling = (readAt: number): TopUpRecord => ({
    ...cardRecord(),
    observedAt: { receiving: LONG_AGO, sending: LONG_AGO },
    witnesses: { provider: { status: "transaction_seen", at: readAt } },
  });
  /** The worker's last tick in `record()`. */
  const TICK = SENT + 10 * SECOND;

  it.each([
    [
      "a Meld poll failing for over a minute",
      settling(SENT),
      meldCardRoute,
      SENT + RECONNECT_AFTER_MS + 1,
      LONG_AGO,
      "Trying to reconnect",
    ],
    [
      "the worker's tick missing for over a minute",
      record(),
      sentRoute,
      TICK + RECONNECT_AFTER_MS + 1,
      LONG_AGO,
      "Trying to reconnect",
    ],
    [
      "the worker's tick missing for a minute",
      record(),
      sentRoute,
      TICK + RECONNECT_AFTER_MS,
      LONG_AGO,
      undefined,
    ],
  ] satisfies [string, TopUpRecord, TimelineRoute, number, number, string | undefined][])(
    "shows for %s",
    (_, topUp, route, now, watchingSince, detail) => {
      expect(openedTimeline(topUp, route, { now, watchingSince }).detail).toBe(detail);
    },
  );
});

describe("top-up timeline, route by record", () => {
  it.each([
    ["a card payment", cardRecord(), meldCardRoute],
    [
      "a bank transfer",
      { ...cardRecord(), ref: requestRefOf("meld-bank", 2), asset: "Bank" },
      meldBankRoute,
    ],
    ["a direct deposit on Polkadot", cryptoRecord(POLKADOT_DOT), directRoute],
    [
      "a deposit with no source id",
      { ...cryptoRecord(POLKADOT_DOT), ref: { tradeN: 3 } },
      directRoute,
    ],
  ] satisfies [string, TopUpRecord, TimelineRoute][])(
    "picks for %s its route",
    (_, topUp, route) => {
      expect(timelineRouteOf(topUp)).toBe(route);
    },
  );

  const direct = (facts: Partial<TopUpRecord>): TopUpRecord => ({
    ...cryptoRecord(POLKADOT_DOT),
    ...facts,
  });

  it.each([
    ["the deposit is not seen", direct({}), undefined],
    [
      "the provider alone reports the deposit",
      direct({
        funded: SENT,
        status: { kind: "deposit-seen", at: SENT, assurance: "provisional", via: "core" },
      }),
      undefined,
    ],
    [
      "the deposit watch sees the deposit",
      direct({
        funded: SENT,
        status: { kind: "deposit-seen", at: SENT, assurance: "provisional", via: "chain" },
        observedAt: { "on-burner": SENT },
      }),
      { marks: "●●●○○○○", message: normal("We've spotted your deposit") },
    ],
    [
      "the worker sees the deposit in a best block",
      direct({ depositInBlock: { block: 110, finalizedAtSeen: 100, finalized: 105, best: 112 } }),
      { marks: "●●●○○○○", message: normal("We've spotted your deposit") },
    ],
  ] satisfies [string, TopUpRecord, { marks: string; message: TimelineMessage } | undefined][])(
    "opens a direct deposit's timeline on phase 3 when %s",
    (_, topUp, expected) => {
      const timeline = createTopUpTimelines()(topUp, SENT);
      expect(timeline && { marks: marks(timeline.view), message: timeline.message }).toEqual(
        expected,
      );
    },
  );
});

describe("top-up timeline, failures", () => {
  const NOW = SENT + HOUR;
  const PROVIDER = "Transak";
  const REFERENCE = "mfr-fixture-card-2";
  const CARD_STARTED = { provider: PROVIDER, reference: REFERENCE };

  /** `topUp` ended by `failure`, as core or the rail fails a record. */
  function failed(topUp: TopUpRecord, failure: Partial<RequestFailure> = {}): TopUpRecord {
    const recoverable = failure.recoverable ?? false;
    return {
      ...topUp,
      status: { kind: "failed", at: SENT, recoverable },
      failure: {
        kind: "deposit-rejected",
        step: "deposit",
        message: "Rejected",
        recoverable,
        ...failure,
      },
    };
  }

  /** `topUp` whose deposit window closed unpaid. */
  const expired = (topUp: TopUpRecord): TopUpRecord => ({
    ...topUp,
    status: { kind: "expired", at: SENT },
    failure: { kind: "expired", step: "deposit", message: "Channel expired", recoverable: false },
  });

  /** A Meld payment the adapter no longer knows: the rail keeps `unobserved`, the record none. */
  const unobserved = (topUp: TopUpRecord): TopUpRecord =>
    failed(
      {
        ...topUp,
        rail: {
          ...topUp.rail,
          status: "failed",
          stage: "failed",
          failure: { kind: "unknown", message: "Gone", code: "unobserved" },
        },
      },
      { kind: "unknown", message: "Gone" },
    );

  const card = (): TopUpRecord => ({ ...cardRecord(), meldServiceProvider: "TRANSAK" });
  const bank = (): TopUpRecord => ({ ...card(), ref: requestRefOf("meld-bank", 2), asset: "Bank" });
  const unpaid = (topUp: TopUpRecord): TopUpRecord => ({ ...topUp, meldSubmittedAt: undefined });

  const failureOf = (topUp: TopUpRecord) => createTopUpTimelines()(topUp, NOW)?.failure;

  it.each([
    [
      "a card",
      card(),
      `Your money didn't arrive. ${PROVIDER} sent it, but the network dropped the transfer. Contact ${PROVIDER} with the reference below to get it back.`,
    ],
  ])("ends a deposit that left the best chain and never came back, on %s", (_, topUp, text) => {
    const lost = failed(topUp, { kind: "deposit-lost", message: "the deposit did not come back" });
    expect(failureOf(lost)).toMatchObject({ text, action: CLOSE });
  });

  type Row = [string, TopUpRecord, string, FailureAction, FailureDetails];

  const cardRows: Row[] = [
    [
      "a declined card",
      failed(card(), { code: "declined" }),
      "Your bank declined the payment. No money was taken.",
      START_OVER,
      { ...CARD_STARTED, reason: "DECLINED" },
    ],
    [
      "a failed payment",
      failed(card(), { code: "failed" }),
      "The payment didn't go through. No money was taken.",
      START_OVER,
      CARD_STARTED,
    ],
    [
      "a cancelled payment",
      failed(card(), { code: "cancelled" }),
      "The payment didn't go through. No money was taken.",
      START_OVER,
      { ...CARD_STARTED, reason: "CANCELLED" },
    ],
    [
      "a payment Meld cannot be asked about",
      unobserved(card()),
      "We can't confirm your payment with Transak. Check your card statement before you pay again.",
      CLOSE,
      CARD_STARTED,
    ],
    [
      "an ending with no code",
      failed(card()),
      "We can't confirm your payment with Transak. Check your card statement before you pay again.",
      CLOSE,
      CARD_STARTED,
    ],
    [
      "a refunded payment",
      failed(card(), { code: "refunded" }),
      "Transak couldn't complete your top-up and is returning $52.06 to your card.",
      START_OVER,
      { ...CARD_STARTED, reason: "REFUNDED" },
    ],
    [
      "a refund with no provider or charge kept",
      failed(
        { ...cardRecord(), sourceAmount: undefined, sourceSymbol: undefined },
        { code: "refunded" },
      ),
      "Meld couldn't complete your top-up and is returning the money to your card.",
      START_OVER,
      { provider: "Meld", reason: "REFUNDED", reference: REFERENCE },
    ],
  ];

  const bankRows: Row[] = [
    ...(["failed", "declined", "cancelled"] as const).map((code): Row => [
      `a transfer ended ${code}`,
      failed(bank(), { code }),
      "Transak couldn't accept your bank transfer and is returning the money to your bank account.",
      START_OVER,
      { ...CARD_STARTED, reason: code === "failed" ? undefined : code.toUpperCase() },
    ]),
    [
      "a transfer Meld cannot be asked about",
      unobserved(bank()),
      "We can't confirm your bank transfer with Transak. Check with your bank before you send the money again.",
      CLOSE,
      CARD_STARTED,
    ],
    [
      "a refunded transfer",
      failed(bank(), { code: "refunded" }),
      "Transak couldn't complete your top-up and is returning the money to your bank account.",
      START_OVER,
      { ...CARD_STARTED, reason: "REFUNDED" },
    ],
  ];

  const direct = (): TopUpRecord => ({
    ...cryptoRecord(POLKADOT_DOT),
    observedAt: { "on-burner": SENT },
  });
  /** A direct deposit the worker took and then saw leave the best chain: it never stayed. */
  const droppedDirect = (): TopUpRecord => ({
    ...cryptoRecord(POLKADOT_DOT),
    witnesses: {
      worker: {
        known: true,
        phase: "failed",
        done: false,
        fundsSeenAt: null,
        depositLeftAt: SENT,
        lastTickAt: SENT,
        at: SENT,
        failure: "deposit-lost",
      },
    },
  });
  const directRows: Row[] = [
    [
      "a direct deposit that expired short",
      expired(direct()),
      CRYPTO_EXPIRED_TEXT,
      { kind: "get-back", source: "DOT", from: "deposit-account" },
      {},
    ],
    [
      "a direct deposit that expired with another token",
      expired({
        ...direct(),
        depositMismatch: { kind: "token", asset: "USDT", amount: "1000000", at: SENT },
      }),
      CRYPTO_EXPIRED_TEXT,
      { kind: "get-back", source: "USDT", from: "deposit-account" },
      {},
    ],
    [
      "a direct deposit that failed otherwise",
      failed(direct(), { kind: "unknown", message: "The deposit could not be read" }),
      "The deposit could not be read",
      CLOSE,
      {},
    ],
    [
      "a direct deposit that expired after the network dropped its transfer",
      expired(droppedDirect()),
      CRYPTO_EXPIRED_TEXT,
      CLOSE,
      {},
    ],
    [
      "a direct deposit that expired after the app took back its sighting",
      expired({
        ...cryptoRecord(POLKADOT_DOT),
        depositDroppedAt: SENT,
        witnesses: {
          worker: {
            known: true,
            phase: "failed",
            done: false,
            fundsSeenAt: null,
            lastTickAt: SENT,
            at: SENT,
            failure: "expired",
          },
        },
      }),
      CRYPTO_EXPIRED_TEXT,
      CLOSE,
      {},
    ],
    [
      "a direct deposit that expired short after its transfer was dropped",
      expired({
        ...droppedDirect(),
        depositMismatch: { kind: "short", asset: "DOT", amount: "1000000", at: SENT },
      }),
      CRYPTO_EXPIRED_TEXT,
      { kind: "get-back", source: "DOT", from: "deposit-account" },
      {},
    ],
  ];

  it.each([...cardRows, ...bankRows, ...directRows])(
    "words %s",
    (_, topUp, text, action, details) => {
      expect(failureOf(topUp)).toEqual({ text, action, details });
    },
  );

  it.each([
    [
      "the card window closed before a payment",
      expired(unpaid(card())),
      { text: "We didn't receive your payment. No money was taken.", action: START_OVER },
    ],
    [
      "the bank window closed before a transfer",
      expired(unpaid(bank())),
      {
        text: "We haven't received your bank transfer. If it arrives later, Transak returns it to your bank account.",
        action: CLOSE,
      },
    ],
    [
      "Meld unobserved before any payment",
      unobserved(unpaid(card())),
      {
        text: "We can't confirm your payment with Transak. Check your card statement before you pay again.",
        action: CLOSE,
      },
    ],
    [
      "the deposit window closed with no deposit",
      expired(cryptoRecord()),
      {
        text: CRYPTO_EXPIRED_TEXT,
        action: { kind: "get-back", source: "DOT", from: "deposit-account" },
      },
    ],
  ] satisfies [string, TopUpRecord, PartFailure][])(
    "fails Started when %s",
    (_, topUp, expected) => {
      const timeline = createTopUpTimelines()(topUp, NOW);
      expect(timeline && marks(timeline.view)).toBe("✕○○○○○○");
      expect(timeline?.failure).toMatchObject(expected);
    },
  );

  const SAFE = "Your money is safe, and you won't need to pay again.";
  /** A card top-up the worker or core failed past Received, with the worker's `cause`. */
  function polkadot(
    facts: Partial<TopUpRecord>,
    cause?: string,
    failure: Partial<RequestFailure> = {},
  ): TopUpRecord {
    const kind = failure.kind ?? "mint";
    return failed(
      record(facts, { ...received, ...(cause === undefined ? {} : { failure: cause }) }),
      {
        kind,
        step: "swap",
        recoverable: true,
        ...failure,
      },
    );
  }
  const moved = { converted, observedAt: { "cash-on-people": MOVED } };

  it.each([
    [
      "the PSM held the mint",
      polkadot({}, "held"),
      "✕",
      `We couldn't convert your money to CASH. ${SAFE}`,
      TRY_AGAIN,
    ],
    [
      "the conversion ran out of time",
      polkadot({}, "timeout"),
      "✕",
      `Converting your money to CASH took too long. ${SAFE}`,
      TRY_AGAIN,
    ],
    [
      "less CASH arrived on People",
      polkadot({ converted }, "shortfall"),
      "●✕",
      `We received less CASH than expected. ${SAFE}`,
      TRY_AGAIN,
    ],
    [
      "the arrival ran out of time",
      polkadot({ converted }, "timeout"),
      "●✕",
      `Moving your CASH to your account took too long. ${SAFE}`,
      TRY_AGAIN,
    ],
    [
      "the claim ran out of time",
      polkadot(moved, "timeout"),
      "●●✕",
      `We couldn't add CASH to your balance. ${SAFE}`,
      TRY_AGAIN,
    ],
    [
      "the Host added nothing",
      polkadot(moved, "claim"),
      "●●✕",
      `We couldn't add CASH to your balance. ${SAFE}`,
      TRY_AGAIN,
    ],
    [
      "core failed the claim",
      polkadot(moved),
      "●●✕",
      `We couldn't add CASH to your balance. ${SAFE}`,
      TRY_AGAIN,
    ],
    [
      "core found the credit short",
      polkadot(moved, undefined, { kind: "under-credit", recoverable: false }),
      "●●✕",
      `We couldn't add CASH to your balance. ${SAFE}`,
      CLOSE,
    ],
  ] satisfies [string, TopUpRecord, string, string, FailureAction][])(
    "words the Polkadot part when %s",
    (_, topUp, polkadotMarks, text, action) => {
      const timeline = createTopUpTimelines()(topUp, NOW);
      expect(timeline && marks(timeline.view).slice(4, 4 + polkadotMarks.length)).toBe(
        polkadotMarks,
      );
      expect(timeline?.failure).toEqual({
        text,
        action,
        details: { provider: "Meld", reference: REFERENCE },
      });
    },
  );

  /** What makes the card fixture a direct deposit of DOT. */
  const directDot = (): Pick<TopUpRecord, "ref" | "asset"> => {
    const { ref, asset } = cryptoRecord();
    return { ref, asset };
  };
  /** `polkadot` for a direct deposit of DOT. */
  const directPolkadot = (facts: Partial<TopUpRecord>, cause: string): TopUpRecord =>
    polkadot({ ...directDot(), ...facts }, cause);
  const DOT_BACK: GetBackAction = { kind: "get-back", source: "DOT", from: "deposit-account" };

  it.each([
    ["nothing on a first failure", directPolkadot({}, "held"), undefined],
    ["the deposit back when a retry is held too", directPolkadot({ retries: 1 }, "held"), DOT_BACK],
    [
      "the deposit back when a retry runs out of time too",
      directPolkadot({ retries: 1 }, "timeout"),
      DOT_BACK,
    ],
    [
      "nothing once the CASH is on People",
      directPolkadot({ retries: 1, converted }, "shortfall"),
      undefined,
    ],
    ["nothing on a card top-up", polkadot({ retries: 1 }, "held"), undefined],
  ] satisfies [string, TopUpRecord, GetBackAction | undefined][])(
    "under Try again, offers %s",
    (_, topUp, fallback) => {
      const failure = failureOf(topUp);
      expect(failure?.action).toEqual(TRY_AGAIN);
      expect(failure?.fallback).toEqual(fallback);
    },
  );

  /** A top-up past its deposit whose worker stopped a wait on the price with `cause`. */
  const stoppedOnPrice = (facts: Partial<TopUpRecord>, cause: string): TopUpRecord =>
    failed(record(facts, { failure: cause, priceWaitSince: RECEIVED }), {
      kind: "mint",
      step: "swap",
      recoverable: true,
    });
  const PAUSED = "This top-up is paused. Your DOT is on its own account.";

  it.each([
    ["pauses a direct deposit the window ended", directDot(), "expired", PAUSED, DOT_BACK],
    ["pauses a direct deposit the buyer stopped", directDot(), "cancelled", PAUSED, DOT_BACK],
    [
      "words a card top-up as before",
      {},
      "expired",
      `We couldn't add CASH to your balance. ${SAFE}`,
      undefined,
    ],
  ] satisfies [string, Partial<TopUpRecord>, string, string, GetBackAction | undefined][])(
    "%s on a wait on the price",
    (_, facts, cause, text, fallback) => {
      const timeline = createTopUpTimelines()(stoppedOnPrice(facts, cause), NOW);
      expect(timeline && marks(timeline.view)).toBe("●●●●✕○○");
      expect(timeline?.failure).toMatchObject({ text, action: TRY_AGAIN });
      expect(timeline?.failure?.fallback).toEqual(fallback);
    },
  );
});

describe("top-up timeline, detail line", () => {
  const at = (now: number) => ({ now, watchingSince: SENT });
  const provider = (at: number) => ({ provider: { status: "transaction_seen", at } }) as const;

  function checking(now: number): TopUpRecord {
    return {
      ...cardRecord(),
      observedAt: { receiving: SENT },
      witnesses: provider(now - 2 * SECOND),
    };
  }

  it.each([
    ["nothing under the card's review", checking(SENT + MINUTE), meldCardRoute, SENT + MINUTE],
    [
      "nothing once the payment is accepted",
      {
        ...cardRecord(),
        observedAt: { receiving: SENT, sending: SENT + MINUTE },
        witnesses: provider(SENT + 2 * MINUTE - 2 * SECOND),
      },
      meldCardRoute,
      SENT + 2 * MINUTE,
    ],
    [
      "nothing while the funds are arriving",
      record({}, { lastTickAt: SENT + 10 * SECOND }),
      sentRoute,
      SENT + 12 * SECOND,
    ],
    [
      "nothing once the deposit is spotted, until the worker counts its block",
      record({ observedAt: { "on-burner": SENT } }, { lastTickAt: SENT + 10 * SECOND }),
      sentRoute,
      SENT + 12 * SECOND,
    ],
    [
      "nothing while the deposit converts",
      record(
        { conversionPreparedAt: RECEIVED + 5 * SECOND },
        { ...received, lastTickAt: RECEIVED + 8 * SECOND },
      ),
      sentRoute,
      RECEIVED + 10 * SECOND,
    ],
    [
      "nothing while the Host adds the CASH",
      record(
        {
          converted,
          observedAt: { "cash-on-people": MOVED },
          claimRegisteredAt: MOVED + 5 * SECOND,
        },
        { ...received, lastTickAt: MOVED + 9 * SECOND },
      ),
      sentRoute,
      MOVED + 10 * SECOND,
    ],
  ] satisfies [string, TopUpRecord, TimelineRoute, number][])(
    "shows %s",
    (_, topUp, route, now) => {
      expect(openedTimeline(topUp, route, at(now)).detail).toBeUndefined();
    },
  );

  it("counts no confirmations once the worker follows the spotted deposit: it takes it at the best block", () => {
    const spotted = record(
      { depositInBlock: { block: 110, finalizedAtSeen: 100, finalized: 105, best: 120 } },
      { lastTickAt: SENT + 10 * SECOND },
    );
    const timeline = openedTimeline(spotted, sentRoute, at(SENT + 12 * SECOND));
    expect(timeline.message).toEqual(normal("We've spotted your deposit"));
    expect(timeline.detail).toBeUndefined();
  });
});
