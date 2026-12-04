import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { OneClickClient, StatusResponse, SwapStatus } from "../src/near/api";
import { isLoopback, loadNearEnv } from "../src/near/env";
import { trackSwap } from "../src/near/track";

const status = (value: SwapStatus): StatusResponse => ({
  correlationId: "c",
  status: value,
  updatedAt: `at-${value}`,
  quoteResponse: {} as StatusResponse["quoteResponse"],
  swapDetails: { intentHashes: [], nearTxHashes: [], originChainTxHashes: [], destinationChainTxHashes: [] },
});

// Answers the statuses in turn, then keeps answering the last one; `null` is a failed call.
function clientAnswering(answers: (SwapStatus | null)[]): OneClickClient {
  let call = 0;
  return {
    status: async () => {
      const answer = answers[Math.min(call++, answers.length - 1)];
      if (answer === null) throw new Error("HTTP 502");
      return status(answer!);
    },
  } as unknown as OneClickClient;
}

const fast = { intervalMs: 0, sleep: async () => {} };

describe("trackSwap", () => {
  it("reports each change once and returns on SUCCESS, polling through failed calls", async () => {
    const seen: string[] = [];
    const errors: string[] = [];
    const { final, expired } = await trackSwap(clientAnswering([null, "PENDING_DEPOSIT", "PENDING_DEPOSIT", "PROCESSING", null, "SUCCESS"]), "x", {
      ...fast,
      onChange: (current) => seen.push(current.status),
      onError: (message) => errors.push(message),
    });
    expect(final.status).toBe("SUCCESS");
    expect(expired).toBe(false);
    expect(seen).toEqual(["PENDING_DEPOSIT", "PROCESSING", "SUCCESS"]);
    expect(errors).toEqual(["HTTP 502", "HTTP 502"]);
  });

  it("waits through INCOMPLETE_DEPOSIT, which is not final, until the refund", async () => {
    const { final } = await trackSwap(clientAnswering(["INCOMPLETE_DEPOSIT", "INCOMPLETE_DEPOSIT", "REFUNDED"]), "x", fast);
    expect(final.status).toBe("REFUNDED");
  });

  it("calls an unpaid address expired past the requested deadline, since 1Click never does", async () => {
    let now = 1_000;
    const result = await trackSwap(clientAnswering(["PENDING_DEPOSIT"]), "x", {
      ...fast,
      now: () => (now += 500),
      refundsFrom: new Date(3_000).toISOString(),
      timeoutMs: 60_000,
    });
    expect(result).toMatchObject({ expired: true, final: { status: "PENDING_DEPOSIT" } });
  });

  it("surfaces an error thrown by the caller's callback instead of polling on until the timeout", async () => {
    const tracking = trackSwap(clientAnswering(["PROCESSING", "SUCCESS"]), "x", {
      ...fast,
      timeoutMs: 1_000,
      onChange: (current) => {
        if (current.status === "SUCCESS") throw new Error("callback broke");
      },
    });
    await expect(tracking).rejects.toThrow("callback broke");
  });
});

describe("NEAR CLI env", () => {
  it("lets empty values in .env.near fall through to .env.user, and keeps the service keys out", () => {
    const dir = mkdtempSync(join(tmpdir(), "near-env-"));
    try {
      writeFileSync(join(dir, ".env.near"), "ONE_CLICK_URL=http://127.0.0.1:8790\nUSER_SEED=\nFACTORY_ADDRESS=\nNEAR_DESTINATION_ASSET=\n");
      writeFileSync(join(dir, ".env.user"), "USER_SEED=alice\nFACTORY_ADDRESS=0x00000000000000000000000000000000000fac70\nTRIGGER_KEY=0xfromfile\n");
      const env: Record<string, string | undefined> = { TRIGGER_KEY: "0xfromshell", PAYER_SEED: "seed", NEAR_MIN_DELIVERY: " " };
      loadNearEnv(env, dir);
      expect(env).toEqual({ ONE_CLICK_URL: "http://127.0.0.1:8790", USER_SEED: "alice", FACTORY_ADDRESS: "0x00000000000000000000000000000000000fac70" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads NEAR_ENV_FILE from an absolute path, and refuses one that does not exist", () => {
    const dir = mkdtempSync(join(tmpdir(), "near-env-"));
    try {
      const file = join(dir, "near.env");
      writeFileSync(file, "ONE_CLICK_URL=http://127.0.0.1:8790\n");
      const env: Record<string, string | undefined> = { NEAR_ENV_FILE: file };
      loadNearEnv(env, tmpdir());
      expect(env.ONE_CLICK_URL).toBe("http://127.0.0.1:8790");
      expect(() => loadNearEnv({ NEAR_ENV_FILE: join(dir, "missing.env") }, dir)).toThrow(/does not exist/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("counts only a server on this machine as a simulator: anywhere else opens real addresses and checks 1Click's key", () => {
    expect(isLoopback("http://127.0.0.1:8790")).toBe(true);
    expect(isLoopback("http://localhost:8790")).toBe(true);
    expect(isLoopback("https://1click.chaindefuser.com")).toBe(false);
    expect(isLoopback("https://onramp-adapter.example.com")).toBe(false);
  });
});
