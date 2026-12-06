<script setup lang="ts">
// The Meld package's first screen: region, the quote it produced, and Continue into the provider
// widget. The method is fixed by the route; the region is the buyer's only choice. A price that
// could not be had takes the whole screen, in the two steps every quote screen shows.
import { computed, onMounted, ref, watch } from "vue";
import { ChevronRight } from "lucide-vue-next";
import { useSessionStore } from "../../../stores/session";
import { isMethodDown, methodMinimum, namedCountry } from "~~/lib/supported";
import { detectCountry } from "../../../composables/useDetectedCountry";
import { fmtFiat, isMoneyAmount } from "../../../utils/money";
import { fiatAmountRejected, fiatOutOfRange } from "../../../funding/out-of-range";
import { sessionFailed } from "../../../funding/session-failure";
import type { FundingRoute } from "../../../funding/selection";
import { asName } from "../../../funding/top-up-projection";
import DetailRows from "../../ui/DetailRows.vue";
import PillButton from "../../ui/PillButton.vue";
import RateErrorScreen from "../../ui/RateErrorScreen.vue";
import RegionRow from "../../ui/RegionRow.vue";
import ScreenFrame from "../../ui/ScreenFrame.vue";
import SkeletonBlock from "../../ui/SkeletonBlock.vue";
import SkeletonRow from "../../ui/SkeletonRow.vue";
import AmountOutOfRange from "../AmountOutOfRange.vue";
import MethodUnavailable from "../MethodUnavailable.vue";
import { devLog } from "~~/lib/log";
import { trackAction } from "~~/lib/telemetry";
import { cashAmount } from "../../../utils/cash";

const props = defineProps<{
  /** Continue emits `continue` and starts no request: the headless checkout places the order. */
  deferStart?: boolean;
  /** Why the buyer is on this screen again. */
  notice?: string | null;
}>();
const session = useSessionStore();
// switchRoute asks the shell to swap to the crypto package when this region does not route the
// method; fees opens the fee-breakdown drill-in, currency the region picker.
const emit = defineEmits<{
  switchRoute: [route: FundingRoute];
  fees: [];
  currency: [];
  changeAmount: [];
  continue: [];
}>();

// The adapter's buyer-facing refusal message, shown under the quote and blocking Continue.
const startError = ref<string | null>(null);

/** The region shown before the buyer picks one; matches the quoter's own default region. */
const DEFAULT_COUNTRY = "US";

// The shown country matches the quoted region.
const selectedCountry = computed(() => session.meldCountry ?? DEFAULT_COUNTRY);
/** The region's own name, as the live catalog writes it; Intl names the ones it did not. */
const countryLabel = computed(() =>
  namedCountry(selectedCountry.value, session.supportedCountries),
);

// Adopts the default region and quotes when none is chosen, then loads the full catalog. A catalog
// failure leaves the fallback list in place. IP-geo over the device locale: the locale is the
// buyer's region setting, not where their card is from (the mispriced-corridor decline this
// ordering exists to avoid). Answered from the cache when the route's own lookup has landed.
onMounted(async () => {
  if (session.meldCountry !== null) return;
  const detected = await detectCountry();
  // Re-checked after the await: the buyer may have picked a region while the lookup ran.
  if (session.meldCountry === null) {
    session.setMeldCountry(detected ?? DEFAULT_COUNTRY);
    requote();
  }
});
// Re-quoting clears a previous refusal.
function requote() {
  startError.value = null;
  void session.fetchMeldQuote();
}
// Out of range: the bound the method takes, in CASH, becomes the amount and is quoted.
function useAmount(cash: string) {
  session.setAmount(cash);
  requote();
}
// So does changing region: the refusal the last one earned is not this one's, and it would
// otherwise keep Continue disabled for a payment that was never refused. The picker lives in the
// route, so the region is watched rather than handed over.
watch(
  () => session.meldCountry,
  () => {
    startError.value = null;
  },
);

const meldMethod = computed(() => (session.method === "bank" ? "bank" : "card"));

// The charged total is the hero; the toolbar already names the method, so no Via row.
const heroAmount = computed(() => {
  const q = session.quoted;
  return q ? fmtFiat(q.send, q.symbol) : null;
});
// The caption states the charge is fee-inclusive and is itself the way into the breakdown, so the
// quote no longer spends a row on a fee it has already accounted for.
const heroCaption = computed(() =>
  session.method === "bank"
    ? "Will be charged to the bank account inc. fees"
    : "Will be charged to the card inc. fees",
);

/**
 * How long this rail takes to land. This screen serves both Meld methods and, with the Via row
 * gone, this row is the only timing statement on it: a bank transfer must not inherit the card's
 * "a few minutes". Matches the selector's own word on the bank route.
 */
const arrivesText = computed(() =>
  session.method === "bank" ? "1-2 business days" : "A few minutes",
);

/** The caption drills in only when the fee is a number the breakdown can actually split. */
const canOpenFees = computed(() => {
  const q = session.quoted;
  return !!q?.fee && isMoneyAmount(q.fee);
});

