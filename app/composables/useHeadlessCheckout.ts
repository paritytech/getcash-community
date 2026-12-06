// The headless checkout of the Meld route, over the session store and the live headless client.

import { onUnmounted, watch } from "vue";
import { createHeadlessCheckout, type HeadlessCheckout } from "../funding/headless-checkout";
import { useRequestsStore } from "../stores/requests";
import { useSessionStore } from "../stores/session";
import { headlessClient } from "~~/lib/meld-customer";
import { requestDomains, screenDomains } from "~~/lib/meld-domains";
import { meldEnvironment } from "~~/lib/meld-integration";
import { cardFormOrigins } from "~~/lib/meld-sdk";

/** `left` runs when the buyer leaves a request that stays open. */
export function useHeadlessCheckout(left: () => void): HeadlessCheckout {
  const session = useSessionStore();
  const requests = useRequestsStore();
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
    resume: () => session.resumeMeldOrder(),
    async permit(target) {
      if ("page" in target) return requestDomains("kyc", screenDomains([target.page]));
      // A bank transfer opens no provider page.
      if (session.method !== "card") return true;
      const origins = await cardFormOrigins(target.form, meldEnvironment());
      return requestDomains("card", screenDomains(origins));
    },
    exclude: (provider) => session.excludeMeldProvider(provider),
    skipBurner: () => session.skipMeldBurner(),
    cancel: () => session.cancelTopUp(),
    markPaid: () => session.markMeldSubmitted(),
    left,
  });
  // The provider saw a transfer: the bank details go, so the buyer does not send a second one.
  watch(
    () => requests.railSeen,
    (seen) => {
      if (seen && checkout.order.value?.surface === "bank") {
        checkout.dispatch({ type: "funding", status: "transaction_seen" });
      }
    },
  );
  onUnmounted(() => checkout.close());
  return checkout;
}
