<script setup lang="ts">
// What waits in the app while a provider's page is open outside it, and what the user comes back
// to with that page unfinished: what is being done, that the app is watching for it, and the way
// back to the page. The words are the flow's own.
import { computed } from "vue";
import { ArrowUpRight } from "lucide-vue-next";
import type { ProviderPageFailure } from "~~/lib/provider-page";
import CashText from "../ui/CashText.vue";
import PillButton from "../ui/PillButton.vue";
import ScreenFrame from "../ui/ScreenFrame.vue";

const props = defineProps<{
  heading: string;
  /** What is exchanged for what; a CASH sum in it is drawn as one. */
  terms: string;
  /** What the app is watching for. */
  status: string;
  /** For the user who already finished on the page. */
  hint: string;
  openLabel: string;
  /** The page as a sentence names it: the provider, or "the payment page". */
  pageName: string;
  canOpen: boolean;
  opening: boolean;
  failure: ProviderPageFailure | null;
  cancelLabel: string;
  cancellable: boolean;
  /** Why a cancel did not go through. */
  notice?: string | null;
}>();
const emit = defineEmits<{ open: []; cancel: [] }>();

const error = computed(() => {
  if (props.failure === null) return null;
  return props.failure === "denied"
    ? "Allow the app to open links, then try again."
    : `Couldn’t open ${props.pageName}. Try again.`;
});
</script>

<template>
  <ScreenFrame>
    <div class="flex flex-col items-center gap-2 text-center">
      <h1 class="text-display-s text-fg-primary">{{ heading }}</h1>
      <p class="text-paragraph-l text-fg-secondary"><CashText :text="terms" /></p>
    </div>
    <p
      class="mt-6 flex items-center justify-center gap-2 text-body-m text-fg-secondary"
      role="status"
    >
      <span
        class="size-4 shrink-0 animate-spin rounded-full border-2 border-stroke-primary border-t-fg-primary"
        aria-hidden="true"
      />
      {{ status }}
    </p>
    <template #actions>
      <p v-if="error" class="mb-4 text-center text-body-m text-fg-error" role="alert">
        {{ error }}
      </p>
      <p v-if="notice || !error" class="mb-4 text-center text-body-m text-fg-secondary">
        {{ notice ?? hint }}
      </p>
      <div class="flex flex-col gap-3">
        <PillButton :disabled="!canOpen || opening" @click="emit('open')">
          <span class="flex items-center justify-center gap-2">
            {{ openLabel }}
            <ArrowUpRight class="size-5" aria-hidden="true" />
          </span>
        </PillButton>
        <PillButton v-if="cancellable" variant="ghost" @click="emit('cancel')">
          {{ cancelLabel }}
        </PillButton>
      </div>
    </template>
  </ScreenFrame>
</template>
