// The rules of the daily read of finished top-ups' accounts: which top-ups it covers, what each
// round asks of the chain, what the answers say each account holds, and what becomes of each
// holding.

import { describe, expect, it } from "vitest";
import { TOKENS } from "@getsome/core";
import type { ConversionRoute } from "@getsome/funding";
import {
  finishedTopUps,
  flaggedTokenReads,
  FOUND_CHECK_LIMIT,
  foundDeposit,
  heldTokens,
  isFind,
  ownTokenReads,
  worthPricing,
  type FinishedTopUp,
  type HeldToken,
} from "../app/funding/requests/found-deposits";
import { migrateRecord } from "../app/funding/requests/migrate";
import type { RequestRecord, TopUpRecord } from "../app/funding/requests/model";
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

  it("converts by itself up to a 2% loss to its size, and asks above it", () => {
    // A hundredth of it, 100, trades one for one.
    const held = holding("DOT", 10_000n);

    expect(foundDeposit(held, POOL, 980_000_000n, [9_800n, 100n])).toEqual({
      kind: "convert",
      held,
      route: POOL,
      receive: 980_000_000n,
      fair: 1_000_000_000n,
    });
    expect(foundDeposit(held, POOL, 979_900_000n, [9_799n, 100n])?.kind).toBe("ask");
  });

  it("never asks on a fixed rate", () => {
    const held = holding("USDT", 5_000_000_000n);

    expect(foundDeposit(held, USDT_ROUTE, 4_999_990_000n, null)).toEqual({
      kind: "convert",
      held,
      route: USDT_ROUTE,
      receive: 4_999_990_000n,
      fair: 4_999_990_000n,
    });
  });
});
