// The Meld customer key: one sr25519 key per user and product. It tells the adapter that the same
// person returns, holds no funds and signs nothing but adapter challenges.

import type { EntropyPort } from "@getsome/core";
import { deriveRawKey } from "./derive";

/** Entropy label of the customer key. Burner labels start with `onramp:eph:`, so no burner shares it. */
export const CUSTOMER_KEY_LABEL = "onramp:meld:customer:1";

/** The adapter verifies the signature over this prefix, then the challenge bytes. */
const SIGNED_PREFIX = "onramp:customer-key:v1:";

export interface CustomerKey {
  publicKey: Uint8Array;
  signChallenge(challenge: Uint8Array): Uint8Array;
}

export async function deriveCustomerKey(entropy: EntropyPort): Promise<CustomerKey> {
  const encoder = new TextEncoder();
  const { publicKey, sign } = deriveRawKey(
    await entropy.deriveSeed(encoder.encode(CUSTOMER_KEY_LABEL)),
  );
  const prefix = encoder.encode(SIGNED_PREFIX);
  return {
    publicKey,
    signChallenge(challenge) {
      const message = new Uint8Array(prefix.length + challenge.length);
      message.set(prefix);
      message.set(challenge, prefix.length);
      return sign(message);
    },
  };
}
