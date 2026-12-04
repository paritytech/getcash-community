import { randomBytes, randomUUID } from "node:crypto";
import { formatUnits, getAddress, type Address, type Hex } from "viem";
import { describeError } from "../../common/errors";
import { consoleLogger, type Logger } from "../../common/log";
import { ADDRESS_OPEN_MS, type Quote, type QuoteRequest, type QuoteResponse, type StatusResponse, type SwapStatus, type SwapType, type TokenInfo } from "../api";
import { newQuoteSigner, type QuoteSigner } from "../signature";
import type { Payout } from "./payout";
import { SimRejection, type PriceSource } from "./prices";

const BPS = 10_000n;
const EVM_CHAINS = new Set(["eth", "base", "arb", "bsc", "op", "avax", "pol", "gnosis", "bera", "xlayer"]);
const BAD_REQUEST = { error: "Bad Request", statusCode: 400 };
const AMOUNT_MESSAGE =
  'amount must be specified in base units (the smallest unit of your asset\'s chain). The required decimals vary by chain (e.g. 18 for ETH, 24 for NEAR, 8 for BTC). Use an integer string—e.g. "10000000000000000" for 0.01 with 18 decimals. Decimal values like "0.01" are not accepted.';

type Swap = {
  address: string;
  response: QuoteResponse;
  origin: TokenInfo;
  destination: TokenInfo;
  status: SwapStatus;
  updatedAt: number;
  deposited: bigint;
  // What had arrived when processing began; only this is swapped.
  swappable?: bigint;
  // The payout transaction, once sent; the swap is SUCCESS only when it is in a block.
  payoutTx?: Hex;
  originTxs: string[];
  destinationTxs: string[];
  processAt?: number;
  busy: boolean;
  amountIn?: bigint;
  amountOut?: bigint;
  refunded?: bigint;
  refundReason?: string;
};

export type SimOptions = {
  tokens: TokenInfo[];
  prices: PriceSource;
  payout: Payout;
  // From a full deposit to the payout. A real swap takes `timeEstimate` seconds after the origin confirmation (812 s from BTC).
  processingMs?: number;
  // The fill against the quoted amountOut, 10000 = as quoted. Lower it to see a swap refunded for slippage.
  fillBps?: number;
  // Signs quotes the way 1Click does, with a key of the simulator's own; a new one per instance by default.
  signer?: QuoteSigner;
  now?: () => number;
  log?: Logger;
};

// A local 1Click: the same endpoints, request checks (with the live API's messages) and status lifecycle, with the payout made
// as a real ERC-20 transfer on a local chain. 1Click has no testnet, so this is where a full swap can run end to end. What it
// cannot show is how the real service behaves where its documentation is silent: late deposits, a payout that fails, the exact
// refund reasons.
//
// Deposit addresses are `sim:<chain>:<hex>`, valid on no chain, so nobody can send real money to one by mistake. The user's
// transfer on the origin chain is stood in for by `deposit()` (POST /sim/deposit): the moment 1Click's indexer would see it.
export class OneClickSim {
  private readonly swaps = new Map<string, Swap>();
  private readonly byId: Map<string, TokenInfo>;
  private fillBps = 10_000;
  private readonly log: Logger;
  private readonly signer: QuoteSigner;

  constructor(private readonly options: SimOptions) {
    this.byId = new Map(options.tokens.map((token) => [token.assetId, token]));
    this.setFill(options.fillBps ?? 10_000);
    this.log = options.log ?? consoleLogger;
    this.signer = options.signer ?? newQuoteSigner();
  }

  // What a client checks this simulator's quotes against, in place of 1Click's key.
  get quoteKey(): string {
    return this.signer.publicKey;
  }

  tokens(): TokenInfo[] {
    return this.options.tokens;
  }

  setFill(bps: number): void {
    if (!Number.isInteger(bps) || bps <= 0 || bps > 20_000) throw new SimRejection(400, "fill must be whole basis points between 1 and 20000");
    this.fillBps = bps;
  }

