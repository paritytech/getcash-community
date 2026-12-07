<script setup lang="ts">
// Meld route for card and bank. Card picks the region, sees the quote, then pays inside the
// provider's widget. Bank prices the transfer first and opens its request on Continue, then shows
// the provider's details for the buyer to pay from their own banking app. Both hand off to the
// journey once the payment is approved, asserted, or fails.
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import { isHeadlessBuy } from "~~/lib/meld-integration";
import { corridorOptions, type CountryOption } from "~~/lib/supported";
import { detectCountry, useDetectedCountry } from "../../../composables/useDetectedCountry";
import { useHeadlessCheckout } from "../../../composables/useHeadlessCheckout";
import { useMeldHandoff } from "../../../composables/useMeldHandoff";
import { useScreen } from "../../../composables/useScreen";
import { useStateDirector } from "../../../composables/useStateDirector";
import { useVisibilityReconcile } from "../../../composables/useVisibilityReconcile";
import { fundingSelectorConfig } from "../../../funding/config";
import { isDemoBuild } from "../../../utils/demo";
import { isMoneyAmount } from "../../../utils/money";
import type { FundingPackageEmits } from "../../../funding/handoff";
import type { FundingSelection } from "../../../funding/selection";
import { asName } from "../../../funding/top-up-projection";
import { useFlowStore } from "../../../stores/flow";
import { useRequestsStore } from "../../../stores/requests";
import { useSessionStore } from "../../../stores/session";
import { useJourneyQuote } from "../../../composables/useJourneyQuote";
import CurrencySelectScreen from "./CurrencySelectScreen.vue";
import HeadlessFundingRoute from "./HeadlessFundingRoute.vue";
import MeldBankTransferScreen from "./MeldBankTransferScreen.vue";
import MeldFeeDetailsScreen from "./MeldFeeDetailsScreen.vue";
import MeldPayScreen from "./MeldPayScreen.vue";
import MeldPaySheet from "./MeldPaySheet.vue";
import ScreenFrame from "../../ui/ScreenFrame.vue";
import ScreenShell from "../../ui/ScreenShell.vue";
import WidgetCancel from "../../ui/WidgetCancel.vue";

const props = defineProps<{ selection: FundingSelection }>();
const emit = defineEmits<FundingPackageEmits>();

// No row to fall back on here: the pay flow always has its own live quote.
const { quote, cashAmount } = useJourneyQuote(() => null);

const route = props.selection.route;
if (route !== "card" && route !== "bank") {
  throw new Error(`Meld cannot handle the ${route} route`);
}
const isBank = route === "bank";

const session = useSessionStore();
const requests = useRequestsStore();
const flow = useFlowStore();
useVisibilityReconcile();
useStateDirector();
const { handedOff } = useMeldHandoff(emit);
/** A headless build pays inside the app: the checkout takes the place of the provider's widget. */
const checkout = isHeadlessBuy() ? useHeadlessCheckout(() => emit("back")) : null;
const checkoutScreen = computed(() => checkout?.checkout.value?.screen ?? null);

// "Top up via card" / "Top up via bank": the toolbar names the whole action, since the
// screen below it no longer spells out the provider or the method.
const title = computed(() => {
  const label = fundingSelectorConfig.routes.find(({ id }) => id === route)?.label ?? route;
  return `Top up via ${label.toLowerCase()}`;
});
/** The fee-breakdown drill-in over the pay screen. Back (toolbar or bottom button) returns to it. */
const showingFees = ref(false);
/** The region drill-in: which country the payment is made from, and so which currency it charges. */
const showingCurrency = ref(false);
/** The bank route's two steps: the priced summary, then the provider's transfer details. */
const bankStep = ref<"summary" | "details">("summary");
// A cleared quote (re-quote, region change) leaves nothing to break down.
watch(
  () => session.quoted,
  (q) => {
    if (q) return;
    showingFees.value = false;
    // Re-quoting (a region change) prices a different transfer: the details behind it are gone,
    // so the step goes back to where that decision is made.
    bankStep.value = "summary";
  },
);
// Demo deck: a scene can ask for a drill-in, which the route owns and a scene cannot otherwise
// reach. Inert everywhere else.
if (isDemoBuild()) {
  watch(
    () => flow.previewDrillIn,
    (want) => {
      showingCurrency.value = want === "currency";
      showingFees.value = want === "fees";
    },
    { immediate: true },
  );
}

