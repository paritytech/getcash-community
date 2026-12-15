import { resolve } from "node:path";
import { dropEnv, loadScopedEnvFile } from "../common/env";

export const NEAR_ENV_KEYS = [
  "ONE_CLICK_URL",
  "ONE_CLICK_API_KEY",
  "USER_SEED",
  "FACTORY_ADDRESS",
  "TRIGGER_URL",
  "NEAR_DESTINATION_ASSET",
  "NEAR_MIN_DELIVERY",
  "NEAR_RPC_URL",
] as const;

type Env = Record<string, string | undefined>;

// The CLI stands in for the phone plus the backend that would hold the 1Click key, so the service keys and the simulator's
// treasury key never reach it. `.env.user` fills in the user's seed and factory when `.env.near` leaves them out. An empty
// value (`KEY=`) counts as unset, so it neither shadows `.env.user` nor reaches the CLI as an empty string. A file named in
// NEAR_ENV_FILE must exist: a mistyped path would otherwise leave the CLI on the real 1Click without its settings.
export function loadNearEnv(env: Env = process.env, dir = process.cwd()): void {
  dropEnv(["TRIGGER_KEY", "PAYER_SEED", "SIM_TREASURY_KEY"], env);
  dropEmpty(env);
  const named = env.NEAR_ENV_FILE;
  if (!loadScopedEnvFile(resolve(dir, named ?? ".env.near"), NEAR_ENV_KEYS, env) && named) throw new Error(`NEAR_ENV_FILE ${named} does not exist`);
  dropEmpty(env);
  loadScopedEnvFile(resolve(dir, ".env.user"), ["USER_SEED", "FACTORY_ADDRESS", "TRIGGER_URL"], env);
  dropEmpty(env);
}

// A simulator on this machine. Only such a URL may name the key its quotes are checked against, or take a live quote without
// --mainnet.
export function isLoopback(url: string): boolean {
  return ["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname);
}

function dropEmpty(env: Env): void {
  for (const key of NEAR_ENV_KEYS) if (env[key] !== undefined && env[key]!.trim() === "") delete env[key];
}
