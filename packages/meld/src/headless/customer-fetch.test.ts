import { afterEach, describe, expect, it, vi } from "vitest";
import { customerAdapterFetch } from "./customer-fetch";

const BASE = "https://adapter.test";
const CHALLENGE = new Uint8Array([1, 2, 3, 4, 5, 6]);
const CHALLENGE_TEXT = Buffer.from(CHALLENGE).toString("base64url");
const UNAUTHORIZED = { error: { tag: "Other", value: { code: "CUSTOMER_UNAUTHORIZED" } } };

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** An adapter whose handshake and gated answers are scripted, the last repeating. */
function adapter(script: { token?: number[]; gated?: [number, unknown][]; ttlMs?: number } = {}) {
  const calls: { path: string; token: string | null; body: unknown }[] = [];
  const signed: Uint8Array[] = [];
  let tokens = 0;
  const count = (path: string) => calls.filter((c) => c.path === path).length - 1;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const path = String(input).slice(BASE.length);
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ path, token: new Headers(init?.headers).get("x-customer-token"), body });
    if (path === "/customer/challenge") return json(200, { challenge: CHALLENGE_TEXT });
    if (path === "/customer/token") {
      const status = script.token?.[Math.min(count(path), script.token.length - 1)] ?? 200;
      if (status !== 200) return json(status, UNAUTHORIZED);
      return json(200, {
        token: `c${++tokens}`,
        expiresAtMs: Date.now() + (script.ttlMs ?? 900_000),
      });
    }
    const gated = script.gated ?? [[200, {}]];
    return json(...gated[Math.min(count(path), gated.length - 1)]!);
  }) as typeof fetch;
  const authed = customerAdapterFetch({
    baseUrl: `${BASE}/`,
    fetchImpl,
    key: async () => ({
      publicKey: new Uint8Array(32).fill(7),
      signChallenge: (challenge) => {
        signed.push(challenge);
        return new Uint8Array(64).fill(9);
      },
    }),
  });
  return { authed, calls, signed, paths: () => calls.map((c) => c.path) };
}

afterEach(() => vi.useRealTimers());

describe("customerAdapterFetch", () => {
  it("signs the challenge bytes once and carries the token on every call", async () => {
    const { authed, calls, signed, paths } = adapter();

    await Promise.all([authed(`${BASE}/readiness`), authed(`${BASE}/readiness`)]);
    await authed(`${BASE}/order`, { method: "POST", body: "{}" });

    expect(paths()).toEqual([
      "/customer/challenge",
      "/customer/token",
      "/readiness",
      "/readiness",
      "/order",
    ]);
    expect(signed).toEqual([CHALLENGE]);
    expect(calls[1]?.body).toEqual({
      challenge: CHALLENGE_TEXT,
      publicKey: Buffer.from(new Uint8Array(32).fill(7)).toString("base64url"),
      signature: Buffer.from(new Uint8Array(64).fill(9)).toString("base64url"),
    });
    expect(calls.slice(2).map((c) => c.token)).toEqual(["c1", "c1", "c1"]);
  });

  it("renews a token the adapter refuses and repeats the call once", async () => {
    const { authed, calls } = adapter({
      gated: [
        [401, UNAUTHORIZED],
        [200, {}],
      ],
    });

    expect((await authed(`${BASE}/order`)).status).toBe(200);
    expect(calls.filter((c) => c.path === "/order").map((c) => c.token)).toEqual(["c1", "c2"]);
  });

  it("gives the refusal back when a new token is refused too", async () => {
    const { authed, calls } = adapter({ gated: [[401, UNAUTHORIZED]] });

    expect((await authed(`${BASE}/order`)).status).toBe(401);
    expect(calls.filter((c) => c.path === "/order")).toHaveLength(2);
  });

  it.each([
    ["a 401 about the caller", 401, { error: { tag: "Other", value: { code: "UNAUTHORIZED" } } }],
    ["another refusal", 400, { error: { tag: "Other", value: { code: "CUSTOMER_REQUIRED" } } }],
  ])("does not renew on %s", async (_case, status, body) => {
    const { authed, paths } = adapter({ gated: [[status, body]] });

    expect((await authed(`${BASE}/order`)).status).toBe(status);
    expect(paths()).toEqual(["/customer/challenge", "/customer/token", "/order"]);
  });

  it("renews before the token ends", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const { authed, calls } = adapter({ ttlMs: 60_000 });

    await authed(`${BASE}/readiness`);
    vi.setSystemTime(1_000_000 + 29_000);
    await authed(`${BASE}/readiness`);
    vi.setSystemTime(1_000_000 + 31_000);
    await authed(`${BASE}/readiness`);

    expect(calls.filter((c) => c.path === "/readiness").map((c) => c.token)).toEqual([
      "c1",
      "c1",
      "c2",
    ]);
  });

  it("answers the call with the refusal when the handshake fails, and tries again on the next", async () => {
    const { authed, paths } = adapter({ token: [401, 200] });

    expect((await authed(`${BASE}/order`)).status).toBe(401);
    expect(paths()).not.toContain("/order");
    expect((await authed(`${BASE}/order`)).status).toBe(200);
  });
});
