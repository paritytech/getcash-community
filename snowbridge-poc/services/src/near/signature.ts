import { createHash, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from "node:crypto";
import { base58Decode, base58Encode } from "@polkadot/util-crypto";
import type { QuoteResponse } from "./api";

// 1Click's quote key and signing scheme: ed25519 over the UTF-8 of base58(sha256(stable JSON of the signed fields plus
// `timestamp`)). A live quote's signature covers the deposit address, the recipient and the refund address, so a device that
// checks it cannot be handed another deposit address by whatever relays the quote, such as the backend that holds the partner
// key.
export const ONE_CLICK_QUOTE_KEY = "ed25519:reYaWhvwu8Jzo3WUM3zhn6VrhuMEF4eADL17qtRVifc";

const PREFIX = "ed25519:";
const SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const REQUEST = ["dry", "swapType", "slippageTolerance", "originAsset", "depositType", "destinationAsset", "amount", "refundTo", "refundType", "recipient", "recipientType", "deadline"];
const REQUEST_IF_SET = ["quoteWaitingTimeMs", "referral", "virtualChainRecipient", "virtualChainRefundRecipient", "customRecipientMsg"];
const QUOTE = ["amountIn", "amountInFormatted", "amountInUsd", "minAmountIn", "amountOut", "amountOutFormatted", "amountOutUsd", "minAmountOut"];
// Live quotes only. The quote's `deadline` (requested + 72 h) replaces the request's in the signed fields.
const LIVE_QUOTE_IF_SET = ["depositAddress", "depositMemo", "deadline", "timeWhenInactive", "timeEstimate", "refundFee", "withdrawFee"];

export function quoteDigest(response: QuoteResponse): string {
  const request = response.quoteRequest as Record<string, unknown>;
  const quote = response.quote as Record<string, unknown>;
  const fields: Record<string, unknown> = {};
  for (const key of REQUEST) fields[key] = request[key];
  for (const key of REQUEST_IF_SET) fields[key] = request[key] || undefined;
  for (const key of QUOTE) fields[key] = quote[key];
  if (!request.dry) for (const key of LIVE_QUOTE_IF_SET) fields[key] = quote[key] || undefined;
  fields.timestamp = response.timestamp;
  return base58Encode(createHash("sha256").update(stableJson(fields)).digest());
}

export function verifyQuoteSignature(response: QuoteResponse, publicKey: string = ONE_CLICK_QUOTE_KEY): boolean {
  try {
    const key = createPublicKey({ key: Buffer.concat([SPKI_PREFIX, base58Decode(strip(publicKey))]), format: "der", type: "spki" });
    return verify(null, Buffer.from(quoteDigest(response), "utf8"), key, base58Decode(strip(response.signature)));
  } catch {
    return false;
  }
}

// For the simulator: its own key, never 1Click's, so a simulated quote cannot pass for a real one.
export type QuoteSigner = { publicKey: string; sign: (response: QuoteResponse) => string };

export function newQuoteSigner(): QuoteSigner {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return { publicKey: encodeKey(publicKey), sign: (response) => PREFIX + base58Encode(sign(null, Buffer.from(quoteDigest(response), "utf8"), privateKey)) };
}

function encodeKey(key: KeyObject): string {
  const der = key.export({ format: "der", type: "spki" });
  return PREFIX + base58Encode(der.subarray(der.length - 32));
}

function strip(value: string): string {
  return value.startsWith(PREFIX) ? value.slice(PREFIX.length) : value;
}

// Canonical JSON of a flat object: keys sorted, undefined values left out.
function stableJson(fields: Record<string, unknown>): string {
  const keys = Object.keys(fields)
    .filter((key) => fields[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${JSON.stringify(fields[key])}`).join(",")}}`;
}
