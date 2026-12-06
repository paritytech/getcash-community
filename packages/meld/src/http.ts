// The adapter's HTTP boundary: sends a request, reads the JSON answer and maps a refusal to the
// buyer-facing error the rest of the package handles.

import { isPersonhoodUnavailable } from "./auth";

/** The detail the adapter attached to a tag: a threshold on BelowMinimum/AboveMaximum, or its own
 *  `{ code, message }` on the catch-all `Other`. */
interface TagValue {
  amount?: string;
  currency?: string;
  code?: string;
  message?: string;
  /** On a 409 for an existing request: the id of that request. */
  fundingRequestId?: string;
}

/** "your region (Germany)" when the asked country is known — the geo-detected default makes the
 *  region worth naming — and the bare phrase when no country was on the request. */
function regionPhrase(region?: string): string {
  if (!region) return "your region";
  let name: string | undefined;
  try {
    name = new Intl.DisplayNames(["en"], { type: "region" }).of(region) ?? undefined;
  } catch {
    // A malformed code names itself.
  }
  // ICU answers "Unknown Region" for a well-formed code it has no name for; the code says more.
  return `your region (${name === undefined || name === "Unknown Region" ? region : name})`;
}

/** Buyer-facing copy for each adapter failure tag. Unknown tags fall back to a generic line naming
 *  the failed call, `what`; `region` is the ISO country the refused request asked for. */
function messageForTag(tag: string, value?: TagValue, what?: string, region?: string): string {
  switch (tag) {
    case "NoQuotesAvailable":
      return region
        ? `Not available for this payment method in ${regionPhrase(region)}. Try another method.`
        : "Not available for this payment method or region. Try another method.";
    case "RegionUnavailable":
      return `Not available in ${regionPhrase(region)} yet.`;
    case "BelowMinimum":
      return value
        ? `Below the minimum. The minimum for ${regionPhrase(region)} is ${value.amount} ${value.currency}.`
        : "That amount is below the minimum.";
    case "AboveMaximum":
      return value
        ? `Above the maximum. The maximum for ${regionPhrase(region)} is ${value.amount} ${value.currency}.`
        : "That amount is above the maximum.";
    case "WrongAssetOrChain":
      return "That asset isn't supported.";
    case "RouteWithdrawn":
      return "This payment route is temporarily unavailable.";
    case "ProviderTimeout":
      return "Couldn't reach the payment provider. Please try again.";
    case "Other":
      // The adapter's catch-all. Carry its own code and message through.
      return value?.code
        ? `${value.message ?? "The payment service refused the request."} (${value.code})`
        : (value?.message ?? "The payment service refused the request. Please try again.");
    default:
      return `${what ?? "The payment"} failed (${tag}). Please try again.`;
  }
}

/** An adapter refusal: the buyer-facing message plus the adapter's code and the request id. */
export class AdapterRefusal extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | undefined,
    readonly fundingRequestId?: string,
    options?: { cause?: unknown },
    /** From a 429's `retry-after`, when the response lets the browser read it. */
    readonly retryAfterMs?: number,
    /** The fiat bound a buy quote was refused against, from a BelowMinimum/AboveMaximum that
     *  carried one. */
    readonly limit?: MeldFiatLimit,
    /** The adapter's failure tag (`NoQuotesAvailable`, `Other`, …), for logs and branching. */
    readonly tag?: string,
    /** The adapter's id for the refused call, which its own logs carry. */
    readonly requestId?: string,
  ) {
    super(message, options);
    this.name = "AdapterRefusal";
  }
}

/** A request the adapter never answered: `fetch` itself rejected, offline, blocked or timed out. */
class AdapterUnreachable extends Error {
  constructor(cause: unknown) {
    super("The adapter did not answer.", { cause });
    this.name = "AdapterUnreachable";
  }
}

export function isAdapterUnreachable(error: unknown): boolean {
  return error instanceof AdapterUnreachable;
}

/** True when a call failed because the adapter did not answer: no response at all, a 5xx (the
 *  adapter's `ProviderTimeout` when Meld did not answer it), or a 429. A refusal the adapter
 *  answered with is not one. */
export function isAdapterOutage(error: unknown): boolean {
  if (error instanceof AdapterRefusal) return error.status >= 500 || error.status === 429;
  return error instanceof AdapterUnreachable;
}

/** A buy's fiat bound, as the adapter reports it on a refused quote. */
export interface MeldFiatLimit {
  readonly bound: "min" | "max";
  /** Exact decimal text, in `currency` units. */
  readonly amount: string;
  readonly currency: string;
}

