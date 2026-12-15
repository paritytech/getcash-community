import { formatUnits } from "viem";
import { OneClickClient, OneClickError, type QuoteRequest, type TokenInfo } from "../api";

export type Priced = {
  amountIn: bigint;
  minAmountIn: bigint;
  amountOut: bigint;
  minAmountOut: bigint;
  timeEstimate: number;
  refundFee: bigint;
  withdrawFee: bigint;
  amountInUsd?: string;
  amountOutUsd?: string;
};

// A refusal the simulator answers with 1Click's own status and message.
export class SimRejection extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export type PriceSource = {
  readonly name: string;
  price(request: QuoteRequest, origin: TokenInfo, destination: TokenInfo): Promise<Priced>;
};

// Prices every quote with a dry quote from the real 1Click, so the simulator charges what 1Click would charge right now and
// refuses what it would refuse (minimums, unsupported routes, bad addresses). Dry quotes open nothing and move nothing.
export class DryRunPrices implements PriceSource {
  readonly name = "dry-run";

  constructor(private readonly upstream: OneClickClient) {}

  async price(request: QuoteRequest): Promise<Priced> {
    try {
      const { quote } = await this.upstream.quote({ ...request, dry: true });
      return {
        amountIn: BigInt(quote.amountIn),
        minAmountIn: BigInt(quote.minAmountIn),
        amountOut: BigInt(quote.amountOut),
        minAmountOut: BigInt(quote.minAmountOut),
        timeEstimate: quote.timeEstimate,
        refundFee: BigInt(quote.refundFee ?? "0"),
        withdrawFee: BigInt(quote.withdrawFee ?? "0"),
        amountInUsd: quote.amountInUsd,
        amountOutUsd: quote.amountOutUsd,
      };
    } catch (error) {
      if (error instanceof OneClickError && error.status < 500) throw new SimRejection(error.status, error.message, { upstreamCorrelationId: error.correlationId });
      throw error;
    }
  }
}

const SCALE = 10n ** 12n;
const BPS = 10_000n;
const STABLES = new Set(["USDC", "USDT", "USDT0"]);
// Measured on dry quotes: what 1Click takes for the payout, per destination chain, in USD.
const WITHDRAW_FEE_USD: Record<string, number> = { eth: 0.3, base: 0.0024 };
// Measured `refundFee` of an ORIGIN_CHAIN refund, in USD; BTC in sats. These move from day to day (BTC between 1,900 and 2,800
// sats), so a real quote's own refundFee is the one to show. An INTENTS refund costs nothing.
const REFUND_FEE_USD: Record<string, number> = { tron: 0.8, eth: 0.3, sol: 0.19 };
const BTC_REFUND_SATS = 2_700n;
// Measured `timeEstimate`, seconds after the origin confirmation.
const TIME_ESTIMATE: Record<string, number> = { btc: 812, tron: 87, sol: 25, bsc: 40, arb: 30, eth: 60, base: 30 };
// "Temporary swap limits", on the origin side of a chain-to-chain swap.
const MIN_USD: Record<string, number> = { tron: 100 };

// Offline stand-in for the dry-run prices: the token list's USD prices, a keyless platform fee (25 bps) plus a spread, and the
// fees measured on dry quotes. Good enough for hermetic tests; the numbers to quote are the dry-run ones.
export class FixedPrices implements PriceSource {
  readonly name = "fixed";

  async price(request: QuoteRequest, origin: TokenInfo, destination: TokenInfo): Promise<Priced> {
    const feeBps = 25n + (STABLES.has(origin.symbol) && STABLES.has(destination.symbol) ? 1n : 20n);
    const slippage = BigInt(request.slippageTolerance);
    const withdrawFee = fromUsd(WITHDRAW_FEE_USD[destination.blockchain] ?? 0.01, destination);
    const refundFee = request.refundType === "INTENTS" ? 0n : origin.blockchain === "btc" ? BTC_REFUND_SATS : fromUsd(REFUND_FEE_USD[origin.blockchain] ?? 0.01, origin);
    const timeEstimate = TIME_ESTIMATE[origin.blockchain] ?? 60;
    const amount = BigInt(request.amount);

    let priced: Priced;
    if (request.swapType === "EXACT_OUTPUT") {
      const gross = ((amount + withdrawFee) * BPS) / (BPS - feeBps);
      const minAmountIn = convert(gross, destination, origin) + 1n;
      priced = { amountIn: (minAmountIn * (BPS + slippage)) / BPS, minAmountIn, amountOut: amount, minAmountOut: amount, timeEstimate, refundFee, withdrawFee };
    } else {
      const amountOut = (convert(amount, origin, destination) * (BPS - feeBps)) / BPS - withdrawFee;
      const minAmountIn = request.swapType === "FLEX_INPUT" ? (amount * (BPS - slippage)) / BPS : amount;
      priced = { amountIn: amount, minAmountIn, amountOut, minAmountOut: (amountOut * (BPS - slippage)) / BPS, timeEstimate, refundFee, withdrawFee };
    }

    // Live, the chain minimum is checked before the amount itself: 0 USDT from Tron gets the $100 message. Deposits from an Intents
    // balance are exempt, as live.
    const minimum = request.depositType === "INTENTS" ? undefined : MIN_USD[origin.blockchain];
    if (minimum !== undefined && usd(priced.amountIn, origin) < minimum) {
      throw new SimRejection(400, `Temporary swap limits: minimum swap amount is $${minimum}`);
    }
    if (priced.amountIn === 0n || priced.amountOut <= 0n) throw new SimRejection(400, "Amount is too low");
    return { ...priced, amountInUsd: usd(priced.amountIn, origin).toFixed(12), amountOutUsd: usd(priced.amountOut, destination).toFixed(12) };
  }
}

function price(token: TokenInfo): bigint {
  if (!token.price) throw new SimRejection(400, `no price for ${token.assetId}`);
  return BigInt(Math.round(token.price * 1e12));
}

function convert(amount: bigint, from: TokenInfo, to: TokenInfo): bigint {
  return (amount * price(from) * 10n ** BigInt(to.decimals)) / (price(to) * 10n ** BigInt(from.decimals));
}

function fromUsd(value: number, token: TokenInfo): bigint {
  return (BigInt(Math.round(value * 1e12)) * 10n ** BigInt(token.decimals)) / price(token);
}

function usd(amount: bigint, token: TokenInfo): number {
  return Number(formatUnits((amount * price(token)) / SCALE, token.decimals));
}
