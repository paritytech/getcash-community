<script setup lang="ts">
// A Meld top-up's payment stage. The provider's page is open outside the app; this waits under it
// and polls the Meld status until the payment is the provider's to report.
import { computed, watch } from "vue";
import type { QuoteView } from "../../../funding/quote-rows";
import { providerNameOf } from "../../../funding/top-up-projection";
import { useRequestsStore } from "../../../stores/requests";
import { useSessionStore } from "../../../stores/session";
import { cashAmount as cashText } from "../../../utils/cash";
import { fmtFiat, isMoneyAmount } from "../../../utils/money";
import ProviderPageScreen from "../../screens/ProviderPageScreen.vue";
import MeldPaymentOutcome from "./MeldPaymentOutcome.vue";

const props = defineProps<{
  /** A card is paid on the page; a bank transfer is paid from the details the page shows. */
  method: "card" | "bank";
  quote: QuoteView | null;
  cashAmount: string;
  cancellable: boolean;
}>();
const emit = defineEmits<{ cancel: [] }>();

const session = useSessionStore();
const requests = useRequestsStore();

const words = computed(() => {
  const record = requests.foregroundRecord;
  const provider = record === null ? undefined : providerNameOf(record);
  const checking = provider ? `Checking with ${provider}` : undefined;
  if (props.method === "bank") {
    return {
      heading: "Your transfer details",
      watching: "Watching for your transfer",
      checking: checking ?? "Checking your transfer",
      hint: "Sent it already? It’ll show up here on its own.",
      openLabel: "Open transfer details",
      pageName: "the transfer details",
    };
  }
  return {
    heading: provider ? `Finish on ${provider}` : "Finish your payment",
    watching: "Watching for your payment",
    checking: checking ?? "Checking your payment",
    hint: "Paid already? It’ll show up here on its own.",
    openLabel: provider ? `Open ${provider}` : "Open payment page",
    pageName: provider ?? "the payment page",
  };
});
const status = computed(() => {
  if (!session.meldPayUrl) return "Preparing secure payment…";
  return requests.meldReturned ? words.value.checking : words.value.watching;
});
const terms = computed(() => {
  const cash = cashText(props.cashAmount);
  const charge = props.quote;
  if (charge === null || !isMoneyAmount(charge.amount)) return cash;
  const exchange = `${fmtFiat(charge.amount, charge.symbol)} for ${cash}`;
  return props.method === "bank" ? `Send ${exchange}` : exchange;
});

// The bank's stage is up while its request is still being opened.
watch(
  () => requests.phase !== null,
  (open) => {
    if (open) session.pollMeldStatus();
  },
  { immediate: true },
);
</script>

<template>
  <MeldPaymentOutcome>
    <ProviderPageScreen
      :heading="words.heading"
      :terms="terms"
      :status="status"
      :hint="words.hint"
      :open-label="words.openLabel"
      :page-name="words.pageName"
      :can-open="!!session.meldPayUrl"
      :opening="session.meldPayPageOpening"
      :failure="session.meldPayPageFailure"
      cancel-label="Cancel top-up"
      :cancellable="cancellable"
      :notice="session.cancelNotice"
      @open="session.openMeldPayPage()"
      @cancel="emit('cancel')"
    />
  </MeldPaymentOutcome>
</template>
