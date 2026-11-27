import { parseAbiItem, type Hex } from "viem";
import { Store, type Registration } from "../../../services/src/trigger/store";
import type { DepositRecord } from "../../../services/src/user";
import { publicClient, sleep } from "../chains";
import { acceptedIn } from "../gateway";
import { erc20, payoutRecord, same, seconds, triggerStateFile, type Ctx } from "../harness";
import { INCLUDED, NOT_OURS, RelayerLog } from "../relayerLog";

const transferEvent = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");
const outboundAccepted = parseAbiItem(
  "event OutboundMessageAccepted(uint64 nonce, (address origin, (uint8 kind, bytes data)[] assets, (uint8 kind, bytes data) xcm, bytes claimer, uint128 value, uint128 executionFee, uint128 relayerFee) payload)",
);

const POLL_MS = 1_000;

type Transfer = { block: bigint; index: number; at: number };
type Flow = { label: string; startedAt: number; depositId: bigint; nonce: bigint; decided: boolean; settled: boolean };

const short = (hex: string) => `${hex.slice(0, 10)}...${hex.slice(-4)}`;
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
type LogId = { transactionHash: Hex; logIndex: number };
const logKey = (log: LogId) => `${log.transactionHash}:${log.logIndex}`;
const since = (from: number, to: number) => `+${seconds(to - from)} s`;
// The payout service reports amounts in base units.
const inTest = (text: string) => text.replace(/\b\d{15,}\b/g, (amount) => `${erc20(BigInt(amount))} TEST`);

// One line per event for every deposit to a registered address, and for every Gateway message of someone else: the transfer, the trigger and
// its Gateway nonce, the relayer's verdict on the nonce, the pool's Fronted decision and the Settled event.
export class Timeline {
  private readonly transfers = new Map<string, Transfer[]>();
  private readonly flows = new Map<string, Flow>();
  private readonly flowOfNonce = new Map<bigint, Flow>();
  private readonly awaitingRelayer = new Set<bigint>();
  private readonly relayerLog = new RelayerLog();
  private readonly printedLogs = new Set<string>();
  private relayerFrom = 0;
  private transferCursor = 0n;
  private gatewayCursor = 0n;
  private running = false;
  private loop: Promise<void> | undefined;
  private lastProblem = "";
  private watcherFailure: unknown;

  constructor(
    private readonly ctx: Ctx,
    private readonly names: Map<string, string>,
    private readonly print: (line: string) => void = console.log,
  ) {}

  async start(): Promise<void> {
    this.transferCursor = this.gatewayCursor = await publicClient.getBlockNumber();
    this.relayerFrom = this.relayerLog.mark();
    this.running = true;
    this.loop = this.run();
  }

  async stop(): Promise<void> {
    this.running = false;
    await this.loop;
  }

  private say(kind: string, text: string): void {
    this.print(`${new Date().toTimeString().slice(0, 8)}  ${kind.padEnd(8)}  ${text}`);
  }

  private async run(): Promise<void> {
    while (this.running) {
      try {
        await this.poll();
        this.lastProblem = "";
      } catch (error) {
        const problem = message(error);
        if (problem !== this.lastProblem && this.running) this.say("warning", `the timeline could not read the chains: ${problem}`);
        this.lastProblem = problem;
      }
      await sleep(POLL_MS);
    }
  }

  private async poll(): Promise<void> {
    const failure = this.ctx.watcher.failure;
    if (failure !== this.watcherFailure) {
      this.watcherFailure = failure;
      this.say("warning", `Asset Hub could not be read, retrying: ${message(failure)}`);
    }
    const head = await publicClient.getBlockNumber();
    const store = new Store(triggerStateFile(this.ctx.runDir));
    await this.scanTransfers(store, head);
    await this.scanTriggers(store);
    await this.scanGateway(head);
    this.scanRelayer();
    await this.scanDeposits();
  }

  // A scan that failed half way is repeated from its cursor, so each log is printed once.
  private firstSight(log: LogId): boolean {
    if (this.printedLogs.has(logKey(log))) return false;
    this.printedLogs.add(logKey(log));
    return true;
  }

  private nameOf(registration: Registration): string {
    return this.names.get(registration.address.toLowerCase()) ?? `account ${short(registration.account)}`;
  }

  private async scanTransfers(store: Store, head: bigint): Promise<void> {
    const registered = store.list();
    if (registered.length === 0 || head <= this.transferCursor) return;
    const logs = await publicClient.getLogs({ address: this.ctx.dep.token, event: transferEvent, args: { to: registered.map((entry) => entry.address) }, fromBlock: this.transferCursor + 1n, toBlock: head });
    for (const log of logs) {
      if (this.printedLogs.has(logKey(log))) continue;
      const registration = registered.find((entry) => same(entry.address, log.args.to!))!;
      const block = await publicClient.getBlock({ blockNumber: log.blockNumber });
      const at = Math.min(Number(block.timestamp) * 1000, Date.now());
      const key = registration.address.toLowerCase();
      this.printedLogs.add(logKey(log));
      this.transfers.set(key, [...(this.transfers.get(key) ?? []), { block: log.blockNumber, index: log.transactionIndex, at }]);
      this.say("transfer", `${this.nameOf(registration)}: ${erc20(log.args.value!)} TEST sent to the deposit address ${short(registration.address)} (Ethereum block ${log.blockNumber}, tx ${short(log.transactionHash)})`);
    }
    this.transferCursor = head;
  }

