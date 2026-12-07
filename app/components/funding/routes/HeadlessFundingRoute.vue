<script setup lang="ts">
// The headless checkout's screens, for the state the checkout is in. The quote screens and the
// journey after the payment belong to `MeldFundingRoute`.
import { computed } from "vue";
import { meldEnvironment } from "~~/lib/meld-integration";
import type { HeadlessCheckout } from "../../../funding/headless-checkout";
import HeadlessBankScreen from "../headless/HeadlessBankScreen.vue";
import HeadlessBlockedScreen from "../headless/HeadlessBlockedScreen.vue";
import HeadlessCardScreen from "../headless/HeadlessCardScreen.vue";
import HeadlessIdentityScreen from "../headless/HeadlessIdentityScreen.vue";
import HeadlessKycScreen from "../headless/HeadlessKycScreen.vue";
import HeadlessPriceScreen from "../headless/HeadlessPriceScreen.vue";
import HeadlessReviewScreen from "../headless/HeadlessReviewScreen.vue";
import HeadlessSkeleton from "../headless/HeadlessSkeleton.vue";
import HeadlessTermsScreen from "../headless/HeadlessTermsScreen.vue";

const props = defineProps<{
  checkout: HeadlessCheckout;
  method: "card" | "bank";
  /** The provider's name, as the buyer reads it. */
  provider: string;
  /** The CASH amount, as the amount screen shows it. */
  receive: string;
  /** The amount the buyer pays. */
  charge: string;
}>();
const emit = defineEmits<{ leave: [] }>();

// Destructured so the template reads each ref as its value.
const { checkout: state, option, order, kycUrl, kycHidden, charges, busy, error } = props.checkout;
const screen = computed(() => state.value?.screen ?? null);

/** The screens with a call in progress and nothing for the buyer to do. */
const LOADING = new Set(["checking", "kyc", "unusable", "price", "ordering", "tracking"]);
/** A provider's page comes next: the identity check, or the card form after the price check. */
const pageNext = computed(() => {
  const name = screen.value?.name;
  return name === "kyc" || ((name === "price" || name === "ordering") && props.method === "card");
});

function close() {
  props.checkout.close();
  emit("leave");
}
</script>

<template>
  <template v-if="screen !== null">
    <HeadlessIdentityScreen
      v-if="screen.name === 'identity'"
      :fields="screen.fields"
      :busy="busy"
      :error="error"
      @submit="checkout.submitIdentity"
    />
    <HeadlessTermsScreen
      v-else-if="screen.name === 'terms'"
      :provider="provider"
      :documents="screen.documents"
      :fields="screen.fields"
      :busy="busy"
      :error="error"
      @accept="checkout.acceptTerms"
    />
    <HeadlessKycScreen
      v-else-if="screen.name === 'kyc' && kycUrl !== null"
      :url="kycUrl"
      :provider="provider"
      :hidden="kycHidden"
    />
    <HeadlessBlockedScreen
      v-else-if="screen.name === 'blocked'"
      :reason="screen.reason"
      @close="close"
    />
    <HeadlessPriceScreen
      v-else-if="screen.name === 'confirm' && charges !== null"
      :charge="charges.now"
      :previous-charge="charges.before"
      :fiat="option?.fiat ?? ''"
      :receive="receive"
      :method="method"
      @confirm="checkout.confirm"
      @stop="checkout.close()"
    />
    <HeadlessCardScreen
      v-else-if="screen.name === 'card' && order?.surface === 'card'"
      :checkout="order.checkout"
      :environment="meldEnvironment()"
      :ready="screen.ready"
      @event="checkout.dispatch"
    />
    <HeadlessBankScreen
      v-else-if="screen.name === 'bank' && order?.surface === 'bank'"
      :instructions="order.instructions"
      :charge="charge"
      :fiat="option?.fiat ?? ''"
      :expires-at="order.expiresAt"
      @paid="checkout.dispatch({ type: 'bank-paid' })"
      @leave="close"
    />
    <HeadlessReviewScreen v-else-if="screen.name === 'waiting' || kycHidden" :provider="provider" />
    <HeadlessSkeleton v-else-if="LOADING.has(screen.name)" :page="pageNext" />
  </template>
</template>
