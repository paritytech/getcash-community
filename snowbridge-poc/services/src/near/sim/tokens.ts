import type { TokenInfo } from "../api";

// The sources the NEAR leg serves and its exits, as /v0/tokens lists them, with a snapshot of their USD prices. Used when the
// simulator runs offline; online it reads the live list instead.
export const OFFLINE_TOKENS: TokenInfo[] = [
  { assetId: "nep141:btc.omft.near", decimals: 8, blockchain: "btc", symbol: "BTC", price: 59935 },
  // Omni BTC: 1Click signs quotes for the id above as this one, so the NEAR leg quotes BTC with it.
  { assetId: "1cs_v1:btc:native:coin", decimals: 8, blockchain: "btc", symbol: "BTC(OMNI)", price: 59935 },
  { assetId: "nep141:sol.omft.near", decimals: 9, blockchain: "sol", symbol: "SOL", price: 72.43 },
  { assetId: "nep141:sol-5ce3bf3a31af18be40ba30f721101b4341690186.omft.near", decimals: 6, blockchain: "sol", symbol: "USDC", price: 0.99954 },
  { assetId: "nep141:sol-c800a4bd850783ccb82c2b2c7e84175443606352.omft.near", decimals: 6, blockchain: "sol", symbol: "USDT", price: 0.999055 },
  { assetId: "nep141:tron.omft.near", decimals: 6, blockchain: "tron", symbol: "TRX", price: 0.293609 },
  { assetId: "nep141:tron-d28a265909efecdcee7c5028585214ea0b96f015.omft.near", decimals: 6, blockchain: "tron", symbol: "USDT", price: 0.999055 },
  { assetId: "nep141:bnb.omdep.near", decimals: 18, blockchain: "bsc", symbol: "BNB", price: 564.13 },
  { assetId: "nep141:bnb-0x55d398326f99059ff775485246999027b3197955.omdep.near", decimals: 18, blockchain: "bsc", symbol: "USDT", price: 0.999055 },
  { assetId: "nep141:arb.omft.near", decimals: 18, blockchain: "arb", symbol: "ETH", price: 1680.54 },
  { assetId: "nep141:arb-0xaf88d065e77c8cc2239327c5edb3a432268e5831.omft.near", decimals: 6, blockchain: "arb", symbol: "USDC", price: 0.99954 },
  { assetId: "nep141:arb-0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9.omft.near", decimals: 6, blockchain: "arb", symbol: "USDT0", price: 0.998788 },
  { assetId: "nep141:eth-0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48.omft.near", decimals: 6, blockchain: "eth", symbol: "USDC", price: 0.99954 },
  { assetId: "nep141:eth-0xdac17f958d2ee523a2206206994597c13d831ec7.omft.near", decimals: 6, blockchain: "eth", symbol: "USDT", price: 0.999055 },
  { assetId: "nep141:eth.omft.near", decimals: 18, blockchain: "eth", symbol: "ETH", price: 1680.54 },
  { assetId: "nep141:base-0x833589fcd6edb6e08f4c7c32d4f71b54bda02913.omft.near", decimals: 6, blockchain: "base", symbol: "USDC", price: 0.99954 },
];
