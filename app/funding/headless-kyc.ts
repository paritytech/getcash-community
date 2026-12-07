// The identity page of the headless checkout: its URL, and whether the review screen hides it.
// The URL is for one buyer: it stays in memory and is dropped when the step changes.

import { ref, shallowRef } from "vue";
import type { KycStart } from "@getsome/meld";

/** A hidden page that leaves its step open for this long is shown: the buyer can have to act on it. */
export const KYC_HIDDEN_MS = 20_000;

export interface KycPagePorts {
  start(provider: string): Promise<KycStart>;
  /** False when the Host gives no permission for the page's domains. */
  permit(url: string): Promise<boolean>;
  wait(ms: number): Promise<void>;
}

/** `stale`: the step changed during the call. `none`: there is no page to show. */
export type KycOpening = "page" | "none" | "denied" | "stale";

export function createKycPage(ports: KycPagePorts) {
  const url = shallowRef<string | null>(null);
  /** The page only adds data a provider misses: it loads under the review screen. */
  const hidden = ref(false);
  let opening = 0;

  function reset(): void {
    opening += 1;
    url.value = null;
    hidden.value = false;
  }

  async function open(provider: string, hide: boolean): Promise<KycOpening> {
    reset();
    const id = opening;
    hidden.value = hide;
    const start = await ports.start(provider);
    if (id !== opening) return "stale";
    if (start.outcome !== "page") return "none";
    const allowed = await ports.permit(start.url);
    if (id !== opening) return "stale";
    if (!allowed) return "denied";
    url.value = start.url;
    if (hide) {
      void ports.wait(KYC_HIDDEN_MS).then(() => {
        if (id === opening) hidden.value = false;
      });
    }
    return "page";
  }

  return { url, hidden, open, reset };
}
