// One command, everything local: pnpm near:demo [--from USDT@tron | BTC(OMNI)@btc | SOL@sol ...] [--amount 150] [--fixed] [--stay]
//
// A throwaway anvil plays Ethereum with the POC's registry, factory, router and a mock Snowbridge gateway; the trigger service
// runs against it with a fake Asset Hub fee quote; the 1Click simulator prices the swap with a real dry quote (or the offline
// table with --fixed, or when 1Click cannot be reached) and pays the forwarder from its treasury. The timeline ends when the
// trigger service hands the deposit to the gateway, which is where the Snowbridge POC's own e2e takes over.
// --stay skips the scripted top-up and keeps everything up for `pnpm near` from another terminal, until Ctrl-C.
import { parseArgs } from "node:util";
import { getDeposits } from "../src/user";
import { OneClickClient } from "../src/near/api";
import { ETHEREUM_USDC, findAsset, fromBaseUnits, label, toBaseUnits } from "../src/near/assets";
import { deriveRefundAccount } from "../src/near/identity";
import { buildQuoteRequest, checkQuote, handoffOf, type LegRequest } from "../src/near/leg";
import { OneClickSim } from "../src/near/sim/engine";
import { DryRunPrices, FixedPrices } from "../src/near/sim/prices";
import { startSimServer } from "../src/near/sim/server";
import { OFFLINE_TOKENS } from "../src/near/sim/tokens";
import { trackSwap } from "../src/near/track";
import { startAnvil } from "./helpers/anvil";
import { newDepositor } from "./helpers/depositor";
import { startHarness } from "./helpers/harness";
import { localTreasury, silent } from "./helpers/near";
import { deployStack, gatewayCalls } from "./helpers/stack";

const { values } = parseArgs({
  options: { from: { type: "string", default: "USDT@tron" }, amount: { type: "string", default: "150" }, fixed: { type: "boolean" }, stay: { type: "boolean" } },
});
const started = Date.now();
const step = (what: string, text: string) => console.log(`+${((Date.now() - started) / 1000).toFixed(1).padStart(5)}s  ${what.padEnd(10)} ${text}`);

const upstream = new OneClickClient({ timeoutMs: 10_000 });
const tokens = values.fixed ? undefined : await upstream.tokens().catch(() => undefined);
const prices = tokens ? new DryRunPrices(upstream) : new FixedPrices();
const list = tokens ?? OFFLINE_TOKENS;

const anvil = await startAnvil();
const cleanup: (() => Promise<void>)[] = [() => anvil.stop()];
try {
  const stack = await deployStack(anvil.url);
  const harness = await startHarness(stack);
  cleanup.unshift(harness.close);
  const { payout } = await localTreasury(stack, 1_000_000_000_000n);
  const sim = new OneClickSim({ tokens: list, prices, payout, processingMs: 2_000, log: silent });
  const server = await startSimServer(sim, { log: silent });
  cleanup.unshift(server.close);
  const client = new OneClickClient({ baseUrl: server.url });
  step("setup", `anvil ${anvil.url}, router ${stack.router}, 1Click simulator ${server.url} with ${prices.name} prices`);
  harness.service.start();

  if (values.stay) {
    console.log(`\nexport ONE_CLICK_URL=${server.url} TRIGGER_URL=${harness.baseUrl} FACTORY_ADDRESS=${stack.factory}`);
    console.log("then: pnpm near topup --seed <any> --from USDT@tron --amount 150\n");
    await new Promise<void>((resolve) => {
      process.once("SIGINT", resolve);
      process.once("SIGTERM", resolve);
    });
  } else {
    const user = newDepositor(stack, "near-demo-user");
    await user.register(harness.baseUrl);
    step("register", `forwarder ${user.deposit} for Asset Hub ${user.user.assetHubAddress}, not deployed yet`);

    const origin = findAsset(list, values.from);
    const usdc = findAsset(list, ETHEREUM_USDC);
    const leg: LegRequest = {
      target: { forwarder: user.deposit, destinationAsset: ETHEREUM_USDC, minDelivery: 1_000_000n },
      originAsset: origin.assetId,
      amount: toBaseUnits(values.amount, origin),
      swapType: "EXACT_INPUT",
      slippageBps: 100,
      deadline: new Date(Date.now() + 3_600_000),
      refund: { type: "INTENTS", to: deriveRefundAccount("near-demo-user").intentsAccount },
      dry: false,
    };
    const quote = checkQuote(leg, await client.quote(buildQuoteRequest(leg)), sim.quoteKey);
    step(
      "quote",
      `${fromBaseUnits(quote.amountIn, origin)} ${label(origin)} -> ${fromBaseUnits(quote.amountOut, usdc)} USDC (at worst ${fromBaseUnits(quote.minAmountOut, usdc)}), ` +
        `payout fee ${fromBaseUnits(quote.withdrawFee, usdc)}, real swap time about ${quote.timeEstimateSec} s, signature checked`,
    );
    step("quote", `deposit address ${quote.depositAddress}, refunds into ${leg.refund.to} from ${quote.refundsFrom}`);

    sim.deposit(quote.depositAddress!, quote.amountIn);
    step("deposit", `${fromBaseUnits(quote.amountIn, origin)} ${label(origin)} arrived (simulated transfer on ${origin.blockchain})`);

    const { final } = await trackSwap(client, quote.depositAddress!, { intervalMs: 200, timeoutMs: 60_000, onChange: (status) => step("1click", status.status) });
    const handoff = handoffOf(leg.target, final);
    step("handoff", `${fromBaseUnits(handoff.amountOut, usdc)} USDC paid to the forwarder by the treasury in ${handoff.destinationTxHashes[0]}`);

    for (const deadline = Date.now() + 30_000; ; ) {
      const [record] = (await getDeposits(harness.baseUrl, user.deposit)).deposits;
      if (record) {
        const [call] = await gatewayCalls(stack);
        step("trigger", `forwarder deployed and triggered in ${record.txHash}`);
        step("snowbridge", `gateway message for deposit ${record.depositId.slice(0, 18)}..., ${fromBaseUnits(call!.amount, usdc)} USDC to ${user.user.assetHubAccount}`);
        break;
      }
      if (Date.now() > deadline) throw new Error("the trigger service did not trigger within 30 s");
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    step("done", "from here the Snowbridge POC's own e2e (setup.sh) covers the bridge, the front and the settlement");
  }
} finally {
  for (const close of cleanup) await close().catch(() => undefined);
}
