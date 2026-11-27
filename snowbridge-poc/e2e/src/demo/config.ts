import { join } from "node:path";
import { E2E_DIR } from "../config";
import { MAX_PER_DEPOSIT, ONE, type ServicePorts } from "../harness";

export const DEMO_PORTS: ServicePorts = { trigger: 8787, payout: 8788 };
export const DEMO_DIR = join(E2E_DIR, "data", "demo");
export const WALLET_FILE = join(DEMO_DIR, "wallet.json");
export const DEMO_USER_URI = "//Dave";
export const DEMO_USER_NAME = "Dave";

export const WALLET_TEST = 1_000n * ONE;
export const WALLET_ETH = 10n ** 18n;
export const PER_DEPOSIT_CAP = MAX_PER_DEPOSIT;
