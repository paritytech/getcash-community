import { base58Decode, base58Encode } from "@polkadot/util-crypto";
import { bytesToHex, hexToBytes, recoverMessageAddress } from "viem";
import type { PrivateKeyAccount } from "viem/accounts";
import type { SignedIntent } from "./api";

// The device side of an Intents balance (a refund into the device's Intents account): reading it, checking the intent 1Click asks
// the refund key to sign, and signing it. The key never leaves the device; whatever relays the intent only carries it.

export const VERIFIER = "intents.near";
export const NEAR_RPC_URL = "https://free.rpc.fastnear.com";

// 1Click names some assets by a `1cs_v1:` id, while the Intents ledger holds them as a NEP-141 token: a transfer of Omni BTC moves
// `nep141:nbtc.bridge.near` (seen on live intents). A `nep141:` or `nep245:` id is the ledger's own.
const LEDGER_IDS: Record<string, string> = { "1cs_v1:btc:native:coin": "nep141:nbtc.bridge.near" };

const NONCE_BYTES = 32;
const PAYLOAD_KEYS = ["deadline", "intents", "nonce", "signer_id", "verifying_contract"];
const TRANSFER_KEYS = ["intent", "receiver_id", "tokens"];

export class IntentError extends Error {}

export function ledgerTokenId(assetId: string): string {
  if (assetId.startsWith("nep141:") || assetId.startsWith("nep245:")) return assetId;
  const known = LEDGER_IDS[assetId];
  if (!known) throw new IntentError(`no known Intents token for ${assetId}`);
  return known;
}

export type ExpectedTransfer = {
  // The Intents account that holds the balance and signs (the device's refund account, lowercase).
  signer: string;
  // The deposit address of a quote that passed `checkQuote`: 1Click signed it, so it pays the forwarder.
  depositAddress: string;
  // The quote's origin asset and amountIn.
  assetId: string;
  amount: bigint;
  // The quote's signed closing time; the intent must not outlive the address it pays.
  closesAt: string;
  now?: number;
};

// The key signs the payload text and nothing else, so it is checked as strictly as the quote: one transfer of exactly the quoted
// amount of the quoted token, from this account to the quote's deposit address, on intents.near, expiring by the time the address
// closes. A second intent, another receiver, a message for the receiver or any field the transfer does not need is refused.
export function checkIntent(payload: string, expected: ExpectedTransfer): void {
  const parsed = parseObject(payload, "intent payload");
  // The checks below see what JSON.parse makes of the text, which keeps the last of two equal keys; a parser that keeps the first
  // would run something else. So the text must be the compact JSON of what is checked, each field once, as 1Click builds it.
  if (JSON.stringify(parsed) !== payload) throw new IntentError("intent payload is not compact JSON with each field once");
  sameKeys(parsed, PAYLOAD_KEYS, "intent payload");
  if (parsed.verifying_contract !== VERIFIER) throw new IntentError(`intent is for ${String(parsed.verifying_contract)}, not ${VERIFIER}`);
  if (parsed.signer_id !== expected.signer) throw new IntentError(`intent is signed for ${String(parsed.signer_id)}, not ${expected.signer}`);

  const deadline = typeof parsed.deadline === "string" ? Date.parse(parsed.deadline) : NaN;
  if (Number.isNaN(deadline)) throw new IntentError("intent has no valid deadline");
  if (deadline <= (expected.now ?? Date.now())) throw new IntentError(`intent expired at ${String(parsed.deadline)}`);
  if (deadline > Date.parse(expected.closesAt)) throw new IntentError(`intent runs until ${String(parsed.deadline)}, after the deposit address closes at ${expected.closesAt}`);
  if (typeof parsed.nonce !== "string" || Buffer.from(parsed.nonce, "base64").length !== NONCE_BYTES) throw new IntentError("intent nonce is not 32 bytes of base64");

  const intents = parsed.intents;
  if (!Array.isArray(intents) || intents.length !== 1) throw new IntentError("intent payload must hold exactly one intent");
  const transfer = intents[0] as Record<string, unknown>;
  if (typeof transfer !== "object" || transfer === null) throw new IntentError("intent is not an object");
  sameKeys(transfer, TRANSFER_KEYS, "transfer intent");
  if (transfer.intent !== "transfer") throw new IntentError(`intent is ${String(transfer.intent)}, not a transfer`);
  if (transfer.receiver_id !== expected.depositAddress) throw new IntentError(`intent pays ${String(transfer.receiver_id)}, not the deposit address ${expected.depositAddress}`);
  const tokens = transfer.tokens as Record<string, unknown>;
  if (typeof tokens !== "object" || tokens === null) throw new IntentError("transfer intent has no tokens");
  const token = ledgerTokenId(expected.assetId);
  const keys = Object.keys(tokens);
  if (keys.length !== 1 || keys[0] !== token) throw new IntentError(`intent moves ${keys.join(", ")}, not ${token}`);
  if (tokens[token] !== expected.amount.toString()) throw new IntentError(`intent moves ${String(tokens[token])}, not ${expected.amount}`);
}