function goBack() {
  if (checkoutScreen.value !== null) checkout?.leave();
  else if (showingCurrency.value) showingCurrency.value = false;
  else if (showingFees.value) showingFees.value = false;
  // Back off the details is back to the summary; the request it opened stays, and Continue
  // returns to it rather than opening a second one.
  else if (bankStep.value === "details") bankStep.value = "summary";
  else emit("back");
}
/** The widget stage, card only: a request exists and the payment is still to be made. */
const paying = computed(() => !isBank && checkout === null && flow.screen === "journey");
useScreen(() => {
  if (session.resuming) return null;
  if (showingCurrency.value) return "region";
  if (showingFees.value) return "fees";
  if (paying.value) return "top-up.card.widget";
  return isBank ? "top-up.bank" : "top-up.card";
});
// The widget supersedes the drill-in (its template branch wins). Without this, a flow that moves
// on while the fee screen is up leaves the flag set, and the next Back tap is silently spent
// clearing it instead of leaving.
watch(paying, (now) => {
  if (!now) return;
  showingFees.value = false;
  showingCurrency.value = false;
});
/** Cancel is offered only while nothing can have been paid. Card only: the bank screen has no
 *  cancel, so a transfer the buyer walks away from is left to the provider to expire. Once the
 *  provider has filed a transaction neither this app nor the adapter will call it off, so the
 *  button would only lead to a refusal. */
const canCancel = computed(
  () =>
    paying.value &&
    !requests.meldSubmitted &&
    !requests.fundsSeen &&
    !requests.claiming &&
    !requests.railSeen,
);

/** Performs the cancel. One that went through leaves for the selector; a declined one stays put. */
async function cancelTopUp() {
  if (await session.cancelTopUp()) emit("back");
}

/** The region the quote is priced in; matches what the picker shows as committed. */
const selectedCountry = computed(() => session.meldCountry ?? "DE");

/**
 * What this purchase costs, for the regions priced in the same currency.
 *
 * A corridor's minimum is written in its own fiat, and nothing here holds a rate to cross from one
 * to another: only a region charging what the quote charges can be told to be out of reach. The
 * rest stay pickable, and a region that then refuses the quote says so on the screen below.
 */
const quotedFloor = computed(() => {
  const q = session.quoted;
  return q && isMoneyAmount(q.send) ? { fiat: q.symbol, amount: q.send } : null;
});

/**
 * The rows the drill-in lists: every region the catalog names, each carrying what it charges and
 * greyed where this rail cannot take this purchase from it.
 *
 * Bank offers every Meld BANK_TRANSFER method, but only SEPA and Faster Payments have been paid end
 * to end; the transfer screen's copy assumes a push transfer. Others (ACH, iDEAL, Interac, PayID…)
 * are kept for now: disable any that misbehaves.
 */
const pickerCountries = computed<CountryOption[] | null>(() =>
  corridorOptions(
    session.supportedCountries ?? [],
    session.corridorByCountry,
    isBank ? "bank" : "card",
    quotedFloor.value,
  ),
);

// IP-geo first, the device locale otherwise; live, so a late geo answer updates the pin in place.
const detected = useDetectedCountry();

/** The buyer's detected region. The picker judges for itself whether this route can be paid from
 *  it: it pins the region only while it is pickable. */
const detectedCountry = computed(() => detected.value);

/**
 * Commits a new region. A request already open for the old one is withdrawn first: its pay page
 * charges in the old currency, and leaving it served would let it be paid against a top-up the
 * buyer has moved on from. A refused cancel (a payment already on its way) keeps the old region,
 * and the store's notice says why.
 */
async function pickCurrency(country: string) {
  if (country === session.meldCountry) {
    showingCurrency.value = false;
    return;
  }
  if (requests.phase !== null && !(await session.cancelTopUp())) return;
  session.setMeldCountry(country);
  showingCurrency.value = false;
  // The bank screen opens the new request as soon as this quote lands.
  void session.fetchMeldQuote();
}

/**
 * Demo Skip: play the payment through from the start — the buyer leaving the widget, the provider
 * seeing the transaction, then settling it — so the timeline runs its whole length. The store
 * sends the deposit by faucet on the press and plays the provider's steps once it is out, or has
 * the mock harness drop it at the end.
 */
function onSkip() {
  session.simulateMeldPayment();
}

onMounted(async () => {
  flow.startOver();
  session.setMethod(route);
  session.setAmount(props.selection.amount);
  // The catalog belongs to the route, not to one of its screens: the picker is the route's, and
  // both rails read the same corridors for what a region charges and whether it routes at all.
  // Usually already read at boot (see the meld-assets plugin); a read that came back empty is
  // asked again here.
  void session.loadSupportedCatalog();
  void import("~~/lib/host-chain").then((hostChain) => hostChain.prewarmChains());
  // The bank route starts from the buyer's own region, UNfiltered: a detected region with no
  // transfer rail is still the truth about the buyer, and the pay screen says so ("isn't
  // supported... change payment country") rather than silently quoting a SEPA default. The geo
  // answer is awaited (bounded, lib/geo.ts) — committed synchronously, the locale always outran
  // it and the detection never showed. The picker still offers only rail-capable regions.
  if (isBank && session.meldCountry === null) {
    const country = await detectCountry();
    if (session.meldCountry === null) session.setMeldCountry(country ?? "DE");
  }
  void session.fetchMeldQuote();
});
onUnmounted(() => {
  // After a handoff only this package's entry state is reset.
  if (handedOff()) flow.resetEntry();
  else flow.startOver();
});
</script>