/** What the adapter said when it refused: its tag, the `Other` code under it, the status, and
 *  its id for the call. */
export interface MeldRefusal {
  readonly tag?: string;
  readonly code?: string;
  readonly status: number;
  readonly requestId?: string;
}

/** The adapter's refusal behind `error`, when it is one. */
export function refusalOf(error: unknown): MeldRefusal | undefined {
  if (!(error instanceof AdapterRefusal)) return undefined;
  return {
    status: error.status,
    ...(error.tag === undefined ? {} : { tag: error.tag }),
    ...(error.code === undefined ? {} : { code: error.code }),
    ...(error.requestId === undefined ? {} : { requestId: error.requestId }),
  };
}

/** The fiat bound `error` was refused against, when it is a buy quote refused on one. */
export function fiatLimitOf(error: unknown): MeldFiatLimit | undefined {
  return error instanceof AdapterRefusal ? error.limit : undefined;
}

function limitOf(tag: string, value?: TagValue): MeldFiatLimit | undefined {
  const bound = tag === "BelowMinimum" ? "min" : tag === "AboveMaximum" ? "max" : undefined;
  if (bound === undefined || value?.amount === undefined || value.currency === undefined) {
    return undefined;
  }
  return { bound, amount: value.amount, currency: value.currency };
}

/** `retry-after` in milliseconds: delta-seconds or an HTTP date. Undefined when absent or unreadable
 *  (a cross-origin response hides it unless the adapter exposes the header). */
function retryAfterMsOf(res: Response): number | undefined {
  const raw = res.headers?.get("retry-after");
  if (raw == null || raw.trim() === "") return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) return seconds >= 0 ? seconds * 1_000 : undefined;
  const at = Date.parse(raw);
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now());
}

/** One JSON call to the adapter. `what` names the call in the refusal copy; `region` is the ISO
 *  country a region-shaped refusal names. */
export interface AdapterHttp {
  get(path: string, what: string, timeoutMs: number): Promise<Record<string, unknown>>;
  post(
    path: string,
    body: unknown,
    what: string,
    region?: string,
  ): Promise<Record<string, unknown>>;
}

/** `fetchImpl` proves the caller: `devAdapterFetch` or `personhoodAdapterFetch`. */
export function createAdapterHttp(baseUrl: string, fetchImpl: typeof fetch = fetch): AdapterHttp {
  const doFetch = async (url: string, init: RequestInit): Promise<Response> => {
    try {
      return await fetchImpl(url, init);
    } catch (cause) {
      if (isPersonhoodUnavailable(cause)) throw cause;
      throw new AdapterUnreachable(cause);
    }
  };
  const base = baseUrl.replace(/\/$/, "");
  const headers = (): Record<string, string> => ({ accept: "application/json" });

  /**
   * Parses the adapter's JSON body. On a non-OK response, maps `{ error: { tag, value } }` to an
   * AdapterRefusal with a buyer-facing message.
   */
  async function read(
    res: Response,
    what: string,
    region?: string,
  ): Promise<Record<string, unknown>> {
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      const err = data["error"] as { tag?: string; value?: TagValue } | string | undefined;
      const tag = typeof err === "string" ? err : (err?.tag ?? String(res.status));
      const value = typeof err === "string" ? undefined : err?.value;
      console.warn(
        `[meld] ${what} failed: ${res.status} ${tag}${value ? ` ${JSON.stringify(value)}` : ""}`,
      );
      throw new AdapterRefusal(
        messageForTag(tag, value, what, region),
        res.status,
        typeof value === "object" && value !== null && "code" in value
          ? String(value.code)
          : undefined,
        typeof value?.fundingRequestId === "string" ? value.fundingRequestId : undefined,
        undefined,
        res.status === 429 ? retryAfterMsOf(res) : undefined,
        limitOf(tag, value),
        tag,
        typeof data["request_id"] === "string" ? data["request_id"] : undefined,
      );
    }
    return data;
  }

  async function post(
    path: string,
    body: unknown,
    what: string,
    region?: string,
  ): Promise<Record<string, unknown>> {
    const res = await doFetch(`${base}${path}`, {
      method: "POST",
      headers: { ...headers(), "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return read(res, what, region);
  }

  async function get(
    path: string,
    what: string,
    timeoutMs: number,
  ): Promise<Record<string, unknown>> {
    const res = await doFetch(`${base}${path}`, {
      headers: headers(),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return read(res, what);
  }

  return { get, post };
}
