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
import HeadlessTermsScreen from "../headless/HeadlessTermsScreen.vue";
import HeadlessWaitScreen from "../headless/HeadlessWaitScreen.vue";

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
const { checkout: state, option, order, kycUrl, charges, busy, error } = props.checkout;
const screen = computed(() => state.value?.screen ?? null);

const WAITS: Readonly<Record<string, { title: string; body?: string }>> = {
  checking: { title: "Checking the next step" },
  kyc: { title: "Opening the identity check" },
  waiting: {
    title: "The provider is checking your details",
    body: "This can take some minutes. You can keep this screen open.",
  },
  price: { title: "Checking the price" },
  ordering: { title: "Starting the payment", body: "Do not close this screen." },
  tracking: { title: "Waiting for the payment" },
};
const wait = computed(() => (screen.value === null ? undefined : WAITS[screen.value.name]));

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
      :busy="busy"
      :error="error"
      @accept="checkout.acceptTerms"
    />
    <HeadlessKycScreen
      v-else-if="screen.name === 'kyc' && kycUrl !== null"
      :url="kycUrl"
      @done="checkout.dispatch({ type: 'submitted' })"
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
    <HeadlessWaitScreen v-else-if="wait" :title="wait.title" :body="wait.body" />
  </template>
</template>
