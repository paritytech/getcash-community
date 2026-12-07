import { dropEnv, loadScopedEnvFile } from "../../common/env";
import { consoleLogger as log } from "../../common/log";
import { OneClickClient } from "../api";
import { describeSimConfig, loadSimConfig, resolveRoutes, SIM_ENV_KEYS } from "./config";
import { OneClickSim } from "./engine";
import { EvmPayout } from "./payout";
import { DryRunPrices, FixedPrices } from "./prices";
import { startSimServer } from "./server";
import { OFFLINE_TOKENS } from "./tokens";

dropEnv(["TRIGGER_KEY", "PAYER_SEED", "USER_SEED"]);
const envFile = process.env.SIM_ENV_FILE;
if (!loadScopedEnvFile(envFile ?? ".env.sim", SIM_ENV_KEYS) && envFile) throw new Error(`SIM_ENV_FILE ${envFile} does not exist`);

const config = loadSimConfig(process.env);
const upstream = new OneClickClient({ baseUrl: config.upstreamUrl, apiKey: config.upstreamApiKey });
const tokens = config.prices === "dry-run" ? await upstream.tokens() : OFFLINE_TOKENS;
const payout = await EvmPayout.create(config.rpcUrl, config.treasuryKey, resolveRoutes(config.tokens, tokens));
const sim = new OneClickSim({
  tokens,
  prices: config.prices === "dry-run" ? new DryRunPrices(upstream) : new FixedPrices(),
  payout,
  processingMs: config.processingMs,
  fillBps: config.fillBps,
  log,
});
const server = await startSimServer(sim, { host: config.host, port: config.port, log });
log.info("1Click simulator listening", { url: server.url, treasury: payout.address, ...describeSimConfig(config) });

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => void server.close().then(() => process.exit(0)));
}
