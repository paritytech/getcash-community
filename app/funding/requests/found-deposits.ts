// The daily read of finished top-ups' accounts on Asset Hub, for money sent to one after its
// top-up ended: which top-ups are read, what is asked of the chain for each, and what the answers
// say each account holds. The rules alone: the store does the reading.

import { TOKENS, type TokenSpec } from "@getsome/core";
import {
  depositTokenOf,
  directAssetName,
  MANUAL_SOURCE_IDS,
  MANUAL_SOURCES,
} from "@getsome/funding";
import type { AccountOnAh } from "~~/lib/coinage-live";
import type { RequestRef } from "../../utils/request-index";
import {
  burnerAddressOf,
  conversionRouteOf,
  isFinished,
  isTopUp,
  type RequestRecord,
} from "./model";

/** Finished top-ups' accounts are read at most this often. */
export const FOUND_CHECK_MS = 86_400_000;
/** The most accounts one read covers. */
export const FOUND_CHECK_LIMIT = 1_000;

type AssetToken = TokenSpec & { assetHubId: number };
const isAssetToken = (token: TokenSpec): token is AssetToken => token.assetHubId !== undefined;

/** The direct tokens pallet-assets holds: every one but the native. */
const STABLES = MANUAL_SOURCE_IDS.map((id): TokenSpec => MANUAL_SOURCES[id].token).filter(
  isAssetToken,
);

/** A finished top-up's account and the token the top-up was paid in. */
export interface FinishedTopUp {
  ref: RequestRef;
  address: string;
  paidIn: TokenSpec;
}

/** One pallet-assets holding to read, its token named as the deposit screen names it. */
export interface TokenRead {
  address: string;
  assetId: number;
  token: string;
}

/** A token on a finished top-up's account, named as the deposit screen names it, in its base
 *  units. */
export interface HeldToken {
  ref: RequestRef;
  address: string;
  token: string;
  amount: bigint;
}

/** The top-ups one read covers: every finished one, most recent first, up to the limit. */
export function finishedTopUps(records: readonly RequestRecord[]): FinishedTopUp[] {
  return records
    .filter(isTopUp)
    .filter(isFinished)
    .sort((a, b) => b.startedAt - a.startedAt)
    .flatMap((record) => {
      const address = burnerAddressOf(record);
      if (address === null) return [];
      return [{ ref: record.ref, address, paidIn: depositTokenOf(conversionRouteOf(record)) }];
    })
    .slice(0, FOUND_CHECK_LIMIT);
}

const readOf = (address: string, token: AssetToken): TokenRead => ({
  address,
  assetId: token.assetHubId,
  token: directAssetName(token),
});

/** Round one, beside every account's record: the holding of the stable each top-up was paid in.
 *  A top-up paid in the native has none to read. */
export const ownTokenReads = (topUps: readonly FinishedTopUp[]): TokenRead[] =>
  topUps.flatMap(({ address, paidIn }) => (isAssetToken(paidIn) ? [readOf(address, paidIn)] : []));

/** Each account's holdings by token name. A later read of the same holding replaces an earlier
 *  one. */
function holdingsByAddress(
  reads: readonly TokenRead[],
  amounts: readonly bigint[],
): Map<string, Map<string, bigint>> {
  const byAddress = new Map<string, Map<string, bigint>>();
  reads.forEach(({ address, token }, i) => {
    const holdings = byAddress.get(address) ?? new Map<string, bigint>();
    byAddress.set(address, holdings.set(token, amounts[i] ?? 0n));
  });
  return byAddress;
}

/** Round two: every stable, on each account the chain counts more tokens on than its top-up
 *  explains: more than one while it holds some of the stable it was paid in, more than none
 *  otherwise. `ownAmounts` are the answers to `ownReads`, in order. */
export function flaggedTokenReads(
  topUps: readonly FinishedTopUp[],
  accounts: readonly AccountOnAh[],
  ownReads: readonly TokenRead[],
  ownAmounts: readonly bigint[],
): TokenRead[] {
  const own = holdingsByAddress(ownReads, ownAmounts);
  return topUps.flatMap(({ address, paidIn }, i) => {
    const { sufficients, consumers } = accounts[i];
    const explained = (own.get(address)?.get(directAssetName(paidIn)) ?? 0n) > 0n ? 1 : 0;
    return sufficients + consumers > explained
      ? STABLES.map((token) => readOf(address, token))
      : [];
  });
}

/** What each account holds, one entry per token with a balance: the native from the account's
 *  record, the stables from both rounds' reads. `amounts` are the answers to `reads`, in order. */
export function heldTokens(
  topUps: readonly FinishedTopUp[],
  accounts: readonly AccountOnAh[],
  reads: readonly TokenRead[],
  amounts: readonly bigint[],
): HeldToken[] {
  const stables = holdingsByAddress(reads, amounts);
  const native = directAssetName(TOKENS.PAS);
  return topUps.flatMap(({ ref, address }, i) =>
    [[native, accounts[i].free] as const, ...(stables.get(address) ?? [])]
      .filter(([, amount]) => amount > 0n)
      .map(([token, amount]) => ({ ref, address, token, amount })),
  );
}
