<script setup lang="ts">
// The seller's KYC. The provider's page, where they verify themselves and name the account to be
// paid out to, is open outside the app; this waits under it while the route reads the sale, which
// moves on once the provider names where the funds go.
import { computed } from "vue";
import type { ProviderPageFailure } from "~~/lib/provider-page";
import type { MeldSale } from "../../funding/requests/model";
import { asName } from "../../funding/top-up-projection";
import { cashAmount } from "../../utils/cash";
import { fmtFiat } from "../../utils/money";
import ProviderPageScreen from "../screens/ProviderPageScreen.vue";

const props = defineProps<{
  sale: MeldSale;
  /** The CASH being sold. */
  amount: string;
  opening: boolean;
  failure: ProviderPageFailure | null;
  cancellable: boolean;
  notice: string | null;
}>();
const emit = defineEmits<{ open: []; cancel: [] }>();

const words = computed(() => {
  const { serviceProvider, returnedAt } = props.sale;
  const provider = serviceProvider ? asName(serviceProvider) : undefined;
  const named = provider ?? "the provider";
  return {
    heading: provider ? `Verify on ${provider}` : "Verify your withdrawal",
    status: returnedAt === undefined ? `Waiting for ${named}` : `Checking with ${named}`,
    openLabel: provider ? `Open ${provider}` : "Open the page",
    pageName: provider ?? "the page",
  };
});
const terms = computed(
  () =>
    `${cashAmount(props.amount)} for about ${fmtFiat(props.sale.quotedPayout, props.sale.fiat)}`,
);
</script>

<template>
  <ProviderPageScreen
    :heading="words.heading"
    :terms="terms"
    :status="words.status"
    hint="Verified already? We’ll take it from here."
    :open-label="words.openLabel"
    :page-name="words.pageName"
    can-open
    :opening="opening"
    :failure="failure"
    cancel-label="Cancel withdrawal"
    :cancellable="cancellable"
    :notice="notice"
    @open="emit('open')"
    @cancel="emit('cancel')"
  />
</template>
