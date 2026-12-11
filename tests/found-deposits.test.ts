// The rules of the daily read of finished top-ups' accounts: which top-ups it covers, what each
// round asks of the chain, what the answers say each account holds, what becomes of each
// holding, and the top-up a find becomes.

import { describe, expect, it } from "vitest";
import { TOKENS } from "@getsome/core";
import type { ConversionRoute, DepositValue } from "@getsome/funding";
import {
  CLAIM_IDS_PER_ROUND,
  claimIdOffsetOf,
  endedUnsent,
  finishedTopUps,
  flaggedTokenReads,
  FOUND_CHECK_LIMIT,
  foundDeposit,
  foundDepositHandoff,
  foundDepositRecord,
  heldTokens,
  isFind,
  nextFoundDeposit,
  ownTokenReads,
  worthPricing,
  type FinishedTopUp,
  type FoundDeposit,
  type HeldToken,
} from "../app/funding/requests/found-deposits";
import { migrateRecord } from "../app/funding/requests/migrate";
import {
  isDirectDeposit,
  type Observation,
  type RequestRecord,
  type TopUpRecord,
  type WorkerHandoffPayload,
} from "../app/funding/requests/model";
import { applyTopUp } from "../app/funding/requests/transitions/top-up";
import { requestRefOf } from "../app/utils/request-index";
import type { AccountOnAh } from "../lib/coinage-live";
import { awaitingDepositCryptoRecord, FIXTURE_NOW, settledCardRecord } from "./fixtures/requests";

const USDT_ROUTE: ConversionRoute = { tier: "psm", external: "USDT", feeRate: 0 };

/** A settled top-up under `sourceId` on its own account, started `minutesAgo`. */
function settled(
  sourceId: string,
  tradeN: number,
  minutesAgo: number,
  conversion: ConversionRoute = { tier: "pool" },
): TopUpRecord {
  const ref = requestRefOf(sourceId, tradeN);
  const record = migrateRecord(
    {
      ...settledCardRecord,
      sourceId,
      tradeN,
      startedAt: FIXTURE_NOW - minutesAgo * 60_000,
      depositAddress: `account-${sourceId}-${tradeN}`,
    },
    ref,
    FIXTURE_NOW,
  );
  if (record === null) throw new Error("fixture did not migrate");
  return { ...(record as TopUpRecord), conversion };
}

const topUp = (address: string, paidIn: FinishedTopUp["paidIn"], tradeN = 1): FinishedTopUp => ({
  ref: requestRefOf("fixture", tradeN),
  address,
  paidIn,
});

const account = (free = 0n, sufficients = 0, consumers = 0): AccountOnAh => ({
  free,
  sufficients,
  consumers,
});

const read = (address: string, token: "DOTUSD" | "USDT" | "USDC") => ({
  address,
  assetId: TOKENS[token].assetHubId,
  token: TOKENS[token].symbol,
});
const everyStable = (address: string) => [
  read(address, "DOTUSD"),
  read(address, "USDT"),
  read(address, "USDC"),
];

