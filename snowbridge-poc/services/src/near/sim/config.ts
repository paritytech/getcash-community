import { getAddress, isAddress, isHex, type Address, type Hex } from "viem";
import { ONE_CLICK_URL, type TokenInfo } from "../api";
import type { LocalToken } from "./payout";

export type SimConfig = {
  host: string;
  port: number;
  rpcUrl: string;
  treasuryKey: Hex;
  // 1Click asset id -> the local token that stands in for it, with optional local decimals.
  tokens: Record<string, { token: Address; decimals?: number }>;
  prices: "dry-run" | "fixed";
  upstreamUrl: string;
  upstreamApiKey?: string;
  processingMs: number;
  fillBps: number;
};

type Env = Record<string, string | undefined>;

// The treasury key is a local dev key that holds the stand-in tokens; the trigger key, payer seed and user seed stay out.
export const SIM_ENV_KEYS = [
  "SIM_HOST",
  "SIM_PORT",
  "SIM_RPC_URL",
  "SIM_TREASURY_KEY",
  "SIM_TOKENS",
  "SIM_PRICES",
  "SIM_UPSTREAM_URL",
  "SIM_UPSTREAM_API_KEY",
  "SIM_PROCESSING_MS",
  "SIM_FILL_BPS",
] as const;

export function loadSimConfig(env: Env): SimConfig {
  const treasuryKey = need(env, "SIM_TREASURY_KEY");
  if (!isHex(treasuryKey, { strict: true }) || treasuryKey.length !== 66) throw new Error("SIM_TREASURY_KEY must be 0x followed by 64 hex digits");
  const prices = env.SIM_PRICES || "dry-run";
  if (prices !== "dry-run" && prices !== "fixed") throw new Error("SIM_PRICES must be dry-run or fixed");
  const fillBps = integer(env, "SIM_FILL_BPS", 10_000);
  if (fillBps < 1 || fillBps > 20_000) throw new Error("SIM_FILL_BPS must be between 1 and 20000");
  return {
    host: env.SIM_HOST || "127.0.0.1",
    port: integer(env, "SIM_PORT", 8790),
    rpcUrl: need(env, "SIM_RPC_URL"),
    treasuryKey,
    tokens: parseTokens(need(env, "SIM_TOKENS")),
    prices,
    upstreamUrl: env.SIM_UPSTREAM_URL || ONE_CLICK_URL,
    upstreamApiKey: env.SIM_UPSTREAM_API_KEY || undefined,
    processingMs: integer(env, "SIM_PROCESSING_MS", 5_000),
    fillBps,
  };
}

// `assetId=0xToken` or `assetId=0xToken:decimals`, comma-separated. Asset ids contain colons, so the split is on `=` first.
export function parseTokens(raw: string): SimConfig["tokens"] {
  const tokens: SimConfig["tokens"] = {};
  for (const item of raw.split(",").map((part) => part.trim()).filter(Boolean)) {
    const [assetId, local, ...extra] = item.split("=");
    const [token, decimals, ...more] = (local ?? "").split(":");
    if (!assetId || !token || extra.length > 0 || more.length > 0 || !isAddress(token) || (decimals !== undefined && !/^\d+$/.test(decimals))) {
      throw new Error(`SIM_TOKENS entry must be assetId=0xToken[:decimals], not ${item}`);
    }
    tokens[assetId] = { token: getAddress(token), ...(decimals === undefined ? {} : { decimals: Number(decimals) }) };
  }
  if (Object.keys(tokens).length === 0) throw new Error("SIM_TOKENS is empty");
  return tokens;
}

// Local decimals default to the 1Click asset's own.
export function resolveRoutes(tokens: SimConfig["tokens"], list: readonly TokenInfo[]): Record<string, LocalToken> {
  const routes: Record<string, LocalToken> = {};
  for (const [assetId, local] of Object.entries(tokens)) {
    const info = list.find((item) => item.assetId === assetId);
    if (!info) throw new Error(`SIM_TOKENS names ${assetId}, which 1Click does not list`);
    routes[assetId] = { token: local.token, decimals: local.decimals ?? info.decimals };
  }
  return routes;
}

export function describeSimConfig(config: SimConfig) {
  const { treasuryKey: _omitted, upstreamApiKey, rpcUrl, ...rest } = config;
  return { ...rest, rpcUrl: new URL(rpcUrl).origin, upstreamApiKey: upstreamApiKey ? "set" : "unset" };
}

function need(env: Env, name: string): string {
  const value = env[name];
  if (!value) throw new Error(`missing ${name}`);
  return value;
}

function integer(env: Env, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) throw new Error(`${name} must be a non-negative integer`);
  return value;
}
