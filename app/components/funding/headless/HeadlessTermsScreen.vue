<script setup lang="ts">
// The provider's terms. One Accept covers every document shown.
import { ExternalLink } from "lucide-vue-next";
import { documentLabel, type TermsDocument } from "@getsome/meld";
import PillButton from "../../ui/PillButton.vue";
import ScreenFrame from "../../ui/ScreenFrame.vue";

defineProps<{
  /** The provider's name, as the buyer reads it. */
  provider: string;
  documents: readonly TermsDocument[];
  busy: boolean;
  error: string | null;
}>();
const emit = defineEmits<{ accept: [] }>();
</script>

<template>
  <ScreenFrame>
    <div class="min-h-0 flex-1 overflow-y-auto">
      <h1 class="text-display-s text-fg-primary">Terms of {{ provider }}</h1>
      <p class="mt-2 text-body-m text-fg-secondary">
        {{ provider }} handles the payment. Read its documents before you continue.
      </p>
      <ul class="mt-6 flex flex-col gap-3">
        <li v-for="document in documents" :key="document.code">
          <a
            v-if="document.url"
            :href="document.url"
            target="_blank"
            rel="noopener noreferrer"
            class="flex items-center justify-between gap-3 rounded-medium bg-surface-container px-4 py-3 text-body-l text-fg-primary"
          >
            {{ documentLabel(document.code) }}
            <ExternalLink class="size-4 shrink-0 text-fg-secondary" aria-hidden="true" />
          </a>
          <p v-else class="px-4 py-3 text-body-l text-fg-primary">
            {{ documentLabel(document.code) }}
          </p>
        </li>
      </ul>
      <p v-if="error" class="mt-4 text-body-m text-fg-error" role="alert">{{ error }}</p>
    </div>

    <template #actions>
      <PillButton class="mt-6 w-full" :disabled="busy" @click="emit('accept')">
        {{ busy ? "Sending…" : "Accept and continue" }}
      </PillButton>
    </template>
  </ScreenFrame>
</template>
