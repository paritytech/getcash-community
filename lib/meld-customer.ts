// The headless buy client of the live world. The customer key comes from the Host's entropy, and
// its token stays in this module's memory: no storage holds it.

import { deriveCustomerKey } from "@getsome/ephemeral";
import { createHostEntropyPort } from "@getsome/host";
import { createHeadlessClient, customerAdapterFetch, type HeadlessClient } from "@getsome/meld";
import { deriveEntropy } from "@parity/product-sdk-host";
import { adapterFetch } from "./adapter-fetch";
import { hostSafeEntropy } from "./coinage";

let built: HeadlessClient | undefined;

/** Needs a Host and `VITE_MELD_BASE_URL`. */
export function headlessClient(): HeadlessClient {
  built ??= build();
  return built;
}

function build(): HeadlessClient {
  const baseUrl = import.meta.env.VITE_MELD_BASE_URL as string | undefined;
  if (!baseUrl) throw new Error("Headless buy needs VITE_MELD_BASE_URL");
  const entropy = createHostEntropyPort(hostSafeEntropy(deriveEntropy));
  return createHeadlessClient({
    baseUrl,
    fetchImpl: customerAdapterFetch({
      baseUrl,
      fetchImpl: adapterFetch(),
      key: () => deriveCustomerKey(entropy),
    }),
  });
}