  async quote(body: unknown): Promise<QuoteResponse> {
    const request = this.validate(body);
    const origin = this.byId.get(request.originAsset)!;
    const destination = this.byId.get(request.destinationAsset)!;
    const priced = await this.options.prices.price(request, origin, destination);
    const now = this.now();

    let quote: Quote = {
      amountIn: priced.amountIn.toString(),
      amountInFormatted: formatUnits(priced.amountIn, origin.decimals),
      amountInUsd: priced.amountInUsd,
      minAmountIn: priced.minAmountIn.toString(),
      amountOut: priced.amountOut.toString(),
      amountOutFormatted: formatUnits(priced.amountOut, destination.decimals),
      amountOutUsd: priced.amountOutUsd,
      minAmountOut: priced.minAmountOut.toString(),
      timeEstimate: priced.timeEstimate,
      refundFee: priced.refundFee.toString(),
      withdrawFee: priced.withdrawFee.toString(),
    };
    const address = request.dry ? undefined : `sim:${origin.blockchain}:${randomBytes(12).toString("hex")}`;
    if (address) {
      const closes = new Date(Date.parse(request.deadline) + ADDRESS_OPEN_MS).toISOString();
      quote = { depositAddress: address, ...quote, deadline: closes, timeWhenInactive: closes };
    }
    const response: QuoteResponse = {
      quote,
      quoteRequest: { ...request, depositMode: "SIMPLE", confidentiality: "public", quoteWaitingTimeMs: request.quoteWaitingTimeMs ?? 0, insured: false, appFees: [] },
      signature: "",
      timestamp: new Date(now).toISOString(),
      correlationId: randomUUID(),
    };
    response.signature = this.signer.sign(response);
    if (address) {
      this.swaps.set(address, { address, response, origin, destination, status: "PENDING_DEPOSIT", updatedAt: now, deposited: 0n, originTxs: [], destinationTxs: [], busy: false });
      this.log.info("sim: deposit address opened", { depositAddress: address, swapType: request.swapType, amountIn: quote.amountIn, amountOut: quote.amountOut, recipient: request.recipient });
    }
    return response;
  }

  status(depositAddress: string): StatusResponse {
    return this.view(this.find(depositAddress));
  }

  list(): StatusResponse[] {
    return [...this.swaps.values()].map((swap) => this.view(swap));
  }

  // The real endpoint only takes the hint; the amount still comes from the chain (here, `deposit`).
  submitDeposit(body: unknown): StatusResponse {
    const { txHash, depositAddress } = (body ?? {}) as Record<string, unknown>;
    if (typeof txHash !== "string" || !txHash) throw new SimRejection(400, "txHash should not be empty", BAD_REQUEST);
    if (typeof depositAddress !== "string" || !depositAddress) throw new SimRejection(400, "depositAddress should not be empty", BAD_REQUEST);
    const swap = this.find(depositAddress);
    if (!swap.originTxs.includes(txHash)) swap.originTxs.push(txHash);
    if (swap.status === "PENDING_DEPOSIT") this.enter(swap, "KNOWN_DEPOSIT_TX");
    return this.view(swap);
  }

  // Simulator only: `amount` of the origin asset arrived at the deposit address on the origin chain.
  deposit(depositAddress: string, amount: bigint, txHash = `sim-origin-${randomBytes(16).toString("hex")}`): StatusResponse {
    if (amount <= 0n) throw new SimRejection(400, "amount must be positive");
    const swap = this.find(depositAddress);
    swap.deposited += amount;
    if (!swap.originTxs.includes(txHash)) swap.originTxs.push(txHash);

    // What 1Click does with money that arrives after a swap started is not documented. The simulator swaps only what was there
    // when processing began: money arriving during processing goes back with the excess, money after the end is only recorded.
    if (swap.status === "PROCESSING") {
      this.log.warn("sim: deposit while the swap is processing; not swapped, it goes back with the excess", { depositAddress, amount });
      this.touch(swap);
      return this.view(swap);
    }
    if (swap.status === "SUCCESS" || swap.status === "REFUNDED" || swap.status === "FAILED") {
      this.log.warn("sim: deposit after the swap ended; recorded only", { depositAddress, amount, status: swap.status });
      this.touch(swap);
      return this.view(swap);
    }
    if (swap.deposited >= this.required(swap)) {
      swap.swappable = swap.deposited;
      swap.processAt = this.now() + (this.options.processingMs ?? 0);
      this.enter(swap, "PROCESSING");
    } else {
      this.enter(swap, "INCOMPLETE_DEPOSIT");
    }
    return this.view(swap);
  }