  private async scanTriggers(store: Store): Promise<void> {
    for (const registration of store.list()) {
      for (const record of store.deposits(registration.address)) {
        if (!this.flows.has(record.depositId)) await this.noteTrigger(registration, record);
      }
    }
  }

  // The trigger moves everything the forwarder holds, so it covers all transfers before it; the earliest of them starts the clock.
  private async noteTrigger(registration: Registration, record: DepositRecord): Promise<void> {
    const receipt = await publicClient.getTransactionReceipt({ hash: record.txHash });
    const { nonce } = acceptedIn(receipt, this.ctx.dep.gateway);
    const key = registration.address.toLowerCase();
    const waiting = this.transfers.get(key) ?? [];
    const before = (transfer: Transfer) => transfer.block < receipt.blockNumber || (transfer.block === receipt.blockNumber && transfer.index < receipt.transactionIndex);
    const covered = waiting.filter(before);
    this.transfers.set(key, waiting.filter((transfer) => !before(transfer)));
    const triggeredAt = new Date(record.triggeredAt).getTime();
    const startedAt = covered.length > 0 ? Math.min(...covered.map((transfer) => transfer.at)) : triggeredAt;

    const flow: Flow = { label: this.nameOf(registration), startedAt, depositId: BigInt(record.depositId), nonce, decided: false, settled: false };
    this.flows.set(record.depositId, flow);
    this.flowOfNonce.set(nonce, flow);
    this.awaitingRelayer.add(nonce);
    this.say("trigger", `${flow.label}: trigger tx ${short(record.txHash)} (${since(startedAt, triggeredAt)}), Gateway message nonce ${nonce}`);
  }

  // A message from anyone but our router is not a deposit of ours; the relayer's verdict on its nonce is what the audience is shown.
  private async scanGateway(head: bigint): Promise<void> {
    if (head <= this.gatewayCursor) return;
    const logs = await publicClient.getLogs({ address: this.ctx.dep.gateway, event: outboundAccepted, fromBlock: this.gatewayCursor + 1n, toBlock: head });
    for (const log of logs) {
      if (!this.firstSight(log)) continue;
      const { nonce, origin } = acceptedIn({ logs: [log] }, this.ctx.dep.gateway);
      if (same(origin, this.ctx.dep.router)) continue;
      this.awaitingRelayer.add(nonce);
      this.say("stranger", `Gateway message nonce ${nonce} sent by ${origin}, not by our router (tx ${short(log.transactionHash)})`);
    }
    this.gatewayCursor = head;
  }

  private scanRelayer(): void {
    if (this.awaitingRelayer.size === 0) return;
    const lines = this.relayerLog.lines(this.relayerFrom);
    for (const nonce of this.awaitingRelayer) {
      const verdict = lines.find((line) => line.nonce === Number(nonce) && (line.message.includes(NOT_OURS) || line.message.includes(INCLUDED)));
      if (!verdict) continue;
      this.awaitingRelayer.delete(nonce);
      const flow = this.flowOfNonce.get(nonce);
      const when = flow ? ` (${since(flow.startedAt, Date.parse(verdict.time))})` : "";
      this.say("relayer", verdict.message.includes(NOT_OURS) ? `nonce ${nonce} is not ours, the relayer skips it${when}` : `nonce ${nonce} batched for delivery to Asset Hub${when}`);
    }
  }

  private async scanDeposits(): Promise<void> {
    for (const flow of this.flows.values()) {
      if (!flow.decided) await this.checkFront(flow);
      if (!flow.settled) this.checkSettled(flow);
    }
  }

  private async checkFront(flow: Flow): Promise<void> {
    const record = await payoutRecord(this.ctx, flow.depositId);
    if (!record || record.status === "queued") return;
    flow.decided = true;
    if (record.frontedAt) {
      this.say("FRONTED", `${flow.label} is paid ${erc20(BigInt(record.payout ?? "0"))} TEST by the pool, fee ${erc20(BigInt(record.fee ?? "0"))} TEST (${since(flow.startedAt, new Date(record.frontedAt).getTime())})`);
    } else if (record.status === "skipped") {
      this.say("unfronted", `${flow.label} is paid on delivery: ${inTest(String(record.reason))}`);
    } else this.say("unfronted", `the front did not happen (${record.status}): ${inTest(String(record.reason))}`);
  }

  private checkSettled(flow: Flow): void {
    const settled = this.ctx.watcher.find("Settled", flow.depositId);
    if (!settled) return;
    flow.settled = true;
    const amount = erc20(settled.args.amount as bigint);
    const outcome = settled.args.repaid ? `the payer is repaid ${amount} TEST` : `${flow.label} is paid ${amount} TEST on delivery, nobody to repay`;
    this.say("SETTLED", `${flow.label}: the message was delivered, ${outcome} (${since(flow.startedAt, settled.blockTime)}, Asset Hub block ${settled.blockNumber})`);
  }
}
