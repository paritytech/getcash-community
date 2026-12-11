// The index of open requests. An entry is keyed on the source id, the per-source trade number
// and the round, when the request has one; an entry with no source id resolves to the bare
// storage key.

/**
 * One open request's identity: its source id, when known, its per-source trade number, and its
 * round when it is not the first request on its key. The source id and the trade number pick the
 * key; the round, a whole number from 1, only tells the requests on one key apart.
 */
export interface RequestRef {
  sourceId?: string;
  tradeN: number;
  round?: number;
}

const isRound = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 1;

/** Builds a ref; a missing source id or round is left out. */
export const requestRefOf = (
  sourceId: string | undefined,
  tradeN: number,
  round?: number,
): RequestRef => ({
  ...(sourceId ? { sourceId } : {}),
  tradeN,
  ...(round === undefined ? {} : { round }),
});

/** True when two refs name the same request. */
export const sameRequestRef = (a: RequestRef, b: RequestRef): boolean =>
  a.tradeN === b.tradeN && a.sourceId === b.sourceId && a.round === b.round;

/** What a round adds to the end of a request's written name: `/<round>`, nothing without one. */
export const roundSuffix = (ref: RequestRef): string =>
  ref.round === undefined ? "" : `/${ref.round}`;

/** Stable key for a ref: `${sourceId}#${tradeN}`, the source id empty when absent, then the
 *  round's suffix. */
export function requestRefKey(ref: RequestRef): string {
  return `${ref.sourceId ?? ""}#${ref.tradeN}${roundSuffix(ref)}`;
}

/** The inverse of `requestRefKey`; null for anything that is not one. */
export function parseRequestRefKey(key: string): RequestRef | null {
  const match = /^([^#]*)#(\d+)(?:\/(\d+))?$/.exec(key);
  if (match === null) return null;
  const tradeN = Number(match[2]);
  if (!Number.isSafeInteger(tradeN) || tradeN < 1) return null;
  const round = match[3] === undefined ? undefined : Number(match[3]);
  if (round !== undefined && !isRound(round)) return null;
  return requestRefOf(match[1] || undefined, tradeN, round);
}

/** Newest first: by trade number, then by round, a request without one last. */
const newestFirst = (a: RequestRef, b: RequestRef): number =>
  b.tradeN - a.tradeN || (b.round ?? 0) - (a.round ?? 0);

/** Serializes refs newest first, de-duplicated by key. */
export function serializeRequestIndex(refs: readonly RequestRef[]): string {
  const seen = new Set<string>();
  const unique: RequestRef[] = [];
  for (const ref of refs) {
    const k = requestRefKey(ref);
    if (seen.has(k)) continue;
    seen.add(k);
    unique.push(ref.sourceId === undefined ? requestRefOf(undefined, ref.tradeN, ref.round) : ref);
  }
  unique.sort(newestFirst);
  return JSON.stringify(unique);
}

/**
 * Parses a serialized index. Unrecognizable input reads as no open requests and bad entries are
 * skipped. A bare trade number reads as a ref with no source id, and a round that is not a whole
 * number from 1 reads as none.
 */
export function parseRequestIndex(raw: string | null): RequestRef[] {
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const refs: RequestRef[] = [];
  for (const entry of parsed) {
    if (Number.isInteger(entry) && (entry as number) >= 1) {
      refs.push({ tradeN: entry as number }); // a bare trade number
    } else if (
      entry !== null &&
      typeof entry === "object" &&
      Number.isInteger((entry as RequestRef).tradeN) &&
      (entry as RequestRef).tradeN >= 1
    ) {
      const e = entry as RequestRef;
      refs.push({
        ...(typeof e.sourceId === "string" ? { sourceId: e.sourceId } : {}),
        tradeN: e.tradeN,
        ...(isRound(e.round) ? { round: e.round } : {}),
      });
    }
  }
  const seen = new Set<string>();
  const unique = refs.filter((ref) => {
    const k = requestRefKey(ref);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  unique.sort(newestFirst);
  return unique;
}