  // Due work: payouts whose processing time is up, and refunds of short deposits whose requested deadline passed.
  async tick(): Promise<void> {
    const now = this.now();
    for (const swap of this.swaps.values()) {
      if (swap.busy) continue;
      try {
        if (swap.status === "PROCESSING" && swap.payoutTx) await this.confirm(swap);
        else if (swap.status === "PROCESSING" && now >= swap.processAt!) await this.settle(swap);
        else if (swap.status === "INCOMPLETE_DEPOSIT" && now >= Date.parse(swap.response.quoteRequest.deadline)) this.refund(swap, "PARTIAL_DEPOSIT", swap.deposited);
      } catch (error) {
        // One swap's fault does not hold up the others; it is tried again on the next tick.
        this.log.error("sim: swap step failed", { depositAddress: swap.address, error: describeError(error) });
      }
    }
  }

  private async settle(swap: Swap): Promise<void> {
    swap.busy = true;
    try {
      const quote = swap.response.quote;
      const amountIn = BigInt(quote.amountIn);
      const minAmountIn = BigInt(quote.minAmountIn);
      const amountOut = BigInt(quote.amountOut);
      const fill = BigInt(this.fillBps);
      const swapType = swap.response.quoteRequest.swapType as SwapType;
      // What had arrived when processing began; anything later is excess.
      const available = swap.swappable ?? swap.deposited;
      let used: bigint;
      let out: bigint;
      switch (swapType) {
        case "EXACT_INPUT":
          used = amountIn;
          out = (amountOut * fill) / BPS;
          break;
        case "FLEX_INPUT":
          used = available;
          out = (amountOut * available * fill) / (amountIn * BPS);
          break;
        case "EXACT_OUTPUT":
          // A worse market needs more input; the padding between minAmountIn and amountIn is there to absorb it.
          used = (minAmountIn * BPS) / fill;
          out = amountOut;
          // The closest reason the Explorer API lists; the real one for this case is not documented.
          if (used > available) return this.refund(swap, "AMOUNT_MORE_THAN_BALANCE", swap.deposited);
          break;
      }
      // minAmountOut is a hard floor once the price is worse than quoted. At the quoted price a FLEX deposit from minAmountIn up
      // always swaps, even when minAmountIn and minAmountOut, floored separately, leave it a unit under the floor.
      const flexAtQuote = swapType === "FLEX_INPUT" && fill >= BPS && used >= minAmountIn;
      if (out < BigInt(quote.minAmountOut) && !flexAtQuote) return this.refund(swap, "AMOUNT_LESS_THAN_MIN_AMOUNT_OUT", swap.deposited);

      const recipient = getAddress(swap.response.quoteRequest.recipient) as Address;
      let sent;
      try {
        sent = await this.options.payout.send(swap.destination, recipient, out);
      } catch (error) {
        // Nothing went out, so nothing can land later.
        this.enter(swap, "FAILED");
        return this.log.error("sim: payout could not be sent", { depositAddress: swap.address, error: describeError(error) });
      }
      swap.destinationTxs.push(sent.hash);
      swap.payoutTx = sent.hash;
      swap.amountIn = used;
      swap.amountOut = out;
      this.log.info("sim: payout sent", { depositAddress: swap.address, recipient, amountOut: out, localAmount: sent.amount, txHash: sent.hash });
      await this.confirm(swap);
    } finally {
      swap.busy = false;
    }
  }

