// The headless checkout of the Meld route, over the session store and the live headless client.

import { onUnmounted } from "vue";
import { createHeadlessCheckout, type HeadlessCheckout } from "../funding/headless-checkout";
import { useSessionStore } from "../stores/session";
import { headlessClient } from "~~/lib/meld-customer";

/** `left` runs when the buyer leaves a request that stays open. */
export function useHeadlessCheckout(left: () => void): HeadlessCheckout {
  const session = useSessionStore();
  const checkout = createHeadlessCheckout({
    api: {
      saveCustomer: (profile) => headlessClient().saveCustomer(profile),
      getReadiness: (option) => headlessClient().getReadiness(option),
      acceptTerms: (provider, codes) => headlessClient().acceptTerms(provider, codes),
      startKyc: (provider) => headlessClient().startKyc(provider),
    },
    quote() {
      const option = session.meldOption;
      const charge = session.quoted?.send;
      return option === null || charge === undefined ? null : { option, charge };
    },
    requote: () => session.fetchMeldQuote(),
    async order() {
      await session.start();
      session.pollMeldStatus();
      const order = session.meldOrder;
      if (order === null) throw new Error("The request started with no headless order");
      return order;
    },
    exclude: (provider) => session.excludeMeldProvider(provider),
    skipBurner: () => session.skipMeldBurner(),
    cancel: () => session.cancelTopUp(),
    markPaid: () => session.markMeldSubmitted(),
    left,
  });
  onUnmounted(() => checkout.close());
  return checkout;
}