// ERC-191 (personal_sign) over the payload text, as intents.near verifies it: the account is the lowercase address of the key, and
// the signature is `secp256k1:` and base58 of r || s || v, with v as 0 or 1 rather than Ethereum's 27 or 28.
export async function signIntent(payload: string, key: PrivateKeyAccount): Promise<SignedIntent> {
  const signature = hexToBytes(await key.signMessage({ message: payload }));
  if (signature[64]! >= 27) signature[64] = signature[64]! - 27;
  return { standard: "erc191", payload, signature: `secp256k1:${base58Encode(signature)}` };
}

// The account that signed: the lowercase address recovered from the signature, which is what intents.near calls it.
export async function intentSigner(signed: SignedIntent): Promise<string> {
  if (!signed.signature.startsWith("secp256k1:")) throw new IntentError("signature is not secp256k1");
  const signature = base58Decode(signed.signature.slice("secp256k1:".length));
  if (signature.length !== 65 || signature[64]! > 1) throw new IntentError("signature is not 65 bytes with v as 0 or 1");
  const ethereum = Uint8Array.from(signature);
  ethereum[64] = ethereum[64]! + 27;
  return (await recoverMessageAddress({ message: signed.payload, signature: bytesToHex(ethereum) })).toLowerCase();
}

// What the account holds of a token on intents.near, read with a view call over NEAR RPC: no account, key or gas needed.
export async function intentsBalance(account: string, tokenId: string, rpcUrl = NEAR_RPC_URL): Promise<bigint> {
  const response = await fetch(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    signal: AbortSignal.timeout(15_000),
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: "balance",
      method: "query",
      params: {
        request_type: "call_function",
        finality: "final",
        account_id: VERIFIER,
        method_name: "mt_balance_of",
        args_base64: Buffer.from(JSON.stringify({ account_id: account, token_id: tokenId })).toString("base64"),
      },
    }),
  });
  const body = (await response.json()) as { result?: { result?: number[]; error?: unknown }; error?: unknown };
  if (!body.result?.result) throw new Error(`mt_balance_of failed: ${JSON.stringify(body.result?.error ?? body.error ?? response.status).slice(0, 200)}`);
  return BigInt(JSON.parse(Buffer.from(body.result.result).toString("utf8")) as string);
}

function parseObject(text: string, what: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new IntentError(`${what} is not JSON`);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new IntentError(`${what} is not an object`);
  return value as Record<string, unknown>;
}

function sameKeys(value: Record<string, unknown>, keys: readonly string[], what: string): void {
  const found = Object.keys(value).sort();
  if (found.length !== keys.length || found.some((key, index) => key !== keys[index])) {
    throw new IntentError(`${what} has fields ${found.join(", ")}, expected ${keys.join(", ")}`);
  }
}
