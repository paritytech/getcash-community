<script setup lang="ts">
// The provider's card form. The checkout holds a payment credential: it goes to Meld's SDK only.
import { onBeforeUnmount, onMounted, ref, toRaw } from "vue";
import { openCardForm, type CardFormEvent } from "~~/lib/meld-sdk";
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
  if (host.value === null) return;
  close = openCardForm({
    checkout: toRaw(props.checkout),
    host: host.value,
    environment: props.environment,
    emit: (event) => emit("event", event),
  });
});
onBeforeUnmount(() => close?.());
</script>

<template>
  <ScreenFrame>
    <div class="relative flex min-h-0 flex-1 flex-col overflow-y-auto">
      <div ref="host" class="min-h-0 flex-1" />
      <div
        v-if="!ready"
        class="absolute inset-0 animate-pulse rounded-container bg-action-disabled"
        aria-hidden="true"
      />
    </div>
    <p class="mt-4 shrink-0 text-center text-body-s text-fg-secondary">
      The provider takes the card details. This app does not see them.
    </p>
  </ScreenFrame>
</template>
