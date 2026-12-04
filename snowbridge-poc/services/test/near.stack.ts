// The NEAR leg against the POC's running local Snowbridge stack: the Docker image with --demo, its chain ports published, and
// GC_EXPOSE_PORTS adding 8787 and 8788 so the trigger and payout services answer from the host.
//
//   pnpm near:stack [--wallet ../out/wallet.json] [--from USDT@tron] [--amount 150] [--seed <new user>] [--fill 9800] [--fixed]
//
// A "NEAR treasury" key, separate from the demo wallet, is funded from it with TEST and ETH. The 1Click simulator prices the
// swap with a real dry quote and pays out of that treasury, USDC rescaled to TEST (18 decimals), with a plain transfer as
// 1Click's treasury does. The recipient is Dave's deposit address, or with --seed a new user's forwarder: that user gets some
// WND from //Alice so the account exists on Asset Hub, and the forwarder is registered with the demo's trigger service, which
// accepts it only if it equals factory.predict on the chain. From there it is the demo's own path: the trigger service, the
// patched relayer, Snowbridge and the pool. The script follows the money to the user's TEST balance on Asset Hub and reads
// the payout service's record of the deposit (fronted, skipped, repaid) until it is settled.
import { existsSync, readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { ApiPromise, WsProvider } from "@polkadot/api";
import { Keyring } from "@polkadot/keyring";
import { createPublicClient, createWalletClient, erc20Abi, formatUnits, http, keccak256, parseAbiItem, parseEther, toBytes, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { factoryAbi } from "../src/common/abi";
import { loadForwarderCreationCode } from "../src/common/artifacts";
import { resolveChain } from "../src/common/chain";
import { deriveUser, predictDepositAddress, registerDeposit } from "../src/user";
import { OneClickClient } from "../src/near/api";
import { ETHEREUM_USDC, findAsset, fromBaseUnits, label, toBaseUnits } from "../src/near/assets";
import { deriveRefundAccount } from "../src/near/identity";
import { buildQuoteRequest, checkQuote, handoffOf, type LegRequest } from "../src/near/leg";
import { OneClickSim } from "../src/near/sim/engine";
import { EvmPayout, rescale } from "../src/near/sim/payout";
import { DryRunPrices, FixedPrices } from "../src/near/sim/prices";
import { startSimServer } from "../src/near/sim/server";
import { OFFLINE_TOKENS } from "../src/near/sim/tokens";
import { trackSwap } from "../src/near/track";
import { silent } from "./helpers/near";

type DemoWallet = { privateKey: Hex; ownerAddress: Address; depositAddress: Address; tokenAddress: Address; factory: Address; daveSs58: string; daveAccount: Hex };
type PayoutRecord = { status: string; payout?: string; fee?: string; reason?: string; frontedAt?: string; settled?: { repaid: boolean; to: Address; amount: string } };

const { values } = parseArgs({
  options: {
    // Where the README's docker run (from the repository root) leaves it, seen from this package.
    wallet: { type: "string", default: "../out/wallet.json" },
    from: { type: "string", default: "USDT@tron" },
    amount: { type: "string", default: "150" },
    seed: { type: "string" },
    fill: { type: "string", default: "10000" },
    rpc: { type: "string", default: "http://127.0.0.1:8545" },
    "asset-hub": { type: "string", default: "ws://127.0.0.1:12144" },
    "trigger-url": { type: "string", default: "http://127.0.0.1:8787" },
    "payout-url": { type: "string", default: "http://127.0.0.1:8788" },
    fixed: { type: "boolean" },
  },
});
if (!existsSync(values.wallet!)) throw new Error(`no demo wallet at ${values.wallet}; start the Docker demo (NEAR.md) or pass --wallet`);
const wallet = JSON.parse(readFileSync(values.wallet!, "utf8")) as DemoWallet;
// The demo's services answer on the host only when the container publishes their ports as well.
for (const [name, url] of [["trigger", values["trigger-url"]!], ["payout", values["payout-url"]!]]) {
  const answered = await fetch(new URL("/status", url), { signal: AbortSignal.timeout(5_000) }).then((response) => response.ok, () => false);
  if (!answered) throw new Error(`the ${name} service does not answer at ${url}; run the demo with GC_EXPOSE_PORTS and -p 8787:8787 -p 8788:8788 (NEAR.md)`);
}
const TEST_DECIMALS = 18;
const USER_WND = 50_000_000_000n;
const started = Date.now();
const clock = () => new Date().toTimeString().slice(0, 8);
const step = (what: string, text: string) => console.log(`${clock()}  +${((Date.now() - started) / 1000).toFixed(1).padStart(6)}s  ${what.padEnd(10)} ${text}`);
const test = (amount: bigint | string) => `${formatUnits(BigInt(amount), TEST_DECIMALS)} TEST`;
const sentEvent = parseAbiItem("event Sent(uint256 indexed depositId, bytes32 indexed account, address token, uint256 amount)");
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const rpc = values.rpc!;
const chain = await resolveChain(rpc);
const publicClient = createPublicClient({ chain, transport: http(rpc), pollingInterval: 500 });
const owner = privateKeyToAccount(wallet.privateKey);
const ownerClient = createWalletClient({ account: owner, chain, transport: http(rpc) });
// Deterministic, so a rerun on the same chain reuses the treasury it already funded.
const treasuryKey = keccak256(toBytes("getcash-poc/near-sim-treasury"));
const treasury = privateKeyToAccount(treasuryKey);

const upstream = new OneClickClient({ timeoutMs: 10_000 });
const live = values.fixed ? undefined : await upstream.tokens().catch(() => undefined);
const tokens = live ?? OFFLINE_TOKENS;
const origin = findAsset(tokens, values.from!);
const usdc = findAsset(tokens, ETHEREUM_USDC);

const api = await ApiPromise.create({ provider: new WsProvider(values["asset-hub"]), noInitWarn: true });
const testLocation = { parents: 2, interior: { X2: [{ GlobalConsensus: { Ethereum: { chainId: BigInt(chain.id) } } }, { AccountKey20: { network: null, key: wallet.tokenAddress } }] } };
const testBalance = async (ss58: string) => {
  const held = (await api.query.foreignAssets!.account!(testLocation, ss58)) as unknown as { isSome: boolean; unwrap(): { balance: { toBigInt(): bigint } } };
  return held.isSome ? held.unwrap().balance.toBigInt() : 0n;
};
const payoutRecord = async (depositId: bigint): Promise<PayoutRecord | undefined> => {
  const response = await fetch(new URL(`/deposits/${depositId}`, values["payout-url"]));
  return response.ok ? ((await response.json()) as PayoutRecord) : undefined;
};

let server: Awaited<ReturnType<typeof startSimServer>> | undefined;
try {
  // Who is paid: Dave from the demo wallet, or a new user whose forwarder is registered here.
  let user: { name: string; ss58: string; account: Hex; forwarder: Address };
  if (values.seed) {
    const derived = deriveUser(values.seed);
    const forwarder = predictDepositAddress({ factory: wallet.factory, account: derived.assetHubAccount, owner: derived.owner.address, creationCode: loadForwarderCreationCode() });
    user = { name: `user "${values.seed}"`, ss58: derived.assetHubAddress, account: derived.assetHubAccount, forwarder };
    const free = ((await api.query.system!.account!(user.ss58)) as unknown as { data: { free: { toBigInt(): bigint } } }).data.free.toBigInt();
    if (free < USER_WND) {
      const alice = new Keyring({ type: "sr25519" }).addFromUri("//Alice");
      await new Promise<void>((resolve, reject) => {
        void api.tx.balances!.transferKeepAlive!(user.ss58, USER_WND)
          .signAndSend(alice, ({ status, dispatchError }) => {
            if (dispatchError) reject(new Error(`WND transfer failed: ${dispatchError.toString()}`));
            else if (status.isInvalid || status.isDropped || status.isUsurped) reject(new Error(`WND transfer ${status.type}`));
            else if (status.isInBlock) resolve();
          })
          .catch(reject);
      });
    }
    const { created } = await registerDeposit(values["trigger-url"]!, { account: user.account, owner: derived.owner.address, address: forwarder });
    step("register", `${forwarder} ${created ? "registered" : "already registered"}; the trigger service checked it against factory.predict`);
  } else {
    user = { name: "Dave", ss58: wallet.daveSs58, account: wallet.daveAccount, forwarder: wallet.depositAddress };
  }
  const forwarderCode = await publicClient.getCode({ address: user.forwarder });
  step("stack", `Ethereum ${rpc} (chain ${chain.id}); ${user.name} on Asset Hub ${user.ss58}; forwarder ${user.forwarder} ${forwarderCode ? "deployed" : "not deployed yet"}`);

  // The treasury is topped up from the demo wallet (which the demo fills to 1000 TEST at its start) when it falls under 200
  // TEST, by at most what the wallet holds, and keeps some ETH for gas.
  const ONE_TEST = 10n ** BigInt(TEST_DECIMALS);
  const balanceOf = (who: Address) => publicClient.readContract({ address: wallet.tokenAddress, abi: erc20Abi, functionName: "balanceOf", args: [who] });
  const [treasuryTest, treasuryEth, ownerTest] = await Promise.all([balanceOf(treasury.address), publicClient.getBalance({ address: treasury.address }), balanceOf(owner.address)]);
  if (treasuryEth < parseEther("0.02")) {
    await publicClient.waitForTransactionReceipt({ hash: await ownerClient.sendTransaction({ to: treasury.address, value: parseEther("0.05") }) });
  }
  const topUp = treasuryTest < 200n * ONE_TEST ? [500n * ONE_TEST - treasuryTest, ownerTest].reduce((a, b) => (a < b ? a : b)) : 0n;
  if (topUp > 0n) {
    await publicClient.waitForTransactionReceipt({
      hash: await ownerClient.writeContract({ address: wallet.tokenAddress, abi: erc20Abi, functionName: "transfer", args: [treasury.address, topUp] }),
    });
  }
  step("treasury", `${treasury.address} holds ${test(await balanceOf(treasury.address))} (topped up ${test(topUp)}; the demo wallet keeps ${test(await balanceOf(owner.address))})`);

  const payout = await EvmPayout.create(rpc, treasuryKey, { [ETHEREUM_USDC]: { token: wallet.tokenAddress, decimals: TEST_DECIMALS } });
  const prices = live ? new DryRunPrices(upstream) : new FixedPrices();
  const sim = new OneClickSim({ tokens, prices, payout, processingMs: 3_000, fillBps: Number(values.fill), log: silent });
  server = await startSimServer(sim, { log: silent });
  const client = new OneClickClient({ baseUrl: server.url });
  const router = await publicClient.readContract({ address: wallet.factory, abi: factoryAbi, functionName: "ROUTER" });
  const fromBlock = await publicClient.getBlockNumber();
  const balanceBefore = await testBalance(user.ss58);
  step("setup", `simulator with ${prices.name} prices, fill ${values.fill} bps; treasury ${treasury.address}; ${user.name} holds ${test(balanceBefore)}`);

  const leg: LegRequest = {
    target: { forwarder: user.forwarder, destinationAsset: ETHEREUM_USDC, minDelivery: 1_000_000n },
    originAsset: origin.assetId,
    amount: toBaseUnits(values.amount!, origin),
    swapType: "EXACT_INPUT",
    slippageBps: 100,
    deadline: new Date(Date.now() + 3_600_000),
    refund: { type: "INTENTS", to: deriveRefundAccount(values.seed ?? "near-stack-dave").intentsAccount },
    dry: false,
  };
  const quote = checkQuote(leg, await client.quote(buildQuoteRequest(leg)), sim.quoteKey);
  step("quote", `${fromBaseUnits(quote.amountIn, origin)} ${label(origin)} -> ${fromBaseUnits(quote.amountOut, usdc)} USDC (worst ${fromBaseUnits(quote.minAmountOut, usdc)}), signature checked`);

  sim.deposit(quote.depositAddress!, quote.amountIn);
  const paidAt = Date.now();
  const since = () => `${((Date.now() - paidAt) / 1000).toFixed(1)} s after the user's deposit`;
  step("deposit", `${fromBaseUnits(quote.amountIn, origin)} ${label(origin)} arrived at ${quote.depositAddress} (simulated)`);
  const { final } = await trackSwap(client, quote.depositAddress!, { intervalMs: 250, timeoutMs: 120_000, onChange: (status) => step("1click", status.status) });
  if (final.status !== "SUCCESS") {
    step("1click", `${final.status} (${final.swapDetails.refundReason ?? "no reason"}); nothing reached the forwarder`);
    await sleep(20_000);
    const after = await publicClient.readContract({ address: wallet.tokenAddress, abi: erc20Abi, functionName: "balanceOf", args: [user.forwarder] });
    const sent = await publicClient.getLogs({ address: router, event: sentEvent, args: { account: user.account }, fromBlock });
    step("check", `20 s later: forwarder holds ${test(after)}, ${sent.length} Sent event(s) for ${user.name}, Asset Hub balance ${test(await testBalance(user.ss58))}`);
  } else {
    const handoff = handoffOf(leg.target, final);
    const delivered = rescale(handoff.amountOut, usdc.decimals, TEST_DECIMALS);
    const payoutTx = await publicClient.getTransactionReceipt({ hash: handoff.destinationTxHashes[0] as Hex });
    step("handoff", `${test(delivered)} from the treasury to the forwarder in block ${payoutTx.blockNumber} (${since()})`);

    let depositId: bigint | undefined;
    for (const deadline = Date.now() + 180_000; depositId === undefined; ) {
      const sent = (await publicClient.getLogs({ address: router, event: sentEvent, args: { account: user.account }, fromBlock })).find((log) => log.blockNumber >= payoutTx.blockNumber);
      if (sent) {
        depositId = sent.args.depositId!;
        step("trigger", `Sent ${test(sent.args.amount!)} into Snowbridge, deposit ${depositId.toString().slice(0, 12)}..., forwarder ${(await publicClient.getCode({ address: user.forwarder })) ? "deployed" : "still not deployed"} (${since()})`);
      } else if (Date.now() > deadline) throw new Error("no Sent event within 180 s");
      else await sleep(1_000);
    }

    let lastStatus = "";
    let credited = false;
    for (const deadline = Date.now() + 15 * 60_000; ; ) {
      const record = await payoutRecord(depositId);
      if (record && record.status !== lastStatus) {
        lastStatus = record.status;
        const detail = record.status === "fronted" ? `paid ${test(record.payout ?? "0")}, fee ${test(record.fee ?? "0")}` : (record.reason ?? "");
        step("payout", `${record.status} ${detail} (${since()})`);
      }
      const balance = await testBalance(user.ss58);
      if (!credited && balance > balanceBefore) {
        credited = true;
        step("asset hub", `${user.name} credited ${test(balance - balanceBefore)} of the ${test(delivered)} delivered (${since()})`);
      }
      // A fronted deposit ends when the pool settles it; one that was not fronted ends when the user is paid on delivery.
      if (credited && record?.settled) {
        step("settled", `pool settled: repaid ${record.settled.repaid}, ${test(record.settled.amount)} to ${record.settled.to} (${since()})`);
        break;
      }
      if (credited && lastStatus === "skipped") break;
      if (Date.now() > deadline) throw new Error(`not settled within 15 minutes (payout status ${lastStatus || "none"}, credited ${credited})`);
      await sleep(2_000);
    }
  }
  step("done", "compare with the demo's timeline: docker logs gc-demo");
} finally {
  await server?.close();
  await api.disconnect();
}