describe("finished top-ups' accounts", () => {
  it("covers every finished top-up on every route, most recent first, and nothing else", () => {
    const open = migrateRecord(awaitingDepositCryptoRecord, requestRefOf("dot-assethub", 3), 0)!;
    const sent = {
      ...settled("wd:usdt-assethub", 1, 5),
      kind: "withdrawal",
      status: { kind: "sent", at: FIXTURE_NOW },
    } as unknown as RequestRecord;

    const checked = finishedTopUps([
      settled("dot-assethub", 1, 30),
      open,
      settled("meld-card", 1, 10, USDT_ROUTE),
      sent,
      settled("meld-bank", 2, 20, { tier: "dotusd" }),
    ]);

    expect(checked).toEqual([
      {
        ref: requestRefOf("meld-card", 1),
        address: "account-meld-card-1",
        paidIn: TOKENS.USDT,
      },
      {
        ref: requestRefOf("meld-bank", 2),
        address: "account-meld-bank-2",
        paidIn: TOKENS.DOTUSD,
      },
      {
        ref: requestRefOf("dot-assethub", 1),
        address: "account-dot-assethub-1",
        paidIn: TOKENS.PAS,
      },
    ]);
  });

  it("reads an account once, under its first top-up, and not while a found deposit on it is open", () => {
    const found = (tradeN: number, round: number, record: TopUpRecord): TopUpRecord => ({
      ...record,
      ref: requestRefOf("dot-assethub", tradeN, round),
    });
    const running = migrateRecord(awaitingDepositCryptoRecord, requestRefOf("dot-assethub", 2), 0);

    const checked = finishedTopUps([
      settled("dot-assethub", 1, 30),
      found(1, 1, settled("dot-assethub", 1, 20)),
      settled("dot-assethub", 2, 10),
      found(2, 1, settled("dot-assethub", 2, 5)),
      found(2, 2, running as TopUpRecord),
    ]);

    expect(checked.map(({ ref }) => ref)).toEqual([requestRefOf("dot-assethub", 1)]);
  });

  it("stops at the limit, keeping the most recent", () => {
    const records = Array.from({ length: FOUND_CHECK_LIMIT + 1 }, (_, i) =>
      settled("dot-assethub", i + 1, i),
    );

    const checked = finishedTopUps(records.reverse());

    expect(checked).toHaveLength(FOUND_CHECK_LIMIT);
    expect(checked[0]?.ref).toEqual(requestRefOf("dot-assethub", 1));
  });

  it("round one reads the stable a top-up was paid in, and none for the native", () => {
    const reads = ownTokenReads([
      topUp("account-1", TOKENS.PAS),
      topUp("account-2", TOKENS.USDT),
      topUp("account-3", TOKENS.DOTUSD),
    ]);

    expect(reads).toEqual([read("account-2", "USDT"), read("account-3", "DOTUSD")]);
  });

  it("round two reads every stable where the chain counts a token the top-up did not leave", () => {
    const topUps = [
      topUp("closed", TOKENS.PAS),
      topUp("native-and-a-token", TOKENS.PAS),
      topUp("native-and-a-consumer", TOKENS.PAS),
      topUp("own-stable-alone", TOKENS.USDT),
      topUp("own-stable-and-another", TOKENS.USDT),
      topUp("own-stable-gone", TOKENS.USDC),
    ];
    const accounts = [
      account(),
      account(0n, 1),
      account(5n, 0, 1),
      account(0n, 1),
      account(0n, 2),
      account(0n, 1),
    ];
    const ownReads = ownTokenReads(topUps);

    const reads = flaggedTokenReads(topUps, accounts, ownReads, [12_000n, 12_000n, 0n]);

    expect(reads).toEqual([
      ...everyStable("native-and-a-token"),
      ...everyStable("native-and-a-consumer"),
      ...everyStable("own-stable-and-another"),
      ...everyStable("own-stable-gone"),
    ]);
  });

  it("lists every token an account holds, and no account that holds none", () => {
    const topUps = [
      topUp("closed", TOKENS.PAS, 1),
      topUp("native", TOKENS.PAS, 2),
      topUp("two-stables", TOKENS.USDT, 3),
    ];
    const accounts = [account(), account(80_000_000_000n), account(0n, 2)];
    const ownReads = ownTokenReads(topUps);
    const flagged = everyStable("two-stables");

    // The second read of a holding is the one kept.
    const held = heldTokens(
      topUps,
      accounts,
      [...ownReads, ...flagged],
      [12_000n, 0n, 13_000n, 44_000_000n],
    );

    expect(held).toEqual([
      { ref: requestRefOf("fixture", 2), address: "native", token: "DOT", amount: 80_000_000_000n },
      { ref: requestRefOf("fixture", 3), address: "two-stables", token: "USDT", amount: 13_000n },
      {
        ref: requestRefOf("fixture", 3),
        address: "two-stables",
        token: "USDC",
        amount: 44_000_000n,
      },
    ]);
  });
});

describe("what becomes of a holding", () => {
  const RULES = { decimals: 2, minimum: "1", maximum: "5000" };
  const POOL: ConversionRoute = { tier: "pool" };
  const holding = (token: string, amount: bigint): HeldToken => ({
    ref: requestRefOf("fixture", 1),
    address: "account",
    token,
    amount,
  });
  const worth = (receive: bigint): DepositValue => ({
    receive,
    remoteFeeBuffer: 0n,
    keepNativeForFees: 0n,
  });

  it("is not priced under the minimum: a stable at face value, the native at its price", () => {
    expect(worthPricing(holding("USDT", 12_000n), null, RULES)).toBe(false);
    // Half a native at 2 CASH each is the minimum.
    expect(worthPricing(holding("DOT", 5_000_000_000n), 2_000_000n, RULES)).toBe(true);
    expect(worthPricing(holding("DOT", 4_999_999_999n), 2_000_000n, RULES)).toBe(false);
  });

  it("is a find from the minimum to the maximum, both included", () => {
    const delivered = [990_000n, 1_000_000n, 5_000_000_000n, 5_000_010_000n];

    expect(delivered.map((receive) => isFind(receive, RULES))).toEqual([false, true, true, false]);
  });

  it("converts by itself up to a 1% loss to its size, and asks above it", () => {
    // A hundredth of it, 100, trades one for one.
    const held = holding("DOT", 10_000n);

    expect(foundDeposit(held, POOL, worth(990_000_000n), [9_900n, 100n])).toEqual({
      kind: "convert",
      held,
      route: POOL,
      value: worth(990_000_000n),
      fair: 1_000_000_000n,
    });
    expect(foundDeposit(held, POOL, worth(989_900_000n), [9_899n, 100n])?.kind).toBe("ask");
  });

  it("never asks on a fixed rate", () => {
    const held = holding("USDT", 5_000_000_000n);

    expect(foundDeposit(held, USDT_ROUTE, worth(4_999_990_000n), null)).toEqual({
      kind: "convert",
      held,
      route: USDT_ROUTE,
      value: worth(4_999_990_000n),
      fair: 4_999_990_000n,
    });
  });
});