  // The swap stays PROCESSING until the payout is in a block, however long that takes; only a reverted payout fails it.
  private async confirm(swap: Swap): Promise<void> {
    swap.busy = true;
    try {
      const landing = await this.options.payout.check(swap.payoutTx!);
      if (landing === "pending") return;
      if (landing === "reverted") {
        this.enter(swap, "FAILED");
        return this.log.error("sim: payout reverted", { depositAddress: swap.address, txHash: swap.payoutTx });
      }
      // What was not swapped goes back after the swap: EXACT_INPUT and EXACT_OUTPUT overpayments, and money that arrived during
      // processing.
      const excess = swap.deposited - swap.amountIn!;
      if (excess > 0n) swap.refunded = this.lessRefundFee(swap, excess);
      this.enter(swap, "SUCCESS");
    } catch (error) {
      // The node did not answer; the next tick asks again.
      this.log.warn("sim: payout status unknown, retrying", { depositAddress: swap.address, error: describeError(error) });
    } finally {
      swap.busy = false;
    }
  }

  private refund(swap: Swap, reason: string, amount: bigint): void {
    swap.refunded = this.lessRefundFee(swap, amount);
    swap.refundReason = reason;
    this.enter(swap, "REFUNDED");
    this.log.info("sim: refunded", { depositAddress: swap.address, reason, refunded: swap.refunded, refundTo: swap.response.quoteRequest.refundTo });
  }

  private lessRefundFee(swap: Swap, amount: bigint): bigint {
    const fee = BigInt(swap.response.quote.refundFee ?? "0");
    return amount > fee ? amount - fee : 0n;
  }

  // EXACT_INPUT waits for the whole amount, FLEX_INPUT swaps anything from minAmountIn up, EXACT_OUTPUT needs minAmountIn.
  private required(swap: Swap): bigint {
    const quote = swap.response.quote;
    return swap.response.quoteRequest.swapType === "EXACT_INPUT" ? BigInt(quote.amountIn) : BigInt(quote.minAmountIn);
  }

  private enter(swap: Swap, status: SwapStatus): void {
    if (swap.status !== status) this.log.info("sim: status", { depositAddress: swap.address, from: swap.status, to: status });
    swap.status = status;
    this.touch(swap);
  }

  private touch(swap: Swap): void {
    swap.updatedAt = this.now();
  }

  private find(depositAddress: string): Swap {
    const swap = this.swaps.get(depositAddress);
    if (!swap) throw new SimRejection(404, `Deposit address ${depositAddress} not found`, { error: "Not Found", statusCode: 404 });
    return swap;
  }

