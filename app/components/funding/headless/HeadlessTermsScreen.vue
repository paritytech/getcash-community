<script setup lang="ts">
// The provider's terms, and the customer fields the provider asks for with them. One Accept
// covers every document shown.
import { ref } from "vue";
import { ExternalLink } from "lucide-vue-next";
import {
  documentLabel,
  type CustomerProfile,
  type ProfileField,
  type TermsDocument,
} from "@getsome/meld";
import PillButton from "../../ui/PillButton.vue";
import ScreenFrame from "../../ui/ScreenFrame.vue";
import HeadlessProfileFields from "./HeadlessProfileFields.vue";

const props = defineProps<{
  /** The provider's name, as the buyer reads it. */
  provider: string;
  documents: readonly TermsDocument[];
  /** The customer fields the provider misses. */
  fields: readonly ProfileField[];
  busy: boolean;
  error: string | null;
}>();
const emit = defineEmits<{ accept: [profile: CustomerProfile] }>();

const inputs = ref<InstanceType<typeof HeadlessProfileFields> | null>(null);

function accept() {
  if (props.busy) return;
  const profile = props.fields.length === 0 ? {} : inputs.value?.read();
  if (profile) emit("accept", profile);
}
</script>

<template>
  <ScreenFrame>
    <form class="min-h-0 flex-1 overflow-y-auto" novalidate @submit.prevent="accept">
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
      <template v-if="fields.length > 0">
        <p v-if="fields.includes('email')" class="mt-6 text-body-m text-fg-secondary">
          {{ provider }} requires your email address to send you updates about your payment. This
          app does not keep it.
        </p>
        <HeadlessProfileFields ref="inputs" :fields="fields" />
        <!-- Lets the keyboard's own action send the form. -->
        <button type="submit" class="hidden" />
      </template>
      <p v-if="error" class="mt-4 text-body-m text-fg-error" role="alert">{{ error }}</p>
    </form>

    <template #actions>
      <PillButton class="mt-6 w-full" :disabled="busy" @click="accept">
        {{ busy ? "Sending…" : "Accept and continue" }}
      </PillButton>
    </template>
  </ScreenFrame>
</template>
