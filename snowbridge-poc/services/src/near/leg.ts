import { getAddress, isAddress, isAddressEqual, type Address } from "viem";
import { ADDRESS_OPEN_MS, type DepositType, type QuoteRequest, type QuoteResponse, type RefundType, type StatusResponse, type SwapType } from "./api";
import { ONE_CLICK_QUOTE_KEY, verifyQuoteSignature } from "./signature";

// 1Click echoes this BTC id but signs the quote as `1cs_v1:btc:native:coin` (Omni BTC), so its signature never verifies as
// echoed. Quote Omni BTC instead.
const POA_BTC = "nep141:btc.omft.near";

// What the Snowbridge leg needs from the NEAR leg. Nothing in between is ours: 1Click pays the forwarder with a plain ERC-20
// transfer from its treasury, and the trigger service only ever looks at the forwarder's balance.
export type LegTarget = {
  // The user's deposit address on Ethereum (`factory.predict(account, owner)`). It may not be deployed yet; a token transfer
  // to it runs no code, and the trigger service deploys it before the first trigger.
  forwarder: Address;
  // The 1Click id of the router's TOKEN. The router forwards that token only; anything else waits in the forwarder for the
  // owner's `withdraw`, so the user would not be paid.
  destinationAsset: string;
  // The trigger service's MIN_TRIGGER_AMOUNT for that token. Less than this stays in the forwarder as dust until the next deposit.
  minDelivery: bigint;
};

export type LegRequest = {
  target: LegTarget;
  originAsset: string;
  amount: bigint;
  swapType: SwapType;
  slippageBps: number;
  deadline: Date;
  // INTENTS: the refund lands in an Intents account derived on the device, with no fee and no gas on the origin chain.
  // ORIGIN_CHAIN: back to an address on the origin chain, for a fee that moves from day to day (thousands of sats on BTC,
  // around 0.80 USDT on Tron); the quote's `refundFee` says what it is.
  refund: { type: RefundType; to: string };
  // A dry quote prices the request and validates it, but opens no deposit address. 1Click has no testnet; this is how to try it.
  dry: boolean;
  referral?: string;
  // ORIGIN_CHAIN (default): the user sends from the origin chain. INTENTS: the deposit address is an Intents account that the
  // refund account pays with a signed transfer intent (intents.ts), which is how a refunded balance is moved on to the forwarder.
  depositType?: DepositType;
};

export type LegQuote = {
  dry: boolean;
  depositAddress?: string;
  // Refunds of a short deposit start here.
  refundsFrom: string;
  // The address stops accepting deposits here (on live quotes, the requested deadline plus 72 hours).
  inactiveAt?: string;
  amountIn: bigint;
  minAmountIn: bigint;
  amountOut: bigint;
  minAmountOut: bigint;
  withdrawFee: bigint;
  refundFee: bigint;
  timeEstimateSec: number;
  correlationId: string;
  signature: string;
};

export type Handoff = {
  depositAddress: string;
  forwarder: Address;
  destinationAsset: string;
  // In the destination asset's 1Click units. The forwarder's balance is what the trigger service acts on.
  amountOut: bigint;
  destinationTxHashes: string[];
  correlationId: string;
};

export class LegError extends Error {}

const ECHOED = ["dry", "swapType", "slippageTolerance", "originAsset", "depositType", "destinationAsset", "amount", "refundType", "refundTo", "recipientType"] as const;
// Signed fields the leg never sends. They name another recipient or a message for the recipient, and 1Click executes what it
// signed, so a quote that carries one was asked for by someone else.
const NEVER_SENT = ["virtualChainRecipient", "virtualChainRefundRecipient", "customRecipientMsg"] as const;

export function buildQuoteRequest(request: LegRequest): QuoteRequest {
  if (request.amount <= 0n) throw new LegError("amount must be positive");
  if (!Number.isInteger(request.slippageBps) || request.slippageBps < 0 || request.slippageBps > 10_000) {
    throw new LegError("slippage must be whole basis points between 0 and 10000");
  }
  return {
    dry: request.dry,
    swapType: request.swapType,
    slippageTolerance: request.slippageBps,
    originAsset: request.originAsset,
    depositType: request.depositType ?? "ORIGIN_CHAIN",
    destinationAsset: request.target.destinationAsset,
    amount: request.amount.toString(),
    refundTo: refundAddress(request.refund),
    refundType: request.refund.type,
    recipient: getAddress(request.target.forwarder),
    recipientType: "DESTINATION_CHAIN",
    deadline: request.deadline.toISOString(),
    ...(request.referral ? { referral: request.referral } : {}),
  };
}