  private view(swap: Swap): StatusResponse {
    const format = (amount: bigint | undefined, token: TokenInfo) => (amount === undefined ? undefined : formatUnits(amount, token.decimals));
    return {
      correlationId: randomUUID(),
      quoteResponse: swap.response,
      status: swap.status,
      updatedAt: new Date(swap.updatedAt).toISOString(),
      swapDetails: {
        intentHashes: [],
        nearTxHashes: [],
        amountIn: swap.amountIn?.toString(),
        amountInFormatted: format(swap.amountIn, swap.origin),
        amountOut: swap.amountOut?.toString(),
        amountOutFormatted: format(swap.amountOut, swap.destination),
        originChainTxHashes: swap.originTxs.map((hash) => ({ hash, explorerUrl: "" })),
        destinationChainTxHashes: swap.destinationTxs.map((hash) => ({ hash, explorerUrl: "" })),
        refundedAmount: swap.refunded?.toString(),
        refundedAmountFormatted: format(swap.refunded, swap.origin),
        refundReason: swap.refundReason,
        refundFee: swap.refunded === undefined ? undefined : (swap.response.quote.refundFee ?? "0"),
        depositedAmount: swap.deposited.toString(),
        depositedAmountFormatted: format(swap.deposited, swap.origin),
        withdrawFee: swap.response.quote.withdrawFee,
      },
    };
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  // The checks and messages of the live API. Format errors carry `error` and `statusCode`, business errors a correlation id.
  private validate(body: unknown): QuoteRequest {
    const input = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
    const { deadline, slippageTolerance, amount, swapType } = input;
    if (typeof input.dry !== "boolean") throw new SimRejection(400, "dry should not be empty,dry must be a boolean value", BAD_REQUEST);
    if (typeof deadline !== "string" || !/^\d{4}-\d{2}-\d{2}/.test(deadline) || Number.isNaN(Date.parse(deadline))) {
      throw new SimRejection(400, "deadline must be a valid ISO 8601 date string", BAD_REQUEST);
    }
    if (typeof slippageTolerance !== "number" || !Number.isInteger(slippageTolerance) || slippageTolerance < 0 || slippageTolerance > 10_000) {
      throw new SimRejection(400, "slippageTolerance must not be greater than 10000,slippageTolerance must not be less than 0,slippageTolerance must be an integer number", BAD_REQUEST);
    }
    if (typeof amount !== "string" || !/^\d+$/.test(amount)) throw new SimRejection(400, AMOUNT_MESSAGE, BAD_REQUEST);
    if (swapType !== "EXACT_INPUT" && swapType !== "EXACT_OUTPUT" && swapType !== "FLEX_INPUT" && swapType !== "ANY_INPUT") {
      throw new SimRejection(400, "swapType must be one of the following values: EXACT_INPUT, EXACT_OUTPUT, FLEX_INPUT, ANY_INPUT", BAD_REQUEST);
    }
    if (swapType === "ANY_INPUT") throw new SimRejection(400, "Swap type is not available for unauthorized requests");
    // The rest of 1Click (INTENTS deposits and recipients, confidential intents) is not simulated.
    if (input.depositType !== "ORIGIN_CHAIN" || input.recipientType !== "DESTINATION_CHAIN") {
      throw new SimRejection(400, "the simulator supports depositType ORIGIN_CHAIN and recipientType DESTINATION_CHAIN only");
    }
    if (input.refundType !== "INTENTS" && input.refundType !== "ORIGIN_CHAIN") throw new SimRejection(400, "the simulator supports refundType INTENTS and ORIGIN_CHAIN only");
    if (Date.parse(deadline) <= this.now()) throw new SimRejection(400, "deadline is not valid");

    const origin = this.byId.get(String(input.originAsset));
    if (!origin) throw new SimRejection(400, "tokenIn is not valid");
    const destination = this.byId.get(String(input.destinationAsset));
    if (!destination) throw new SimRejection(400, "tokenOut is not valid");
    if (typeof input.recipient !== "string" || !validChainAddress(destination.blockchain, input.recipient)) throw new SimRejection(400, "recipient is not valid");
    const refundTo = input.refundTo;
    const refundValid =
      typeof refundTo === "string" && (input.refundType === "INTENTS" ? validIntentsAccount(refundTo) : validChainAddress(origin.blockchain, refundTo));
    if (!refundValid) throw new SimRejection(400, "refundTo is not valid");
    // Amount limits are the price source's: live, a zero amount from Tron gets the $100 minimum, not "Amount is too low".

    return {
      dry: input.dry,
      swapType,
      slippageTolerance,
      originAsset: origin.assetId,
      depositType: "ORIGIN_CHAIN",
      destinationAsset: destination.assetId,
      amount,
      refundTo: refundTo as string,
      refundType: input.refundType,
      recipient: input.recipient,
      recipientType: "DESTINATION_CHAIN",
      deadline,
      ...(typeof input.referral === "string" ? { referral: input.referral } : {}),
      ...(typeof input.quoteWaitingTimeMs === "number" ? { quoteWaitingTimeMs: input.quoteWaitingTimeMs } : {}),
    };
  }
}

// Format checks only, as loose as the live API looked: it took checksummed and lowercase EVM addresses alike.
function validChainAddress(chain: string, value: string): boolean {
  if (EVM_CHAINS.has(chain)) return /^0x[0-9a-fA-F]{40}$/.test(value);
  switch (chain) {
    case "btc":
      return /^(bc1[02-9ac-hj-np-z]{11,71}|[13][1-9A-HJ-NP-Za-km-z]{25,34})$/.test(value);
    case "sol":
      return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value);
    case "tron":
      return /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(value);
    default:
      return value.length > 0;
  }
}

// An implicit EVM account (lowercase only: the live API refused the checksummed form), an implicit NEAR account (64 hex), or a
// named account such as `alice.near`.
function validIntentsAccount(value: string): boolean {
  return /^0x[0-9a-f]{40}$/.test(value) || /^[0-9a-f]{64}$/.test(value) || /^(?=.{2,64}$)([a-z\d]+[-_])*[a-z\d]+(\.([a-z\d]+[-_])*[a-z\d]+)*$/.test(value);
}