describe("the top-up a found deposit becomes", () => {
  const FIRST = requestRefOf("meld-card", 7);
  const NOW = FIXTURE_NOW;
  /** The hand-off of the card top-up the account was made for. */
  const FIRST_HANDOFF: WorkerHandoffPayload = {
    label: "onramp:eph:meld-card:7",
    burnerAddress: "account",
    depositExpiresAt: NOW - 86_400_000,
    settleAmount: "50000000",
    underlyingAssetId: 1337,
    peopleParaId: 1004,
    assetHubGenesis: `0x${"aa".repeat(32)}`,
    peopleGenesis: `0x${"bb".repeat(32)}`,
    remoteFeeBuffer: "500000000",
    keepNativeForFees: "100000000",
    keepAliveNative: "100000000",
    askRoundingNative: "5",
    exactClaim: true,
    tier: "pool",
  };
  const find: FoundDeposit = {
    kind: "convert",
    held: { ref: FIRST, address: "account", token: "USDT", amount: 25_000_000n },
    route: USDT_ROUTE,
    value: {
      receive: 24_990_000n,
      remoteFeeBuffer: 10_000n,
      keepNativeForFees: 0n,
      quotedDeposit: 25_000_000n,
    },
    fair: 24_990_000n,
  };
  /** 25 USDC the pool gives 24.3 CASH for, and 25.106789 at the rate a hundredth of it gets. */
  const large: FoundDeposit = {
    kind: "ask",
    held: { ...find.held, token: "USDC" },
    route: { tier: "pool", external: "USDC" },
    value: { ...find.value, receive: 24_300_000n },
    fair: 25_106_789n,
  };

  it("takes the round after the highest any record or worker job has on its account", () => {
    const taken = [
      FIRST,
      requestRefOf("meld-card", 7, 1),
      requestRefOf("meld-card", 7, 3),
      requestRefOf("meld-card", 8, 9),
      requestRefOf("meld-bank", 7, 5),
    ];

    expect(nextFoundDeposit(FIRST, [FIRST])).toEqual(requestRefOf("meld-card", 7, 1));
    expect(nextFoundDeposit(FIRST, taken)).toEqual(requestRefOf("meld-card", 7, 4));
    // A legacy ref with no source runs on the default source's account.
    expect(
      nextFoundDeposit(requestRefOf(undefined, 2), [requestRefOf("dot-assethub", 2, 1)]),
    ).toEqual(requestRefOf(undefined, 2, 2));
  });

  it("gives each round claim ids of its own, up to the worker's ceiling", () => {
    const offsets = [FIRST, requestRefOf("meld-card", 7, 1), requestRefOf("meld-card", 7, 2)].map(
      claimIdOffsetOf,
    );
    expect(offsets).toEqual([0, CLAIM_IDS_PER_ROUND, 2 * CLAIM_IDS_PER_ROUND]);

    const last = Math.floor(2 ** 31 / CLAIM_IDS_PER_ROUND);
    expect(nextFoundDeposit(FIRST, [requestRefOf("meld-card", 7, last - 1)])).toEqual(
      requestRefOf("meld-card", 7, last),
    );
    expect(nextFoundDeposit(FIRST, [requestRefOf("meld-card", 7, last)])).toBeNull();
  });

  it("converts with the account's key, the route and figures of what was found, and claims every cent", () => {
    const ref = requestRefOf("meld-card", 7, 2);

    expect(foundDepositHandoff(find, FIRST_HANDOFF, ref)).toEqual({
      label: "onramp:eph:meld-card:7",
      burnerAddress: "account",
      depositExpiresAt: FIRST_HANDOFF.depositExpiresAt,
      settleAmount: "24990000",
      underlyingAssetId: 1337,
      peopleParaId: 1004,
      assetHubGenesis: FIRST_HANDOFF.assetHubGenesis,
      peopleGenesis: FIRST_HANDOFF.peopleGenesis,
      remoteFeeBuffer: "10000",
      keepNativeForFees: "0",
      quotedDeposit: "25000000",
      tier: "psm",
      external: "USDT",
      feeRate: 0,
      claimIdOffset: 2 * CLAIM_IDS_PER_ROUND,
    });
  });

  it("starts as a direct deposit of the token found, asked for the CASH it delivers", () => {
    const ref = requestRefOf("meld-card", 7, 1);
    const handoff = { ...foundDepositHandoff(find, FIRST_HANDOFF, ref), depositExpiresAt: NOW + 5 };

    const record = foundDepositRecord(find, ref, handoff, NOW);

    expect(record).toMatchObject({
      ref,
      amountHuman: "24.99",
      chain: "Polkadot",
      asset: "USDT",
      sourceAmount: "25",
      sourceSymbol: "USDT",
      startedAt: NOW,
      depositAddress: "account",
      route: "crypto",
      deposit: { address: "account", amount: "25000000", formatted: "25", assetSymbol: "USDT" },
      deadline: { depositExpiresAt: NOW + 5, source: "route" },
      handoff,
      conversion: USDT_ROUTE,
      status: { kind: "awaiting-deposit" },
      rail: { provider: "manual" },
    });
    expect(isDirectDeposit(record)).toBe(true);
  });

  it("asks a find that loses too much to its size for its fair value in whole cents, and marks it", () => {
    const ref = requestRefOf("meld-card", 7, 1);

    const handoff = foundDepositHandoff(large, FIRST_HANDOFF, ref);

    expect(handoff).toEqual({
      ...foundDepositHandoff({ ...large, kind: "convert" }, FIRST_HANDOFF, ref),
      settleAmount: "25100000",
    });
    expect(foundDepositRecord(large, ref, handoff, NOW)).toMatchObject({
      amountHuman: "25.1",
      asksFirst: true,
      handoff,
    });
    expect(foundDepositRecord(find, ref, handoff, NOW)).not.toHaveProperty("asksFirst");
  });

  it.each([
    ["kept while the buyer asked it back", "cancelled", false],
    ["let go once its deposit window ended the wait", "expired", true],
  ])("is %s", (_, failure, letGo) => {
    const ref = requestRefOf("meld-card", 7, 1);
    const job = {
      done: false,
      fundsSeenAt: null,
      priceWaitSince: NOW,
      lastTickAt: NOW,
      claim: null,
    };
    const stopped = (
      [
        { source: "chain", at: NOW, burnerNative: "25000000", finality: "best", via: "probe" },
        { source: "worker", at: NOW, job: { ...job, phase: "await-native" } },
        { source: "worker", at: NOW + 1, job: { ...job, phase: "failed", failure } },
      ] satisfies Observation[]
    ).reduce(applyTopUp, foundDepositRecord(large, ref, FIRST_HANDOFF, NOW));

    expect(stopped.status).toMatchObject({ kind: "failed", recoverable: true });
    expect(endedUnsent(stopped)).toBe(letGo);
    // The account read empty ends it either way.
    const emptied = applyTopUp(stopped, {
      source: "user",
      at: NOW + 2,
      event: "deposit-taken-back",
    });
    expect(emptied).toMatchObject({ status: { kind: "expired" }, depositTakenBackAt: NOW + 2 });
    expect(endedUnsent(emptied)).toBe(true);
  });

  it("is let go once it ended with nothing sent, and kept otherwise", () => {
    const ref = requestRefOf("meld-card", 7, 1);
    const record = foundDepositRecord(find, ref, FIRST_HANDOFF, NOW);
    const expired: TopUpRecord = { ...record, status: { kind: "expired", at: NOW } };

    expect(endedUnsent(record)).toBe(false);
    expect(endedUnsent(expired)).toBe(true);
    expect(
      endedUnsent({ ...expired, status: { kind: "failed", at: NOW, recoverable: true } }),
    ).toBe(true);
    expect(endedUnsent({ ...expired, conversionPreparedAt: NOW })).toBe(false);
    expect(endedUnsent({ ...expired, claimRegisteredAt: NOW })).toBe(false);
    // The first top-up on the account is never one.
    expect(endedUnsent({ ...expired, ref: FIRST })).toBe(false);
  });
});