// The quote is the contract with 1Click: its signed echo of the request is what the deposit address will execute. So the
// signature must verify against 1Click's key (the simulator's key locally; null skips it), the echo must pay our forwarder in
// the router's token, and its worst fill must still be worth triggering.
export function checkQuote(request: LegRequest, response: QuoteResponse, quoteKey: string | null = ONE_CLICK_QUOTE_KEY): LegQuote {
  if (quoteKey !== null && !verifyQuoteSignature(response, quoteKey)) {
    const hint = response.quoteRequest.originAsset === POA_BTC ? "; 1Click signs BTC quotes as 1cs_v1:btc:native:coin, quote that id" : "";
    throw new LegError(`quote signature does not verify against ${quoteKey}${hint}`);
  }
  const sent = buildQuoteRequest(request);
  const echo = response.quoteRequest;
  for (const field of ECHOED) {
    if (echo[field] !== sent[field]) throw new LegError(`quote has ${field} ${String(echo[field])}, the request asked for ${String(sent[field])}`);
  }
  for (const field of NEVER_SENT) {
    if (echo[field]) throw new LegError(`quote sets ${field}, which the request did not`);
  }
  if ((echo.referral || undefined) !== sent.referral) throw new LegError(`quote has referral ${String(echo.referral)}, the request asked for ${String(sent.referral)}`);
  if (!isAddress(echo.recipient) || !isAddressEqual(echo.recipient, request.target.forwarder)) {
    throw new LegError(`quote pays ${echo.recipient}, not the forwarder ${request.target.forwarder}`);
  }
  if (Date.parse(echo.deadline) !== request.deadline.getTime()) throw new LegError(`quote has deadline ${echo.deadline}, not ${sent.deadline}`);

  const { quote } = response;
  const amountIn = BigInt(quote.amountIn);
  const minAmountIn = BigInt(quote.minAmountIn);
  const amountOut = BigInt(quote.amountOut);
  const minAmountOut = BigInt(quote.minAmountOut);
  if (minAmountIn > amountIn || minAmountOut > amountOut) throw new LegError("quote has a minimum above its amount");
  if (request.swapType === "EXACT_OUTPUT" ? amountOut !== request.amount : amountIn !== request.amount) {
    throw new LegError(`quote is for ${request.swapType === "EXACT_OUTPUT" ? amountOut : amountIn}, not ${request.amount}`);
  }
  if (minAmountOut < request.target.minDelivery) {
    throw new LegError(`worst fill ${minAmountOut} is below the forwarder's trigger minimum ${request.target.minDelivery}; it would sit in the forwarder as dust`);
  }
  if (!request.dry) {
    if (!quote.depositAddress) throw new LegError("live quote has no deposit address");
    // `depositMode` is not signed, so a relay can ask for MEMO. A memo deposit is only processed with the memo in the user's
    // transfer and in every status call, and the leg's chains take a plain address.
    if (quote.depositMemo) throw new LegError("live quote asks for a deposit memo, which the leg does not send");
    // A live quote signs this closing time, not the echoed request deadline, so it is the only signed proof of when refunds
    // start. Whoever relays the quote could have asked 1Click for an earlier deadline and rewritten the unsigned echo; refunds
    // would then start long before the user expects them.
    const closes = new Date(request.deadline.getTime() + ADDRESS_OPEN_MS).toISOString();
    if (!quote.deadline || Date.parse(quote.deadline) !== Date.parse(closes)) {
      throw new LegError(`deposit address closes at ${quote.deadline}, not ${closes} (72 hours after the requested deadline)`);
    }
  }

  return {
    dry: request.dry,
    depositAddress: quote.depositAddress,
    refundsFrom: sent.deadline,
    inactiveAt: quote.deadline,
    amountIn,
    minAmountIn,
    amountOut,
    minAmountOut,
    withdrawFee: BigInt(quote.withdrawFee ?? "0"),
    refundFee: BigInt(quote.refundFee ?? "0"),
    timeEstimateSec: quote.timeEstimate,
    correlationId: response.correlationId,
    signature: response.signature,
  };
}

// SUCCESS means 1Click sent the tokens. The Snowbridge leg does not take this as proof: it acts on the forwarder's balance.
export function handoffOf(target: LegTarget, final: StatusResponse): Handoff {
  if (final.status !== "SUCCESS") throw new LegError(`swap ended ${final.status}${final.swapDetails.refundReason ? ` (${final.swapDetails.refundReason})` : ""}`);
  const echo = final.quoteResponse.quoteRequest;
  if (!isAddress(echo.recipient) || !isAddressEqual(echo.recipient, target.forwarder)) throw new LegError(`swap paid ${echo.recipient}, not ${target.forwarder}`);
  if (echo.destinationAsset !== target.destinationAsset) throw new LegError(`swap paid ${echo.destinationAsset}, not ${target.destinationAsset}`);
  const depositAddress = final.quoteResponse.quote.depositAddress;
  if (!depositAddress) throw new LegError("status carries no deposit address");
  return {
    depositAddress,
    forwarder: target.forwarder,
    destinationAsset: target.destinationAsset,
    amountOut: BigInt(final.swapDetails.amountOut ?? final.quoteResponse.quote.amountOut),
    destinationTxHashes: final.swapDetails.destinationChainTxHashes.map((tx) => tx.hash),
    correlationId: final.correlationId,
  };
}

// An Intents account named by an EVM address must be lowercase: 1Click rejects the checksummed form ("refundTo is not valid").
function refundAddress(refund: LegRequest["refund"]): string {
  if (refund.type === "INTENTS" && isAddress(refund.to, { strict: false })) return refund.to.toLowerCase();
  return refund.to;
}
