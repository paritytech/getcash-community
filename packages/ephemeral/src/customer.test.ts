import { verify } from "@scure/sr25519";
import { describe, expect, it } from "vitest";
import type { EntropyPort } from "@getsome/core";
import { CUSTOMER_KEY_LABEL, deriveCustomerKey } from "./customer";
import { createEphemeral } from "./ephemeral";

const encode = (text: string) => new TextEncoder().encode(text);
const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

/** A port whose seed is the label itself, padded to 32 bytes. */
function labelPort(): EntropyPort & { labels: string[] } {
  const labels: string[] = [];
  return {
    deterministic: true,
    labels,
    async deriveSeed(label) {
      labels.push(new TextDecoder().decode(label));
      const seed = new Uint8Array(32);
      seed.set(label.subarray(0, 32));
      return seed;
    },
  };
}

describe("deriveCustomerKey", () => {
  it("derives a fixed key from the customer label", async () => {
    const port = labelPort();
    const key = await deriveCustomerKey(port);

    expect(port.labels).toEqual(["onramp:meld:customer:1"]);
    // Checked against @polkadot/util-crypto, the library the adapter verifies with.
    expect(hex(key.publicKey)).toBe(
      "52c5ede488569fba14f21248ddae6ed0f5febfd06e34e62ab363a937ce3d0b67",
    );
  });

  it("uses a label the host takes as it is, and no burner label", () => {
    expect(encode(CUSTOMER_KEY_LABEL).length).toBeLessThanOrEqual(32);
    expect(CUSTOMER_KEY_LABEL.startsWith("onramp:eph:")).toBe(false);
  });

  it("is not the key of a burner", async () => {
    const port = labelPort();
    const burner = await createEphemeral(port, encode("onramp:eph:meld:1"));
    expect((await deriveCustomerKey(port)).publicKey).not.toEqual(burner.keypair.publicKey);
  });

  it("signs the prefix and the challenge, and nothing shorter", async () => {
    const { publicKey, signChallenge } = await deriveCustomerKey(labelPort());
    const challenge = new Uint8Array([1, 2, 3, 4]);
    const signature = signChallenge(challenge);

    const signed = new Uint8Array([...encode("onramp:customer-key:v1:"), ...challenge]);
    expect(verify(signed, signature, publicKey)).toBe(true);
    expect(verify(challenge, signature, publicKey)).toBe(false);
  });

  it("refuses a seed that is not 32 bytes", async () => {
    const short: EntropyPort = { deterministic: true, deriveSeed: async () => new Uint8Array(16) };
    await expect(deriveCustomerKey(short)).rejects.toThrow(/exactly 32 bytes, got 16/);
  });
});
