// sr25519 key derivation: entropy in, keypair out. Ephemeral keys take exactly 32 bytes; a BIP-39
// seed's root account takes the entropy of a 12- or 24-word phrase. No hex strings and no storage
// here, the caller owns where the entropy comes from.

import { sr25519CreateDerive } from "@polkadot-labs/hdkd";
import { entropyToMiniSecret } from "@polkadot-labs/hdkd-helpers";
import { getPublicKey, secretFromSeed } from "@scure/sr25519";
import { getPolkadotSigner } from "polkadot-api/signer";
import { AccountId, type PolkadotSigner } from "polkadot-api";
import type { EphemeralSigner, HandoffKey } from "@getsome/core";

/** Polkadot and Asset Hub SS58 prefix. */
export const ASSET_HUB_SS58_PREFIX = 0;

export interface EphemeralKeypair {
  address: string;
  publicKey: Uint8Array;
  signer: PolkadotSigner;
}

/** A public key and the raw sr25519 signing function of its secret. */
export interface RawKey {
  publicKey: Uint8Array;
  sign(message: Uint8Array): Uint8Array;
}

/** The sr25519 key of exactly 32 bytes of entropy. */
export function deriveRawKey(entropy: Uint8Array): RawKey {
  if (entropy.length !== 32) {
    throw new Error(
      `deriveRawKey: entropy must be exactly 32 bytes, got ${entropy.length}. ` +
        "A wrong-length seed would derive a different (unrecoverable) account.",
    );
  }
  return rootKey(entropy);
}

/** Derives the ephemeral sr25519 keypair from exactly 32 bytes of entropy. */
export function deriveKeypair(entropy: Uint8Array): EphemeralKeypair {
  return toKeypair(deriveRawKey(entropy));
}

/**
 * The root account of a BIP-39 seed, as `subkey` derives it: 16 bytes of entropy for a 12-word
 * phrase, 32 for a 24-word one. From 32 bytes it is the account `deriveKeypair` derives.
 */
export function deriveSeedKeypair(entropy: Uint8Array): EphemeralKeypair {
  if (entropy.length !== 16 && entropy.length !== 32) {
    throw new Error(`deriveSeedKeypair: entropy must be 16 or 32 bytes, got ${entropy.length}`);
  }
  return toKeypair(rootKey(entropy));
}

function rootKey(entropy: Uint8Array): RawKey {
  return sr25519CreateDerive(entropyToMiniSecret(entropy))("");
}

function toKeypair({ publicKey, sign }: RawKey): EphemeralKeypair {
  const address = AccountId(ASSET_HUB_SS58_PREFIX).dec(publicKey);
  const signer = getPolkadotSigner(publicKey, "Sr25519", sign);
  return { address, publicKey, signer };
}

/** Narrow the keypair to the core port shape handed to the library. */
export function toEphemeralSigner(kp: EphemeralKeypair): EphemeralSigner {
  return { address: kp.address, signer: kp.signer };
}

export interface EphemeralKeypairWithSecret extends EphemeralKeypair {
  /** 64-byte schnorrkel secret (scalar plus nonce) for handoff settlement. Never persisted. */
  secretKey: Uint8Array;
}

/**
 * deriveKeypair plus the 64-byte schnorrkel secret for the same account. Throws if the secret does
 * not control the derived public key.
 */
export function deriveKeypairWithSecret(entropy: Uint8Array): EphemeralKeypairWithSecret {
  const kp = deriveKeypair(entropy); // re-validates the 32-byte entropy contract
  const secretKey = secretFromSeed(entropyToMiniSecret(entropy));
  const pub = getPublicKey(secretKey);
  if (pub.length !== kp.publicKey.length || !pub.every((b, i) => b === kp.publicKey[i])) {
    throw new Error(
      "deriveKeypairWithSecret: exported secret does not control the derived account; refusing to hand it out",
    );
  }
  return { ...kp, secretKey };
}

/**
 * The 32-byte mini secret as hex: what a wallet imports as a raw seed for the same account.
 * Throws if the seed does not control the derived public key.
 */
export function walletSeedHex(entropy: Uint8Array): `0x${string}` {
  const kp = deriveKeypair(entropy); // re-validates the 32-byte entropy contract
  const mini = entropyToMiniSecret(entropy);
  const pub = getPublicKey(secretFromSeed(mini));
  if (pub.length !== kp.publicKey.length || !pub.every((b, i) => b === kp.publicKey[i])) {
    throw new Error(
      "walletSeedHex: the seed does not control the derived account; refusing to hand it out",
    );
  }
  return `0x${Array.from(mini, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/**
 * Converts an ed25519-expanded sr25519 secret (clamped scalar plus nonce) into schnorrkel's
 * canonical form (scalar divided by the cofactor plus nonce). The division is an exact 3-bit
 * right shift of the clamped scalar; both forms control the same account.
 */
export function toSchnorrkelSecret(expanded: Uint8Array): Uint8Array {
  if (expanded.length !== 64) {
    throw new Error(
      `toSchnorrkelSecret: expected a 64-byte expanded secret, got ${expanded.length}`,
    );
  }
  // A scalar with live low bits is not clamped and would lose them in the shift.
  if ((expanded[0]! & 0b0000_0111) !== 0) {
    throw new Error("toSchnorrkelSecret: scalar is not ed25519-clamped (low bits set)");
  }
  const out = new Uint8Array(expanded); // nonce half carries over verbatim
  for (let i = 0; i < 32; i++) {
    out[i] = (expanded[i]! >> 3) | (i + 1 < 32 ? (expanded[i + 1]! << 5) & 0xff : 0);
  }
  return out;
}

/** Narrows to the core handoff shape with the secret in schnorrkel canonical form. */
export function toHandoffKey(kp: EphemeralKeypairWithSecret): HandoffKey {
  return { address: kp.address, signer: kp.signer, secretKey: toSchnorrkelSecret(kp.secretKey) };
}