<template>
  <!-- No title and no screen padding while the card widget is up; the back control stays. -->
  <ScreenShell
    :title="paying ? '' : showingCurrency ? 'Choose payment country' : showingFees ? 'Fees' : title"
    :back="!requests.claiming && !session.resuming && !session.cancelling"
    :edge="paying || (checkoutScreen?.name === 'kyc' && !checkout?.kycHidden.value)"
    @back="goBack"
  >
    <template
      v-if="
        (paying || isBank) &&
        isDemoBuild() &&
        !requests.claiming &&
        (session.canSkipDeposit || session.faucetState !== 'idle')
      "
      #trailing
    >
      <!-- Skip hides once tapped; a spinner takes its place until the deposit is seen. -->
      <button
        v-if="session.canSkipDeposit"
        type="button"
        class="rounded-medium px-4 py-3 text-label-l font-normal text-fg-primary transition-colors hover:bg-action-tertiary-hover"
        @click="onSkip"
      >
        Skip
      </button>
      <span
        v-else
        class="mx-4 my-3 inline-block size-6 animate-spin rounded-full border-[3px] border-stroke-primary border-t-fg-primary"
      />
    </template>

    <div v-if="session.resuming" class="flex flex-col items-center gap-4 pt-16">
      <span
        class="inline-block size-8 animate-spin rounded-full border-[3px] border-stroke-primary border-t-fg-primary"
      />
      <p class="text-body-m text-fg-secondary">Opening your top-up…</p>
    </div>
    <HeadlessFundingRoute
      v-else-if="checkout !== null && checkoutScreen !== null"
      :checkout="checkout"
      :method="route"
      :provider="asName(session.quoted?.provider ?? '')"
      :receive="session.amountHuman"
      :charge="session.quoted?.send ?? ''"
      @leave="emit('back')"
    />
    <!-- Bank: both steps in one component, with the drill-ins laid over them. It stays mounted
           behind them — re-creating it would reload the provider's details page. -->
    <template v-else-if="isBank">
      <MeldFeeDetailsScreen
        v-if="showingFees"
        :quote="quote"
        :cash-amount="cashAmount"
        @back="showingFees = false"
      />
      <CurrencySelectScreen
        v-else-if="showingCurrency"
        :options="pickerCountries"
        :loading="session.catalogLoading"
        :model-value="selectedCountry"
        :detected="detectedCountry"
        :busy="session.cancelling"
        :notice="session.cancelNotice"
        @pick="pickCurrency"
        @retry="session.loadSupportedCatalog()"
      />
      <MeldBankTransferScreen
        v-show="!showingFees && !showingCurrency"
        :country="selectedCountry"
        :step="bankStep"
        @fees="showingFees = true"
        @currency="showingCurrency = true"
        :defer-start="checkout !== null"
        :notice="checkout?.notice.value"
        @continue="checkout ? checkout.begin() : (bankStep = 'details')"
        @leave="emit('back')"
        @switch-route="emit('switchRoute', $event)"
        @change-amount="emit('changeAmount')"
      />
    </template>
    <ScreenFrame v-else-if="paying">
      <MeldPaySheet :pay-url="session.meldPayUrl" />
      <template v-if="canCancel || session.cancelNotice" #actions>
        <WidgetCancel
          :offered="canCancel"
          :cancelling="session.cancelling"
          :ready="session.cancelReady"
          :notice="session.cancelNotice"
          @cancel="cancelTopUp"
        />
      </template>
    </ScreenFrame>
    <MeldFeeDetailsScreen
      v-else-if="showingFees"
      :quote="quote"
      :cash-amount="cashAmount"
      @back="showingFees = false"
    />
    <CurrencySelectScreen
      v-else-if="showingCurrency"
      :options="pickerCountries"
      :loading="session.catalogLoading"
      :model-value="selectedCountry"
      :detected="detectedCountry"
      :busy="session.cancelling"
      :notice="session.cancelNotice"
      placeholder="Search for a country"
      @pick="pickCurrency"
      @retry="session.loadSupportedCatalog()"
    />
    <MeldPayScreen
      v-else
      :defer-start="checkout !== null"
      :notice="checkout?.notice.value"
      @continue="checkout?.begin()"
      @fees="showingFees = true"
      @currency="showingCurrency = true"
      @switch-route="emit('switchRoute', $event)"
      @change-amount="emit('changeAmount')"
    />
  </ScreenShell>
</template>
