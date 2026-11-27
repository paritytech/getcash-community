import "./quietPolkadot";
import { join } from "node:path";
import { bytesToHex, formatUnits } from "viem";
import { devKeyring } from "../../assethub/src/chain";
import { registerDeposit } from "../../services/src/user";
import { freeBalance } from "./chains";
import { DEMO_DIR, DEMO_PORTS, DEMO_USER_NAME, DEMO_USER_URI } from "./demo/config";
import { presenterInstructions } from "./demo/instructions";
import { Timeline } from "./demo/timeline";
import { prepareWallet } from "./demo/wallet";
import { readDeployment, type E2eDeployment } from "./deployment";
import { USER_WND, closeContext, createContext, triggerRunning, type Ctx } from "./harness";
import { relayerStatus } from "./relayer";
import { signWithRetry } from "./substrate";

function requirePatchedRelayer(dep: E2eDeployment): void {
  const status = relayerStatus(dep);
  if (!status.patchedBinary || !status.configMatchesDeployment || status.pid === undefined) {
    throw new Error("the stack's ethereum-v3 relayer is not the patched one for this deployment; start the demo with setup.sh --demo");
  }
}

// Dave is a dev account, so polkadot.js Apps lists it by name; it only needs to exist on Asset Hub.
async function ensureDemoUser(ctx: Ctx): Promise<{ ss58: string; account: `0x${string}` }> {
  const dave = devKeyring(DEMO_USER_URI);
  let free = await freeBalance(ctx.api, dave.address);
  if (free < USER_WND) {
    await signWithRetry(ctx.api, () => ctx.api.tx.balances.transferKeepAlive(dave.address, USER_WND), devKeyring("//Alice"));
    free = await freeBalance(ctx.api, dave.address);
  }
  console.log(`  ${DEMO_USER_NAME} (${dave.address}) holds ${formatUnits(free, 12)} WND on Asset Hub`);
  return { ss58: dave.address, account: bytesToHex(dave.publicKey) };
}

// The trigger and payout services run as in the scenarios, on fixed ports, and a timeline follows every deposit until the demo is stopped.
// A second signal ends it at once.
async function main(): Promise<void> {
  let stop!: () => void;
  let stopping = false;
  const stopped = new Promise<void>((resolve) => (stop = resolve));
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      if (stopping) process.exit(130);
      stopping = true;
      console.log(`\n${signal}: shutting the demo down`);
      stop();
    });
  }

  const dep = readDeployment();
  requirePatchedRelayer(dep);
  const runId = Date.now().toString(36);
  const runDir = join(DEMO_DIR, runId);
  console.log(`demo run ${runId}; service logs in ${runDir}`);
  const ctx = await createContext(runId, runDir, DEMO_PORTS);
  let timeline: Timeline | undefined;
  try {
    const dave = await ensureDemoUser(ctx);
    const wallet = await prepareWallet(dep, dave);
    timeline = new Timeline(ctx, new Map([[wallet.depositAddress.toLowerCase(), DEMO_USER_NAME]]));
    await timeline.start();
    await registerDeposit(ctx.triggerUrl, { account: dave.account, owner: wallet.ownerAddress, address: wallet.depositAddress });
    await triggerRunning(ctx);
    console.log(presenterInstructions(wallet));
    await stopped;
  } finally {
    await timeline?.stop();
    await closeContext(ctx);
  }
}

main().then(
  () => process.exit(0),
  (error: unknown) => {
    console.error(error instanceof Error ? error.stack : error);
    process.exit(1);
  },
);
