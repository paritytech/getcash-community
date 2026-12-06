<script setup lang="ts">
// The provider's card form. The checkout holds a payment credential: it goes to Meld's SDK only.
import { onBeforeUnmount, onMounted, ref, toRaw } from "vue";
import { layOutCardFields, repaintCardFields } from "~~/lib/banxa-card-form";
import { openCardForm, type CardFormEvent } from "~~/lib/meld-sdk";
import { useThemeChange } from "@/composables/useThemeChange";
import ScreenFrame from "../../ui/ScreenFrame.vue";

const props = defineProps<{
  checkout: Readonly<Record<string, unknown>>;
  environment: "sandbox" | "production";
  ready: boolean;
}>();
const emit = defineEmits<{ event: [event: CardFormEvent] }>();

const host = ref<HTMLElement | null>(null);
let close: (() => void) | undefined;

onMounted(() => {
  const element = host.value;
  if (element === null) return;
  close = openCardForm({
    checkout: toRaw(props.checkout),
    host: element,
    environment: props.environment,
    emit: (event) => {
      if (event.type === "card-ready") layOutCardFields(element);
      emit("event", event);
    },
  });
});
onBeforeUnmount(() => close?.());

useThemeChange(() => {
  if (host.value !== null) repaintCardFields(host.value);
});
</script>

<template>
  <ScreenFrame>
    <!-- The side padding is room for the ring of a field: the scroll box cuts what leaves it. -->
    <div class="relative -mx-0.5 flex min-h-0 flex-1 flex-col overflow-y-auto px-0.5">
      <div ref="host" class="card-form min-h-0 flex-1" />
      <div
        v-if="!ready"
        class="absolute inset-x-0.5 inset-y-0 animate-pulse rounded-container bg-action-disabled"
        aria-hidden="true"
      />
    </div>
    <p class="mt-4 shrink-0 text-center text-body-s text-fg-secondary">
      The provider takes the card details. This app does not see them.
    </p>
  </ScreenFrame>
</template>

<style scoped>
/* The form reads its look from these variables only: they cross the provider's shadow roots.
 * Each follows the theme, as the tokens do. */
.card-form {
  --primer-color-brand: var(--bg-action-primary);
  --primer-color-focus: var(--fg-secondary);
  --primer-color-loader: var(--fg-secondary);

  --primer-color-text-primary: var(--fg-primary);
  --primer-color-text-secondary: var(--fg-secondary);
  --primer-color-text-placeholder: var(--fg-tertiary);
  --primer-color-text-disabled: var(--fg-disabled);
  --primer-color-text-negative: var(--fg-error);
  --primer-color-icon-primary: var(--fg-primary);
  --primer-color-icon-negative: var(--fg-error);
  --primer-color-icon-positive: var(--fg-success);

  /* The button writes its label in the field colour. */
  --primer-color-background-outlined-default: var(--bg-surface-container);
  --primer-color-background-outlined-hover: var(--bg-surface-container);
  --primer-color-background-outlined-active: var(--bg-surface-container);
  --primer-color-background-outlined-error: var(--bg-surface-container);
  --primer-color-background-outlined-disabled: var(--bg-action-disabled);
  --primer-color-background-outlined-loading: var(--bg-action-disabled);
  --primer-color-background-transparent-default: transparent;
  --primer-color-background-transparent-hover: var(--bg-action-tertiary);
  --primer-color-background-transparent-active: var(--bg-action-tertiary);
  --primer-color-background-transparent-focus: var(--bg-action-tertiary);

  --primer-color-border-outlined-default: transparent;
  --primer-color-border-outlined-hover: transparent;
  --primer-color-border-outlined-active: transparent;
  --primer-color-border-outlined-disabled: transparent;
  --primer-color-border-outlined-focus: var(--primer-color-focus);
  --primer-color-border-outlined-error: var(--stroke-error);
  --primer-color-border-transparent-default: transparent;
  --primer-color-border-transparent-hover: transparent;
  --primer-color-border-transparent-active: transparent;
  --primer-color-border-transparent-disabled: transparent;
  --primer-color-border-transparent-focus: var(--primer-color-focus);

  --primer-color-gray-000: var(--bg-surface-container);
  --primer-color-gray-100: var(--bg-action-tertiary);
  --primer-color-gray-300: var(--stroke-tertiary);
  --primer-color-gray-500: var(--fg-tertiary);
  --primer-color-gray-600: var(--fg-secondary);
  --primer-color-gray-900: var(--fg-primary);
  --primer-color-red-100: var(--bg-action-error);
  --primer-color-red-500: var(--stroke-error);
  --primer-color-red-900: var(--bg-status-error-hover);

  /* A field is 48px high: one text line and the padding. The button is a pill of that height. */
  --primer-width-default: 0;
  --primer-width-focus: 2;
  --primer-width-error: 2;
  --primer-radius-xsmall: var(--scale-radius-extra-tiny);
  --primer-radius-base: var(--scale-radius-tiny);
  --primer-radius-small: var(--radius-medium);
  --primer-radius-medium: var(--scale-radius-large);
  --primer-space-xxsmall: var(--scale-space-extra-tiny);
  --primer-space-xsmall: var(--scale-space-small);
  --primer-space-small: var(--scale-space-small);
  --primer-space-medium: var(--scale-space-extra-medium);
  --primer-space-large: var(--scale-space-medium-increased);
  --primer-space-xlarge: var(--scale-space-large);
  --primer-size-small: 16px;
  --primer-size-medium: 20px;
  --primer-size-xlarge: 32px;
  --primer-size-xxxlarge: 56px;
  --primer-animation-duration: 200ms;
  --primer-animation-easing: ease;

  --primer-typography-title-large-font: var(--font-sans);
  --primer-typography-title-large-size: var(--scale-font-size-16);
  --primer-typography-title-large-line-height: var(--scale-line-height-24);
  --primer-typography-title-large-weight: var(--scale-font-weight-semibold);
  --primer-typography-title-large-letter-spacing: 0;
  --primer-typography-body-large-font: var(--font-sans);
  --primer-typography-body-large-size: var(--scale-font-size-16);
  --primer-typography-body-large-line-height: var(--scale-line-height-24);
  --primer-typography-body-large-weight: var(--scale-font-weight-regular);
  --primer-typography-body-large-letter-spacing: 0;
  --primer-typography-body-medium-font: var(--font-sans);
  --primer-typography-body-medium-size: var(--scale-font-size-14);
  --primer-typography-body-medium-line-height: var(--scale-line-height-20);
  --primer-typography-body-medium-weight: var(--scale-font-weight-regular);
  --primer-typography-body-medium-letter-spacing: 0;
  /* The field labels. */
  --primer-typography-body-small-font: var(--font-sans);
  --primer-typography-body-small-size: var(--scale-font-size-14);
  --primer-typography-body-small-line-height: var(--scale-line-height-20);
  --primer-typography-body-small-weight: var(--scale-font-weight-medium);
  --primer-typography-body-small-letter-spacing: 0;
  --primer-typography-error-font: var(--font-sans);
  --primer-typography-error-size: var(--scale-font-size-12);
  --primer-typography-error-line-height: var(--scale-line-height-16);
  --primer-typography-error-weight: var(--scale-font-weight-regular);
  --primer-typography-error-letter-spacing: 0;
}
</style>
