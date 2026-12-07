import { formatUnits, parseUnits } from "viem";
import type { TokenInfo } from "./api";

// USDC on Ethereum mainnet: the router's TOKEN in production, so the only asset the NEAR leg may deliver to a forwarder.
// Locally the simulator maps it onto the test token.
export const ETHEREUM_USDC = "nep141:eth-0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48.omft.near";

// `USDT@tron`, `BTC@btc`, or a full 1Click asset id. Read the ids from /v0/tokens rather than hard-coding them: a newer
// `1cs_v1:` scheme already covers some tokens, and BTC has two (BTC and BTC(OMNI)).
export function findAsset(tokens: readonly TokenInfo[], ref: string): TokenInfo {
  if (ref.includes(":")) {
    const token = tokens.find((item) => item.assetId === ref);
    if (!token) throw new Error(`1Click lists no asset ${ref}`);
    return token;
  }
  const [symbol, chain, ...extra] = ref.split("@");
  if (!symbol || !chain || extra.length > 0) throw new Error(`asset must be SYMBOL@chain or a 1Click asset id, not ${ref}`);
  const matches = tokens.filter((item) => item.symbol.toLowerCase() === symbol.toLowerCase() && item.blockchain === chain.toLowerCase());
  if (matches.length === 0) throw new Error(`1Click lists no ${symbol} on ${chain}`);
  if (matches.length > 1) throw new Error(`${ref} is ambiguous: ${matches.map((item) => item.assetId).join(", ")}`);
  return matches[0]!;
}

export function label(token: TokenInfo): string {
  return `${token.symbol}@${token.blockchain}`;
}

export function toBaseUnits(amount: string, token: TokenInfo): bigint {
  if (!/^\d+(\.\d+)?$/.test(amount)) throw new Error(`amount must be a positive decimal, not ${amount}`);
  return parseUnits(amount, token.decimals);
}

export function fromBaseUnits(amount: bigint | string, token: TokenInfo): string {
  return formatUnits(BigInt(amount), token.decimals);
}