const quoteRows = computed(() => {
  const q = session.quoted;
  if (!q) return [];
  // What the money buys leads; when it lands follows. Provider and region are settings rather
  // than terms, and the picker above already names the region.
  return [
    { label: "You’ll receive", value: cashAmount(session.amountHuman) },
    { label: "Arrives", value: arrivesText.value },
  ];
});

const starting = ref(false);
const canContinue = computed(
  () =>
    !session.loading &&
    !session.quoteError &&
    !session.meldMethodUnavailable &&
    !session.quoteAmountRejected &&
    !!session.quoted &&
    !starting.value &&
    // A refusal blocks Continue until a fresh quote clears it.
    startError.value === null,
);
async function next() {
  if (!canContinue.value) return;
  trackAction("card.pay");
  if (props.deferStart) return emit("continue");
  starting.value = true;
  startError.value = null;
  try {
    await session.start();
  } catch (e) {
    devLog("meld", "could not start the payment", e, "warn");
    startError.value = sessionFailed(e, {
      side: "buy",
      method: meldMethod.value,
      country: countryLabel.value,
      provider: session.quoted?.provider,
    });
    starting.value = false;
  }
}
</script>

<template>
  <MethodUnavailable
    v-if="session.meldMethodUnavailable"
    direction="top-up"
    :method="meldMethod"
    :amount="session.amountHuman"
    :country="selectedCountry"
    :country-name="countryLabel"
    :minimum="methodMinimum(session.meldCorridor, meldMethod)"
    :temporarily="isMethodDown(session.meldCorridor, meldMethod)"
    :refused-by="session.meldExcluded.map(asName)"
    @region="emit('currency')"
    @use-crypto="emit('switchRoute', 'crypto')"
  />
  <AmountOutOfRange
    v-else-if="session.quoteOutOfRange !== null && !session.loading"
    :amount="session.amountHuman"
    :words="fiatOutOfRange(session.quoteOutOfRange, meldMethod, countryLabel)"
    :region="{ label: 'Payment country', value: countryLabel, country: selectedCountry }"
    @region="emit('currency')"
    @change-amount="emit('changeAmount')"
    @use-amount="useAmount"
  />
  <AmountOutOfRange
    v-else-if="session.quoteAmountRejected && !session.loading"
    :amount="session.amountHuman"
    :words="fiatAmountRejected(meldMethod, countryLabel)"
    :region="{ label: 'Payment country', value: countryLabel, country: selectedCountry }"
    @region="emit('currency')"
    @change-amount="emit('changeAmount')"
  />
  <RateErrorScreen
    v-else-if="session.quoteError !== null && !session.loading"
    :failures="session.quoteFailures"
    @retry="requote"
    @change-country="emit('currency')"
    @use-crypto="emit('switchRoute', 'crypto')"
  />
  <ScreenFrame v-else>
    <!-- The hero: the total the card will be charged. The toolbar already names the method. -->
    <div class="flex flex-col items-center text-center">
      <template v-if="heroAmount">
        <p class="text-display-xl text-fg-primary">{{ heroAmount }}</p>
        <button
          v-if="canOpenFees"
          type="button"
          class="flex items-center gap-2 text-paragraph-l text-fg-secondary"
          @click="emit('fees')"
        >
          {{ heroCaption }}
          <ChevronRight class="size-4" aria-hidden="true" />
        </button>
        <p v-else class="text-paragraph-l text-fg-secondary">{{ heroCaption }}</p>
      </template>
      <template v-else>
        <SkeletonBlock class="h-16 w-44" />
        <SkeletonBlock class="mt-3 h-5 w-28" />
      </template>
    </div>

    <!-- The region the card is registered in leads the terms. -->
    <div class="mt-6 flex flex-col gap-4">
      <!-- Undecided until geo or the locale fallback answers (onMounted): a skeleton, not a
           default the buyer could mistake for a decision. -->
      <SkeletonRow v-if="session.meldCountry === null" value-width="w-1/4" />
      <RegionRow
        v-else
        label="Payment country"
        :value="countryLabel"
        :country="selectedCountry"
        @open="emit('currency')"
      />

      <!-- The quote's own rows, bare on the surface. -->
      <div v-if="session.loading || !session.quoted" class="flex flex-col gap-4">
        <SkeletonRow v-for="n in 2" :key="n" />
      </div>
      <DetailRows v-else :rows="quoteRows" />
    </div>

    <p v-if="notice" class="mt-4 text-body-m text-fg-secondary" role="status">{{ notice }}</p>
    <p v-if="startError" class="mt-4 text-body-m text-fg-error">{{ startError }}</p>

    <template #actions>
      <PillButton class="w-full" :disabled="!canContinue" @click="next">
        {{ starting ? "Starting…" : "Continue" }}
      </PillButton>
      <PoweredBy provider="Meld" />
    </template>
  </ScreenFrame>
</template>
