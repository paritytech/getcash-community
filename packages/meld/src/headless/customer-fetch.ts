// The fetch for the adapter's customer routes. It proves the customer key once, keeps the token in
// memory only, and sends it on each call.

import { fromBase64Url, isCustomerRefusal, toBase64Url, untilAborted, withHeader } from "../auth";

/** The customer key, as `deriveCustomerKey` of `@getsome/ephemeral` gives it. */
export interface CustomerKeyLike {
  publicKey: Uint8Array;
  signChallenge(challenge: Uint8Array): Uint8Array;
}

export interface CustomerFetchConfig {
  /** Base URL of the onramp adapter service. */
  baseUrl: string;
  /** Asked for at the first handshake, and again at each renewal. */
  key(): Promise<CustomerKeyLike>;
  /** Proves the caller: `devAdapterFetch` or `personhoodAdapterFetch`. */
  fetchImpl?: typeof fetch;
}

interface CustomerToken {
  token: string;
  expiresAtMs: number;
}

const RENEW_BEFORE_EXPIRY_MS = 30_000;
const HANDSHAKE_TIMEOUT_MS = 10_000;

const isToken = (value: unknown): value is CustomerToken =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as CustomerToken).token === "string" &&
  typeof (value as CustomerToken).expiresAtMs === "number";

/**
 * A refused handshake answers the call with the adapter's refusal, so callers read it like any
 * other. A token the adapter refuses is renewed once.
 */
export function customerAdapterFetch(config: CustomerFetchConfig): typeof fetch {
  const doFetch: typeof fetch = (input, init) => (config.fetchImpl ?? fetch)(input, init);
  const base = config.baseUrl.replace(/\/$/, "");
  let held: CustomerToken | undefined;
  let pending: Promise<CustomerToken | Response> | undefined;

  const post = (path: string, body: unknown) =>
    doFetch(`${base}${path}`, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(HANDSHAKE_TIMEOUT_MS),
    });

  async function handshake(): Promise<CustomerToken | Response> {
    const issued = await post("/customer/challenge", {});
    if (!issued.ok) return issued;
    const { challenge } = (await issued.json()) as { challenge?: unknown };
    if (typeof challenge !== "string") throw new Error("[meld] the adapter sent no challenge");
    const key = await config.key();
    const redeemed = await post("/customer/token", {
      challenge,
      publicKey: toBase64Url(key.publicKey),
      signature: toBase64Url(key.signChallenge(fromBase64Url(challenge))),
    });
    if (!redeemed.ok) return redeemed;
    const token: unknown = await redeemed.json();
    if (!isToken(token)) throw new Error("[meld] the adapter sent no customer token");
    return (held = { token: token.token, expiresAtMs: token.expiresAtMs });
  }

  function token(): Promise<CustomerToken | Response> {
    if (held !== undefined && held.expiresAtMs - RENEW_BEFORE_EXPIRY_MS > Date.now()) {
      return Promise.resolve(held);
    }
    pending ??= handshake().finally(() => (pending = undefined));
    return pending;
  }

  return async (input, init) => {
    for (let attempt = 0; ; attempt++) {
      const used = await untilAborted(token(), init?.signal);
      if (used instanceof Response) return used;
      const res = await doFetch(input, withHeader(init, "x-customer-token", used.token));
      if (attempt > 0 || !(await isCustomerRefusal(res))) return res;
      if (held === used) held = undefined;
    }
  };
}
