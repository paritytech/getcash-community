<script setup lang="ts">
// The identity form. `submit` carries the values to the adapter.
import { ref } from "vue";
import type { CustomerProfile, ProfileField } from "@getsome/meld";
import PillButton from "../../ui/PillButton.vue";
import ScreenFrame from "../../ui/ScreenFrame.vue";
import HeadlessProfileFields from "./HeadlessProfileFields.vue";

const props = defineProps<{
  /** The fields the provider misses. */
  fields: readonly ProfileField[];
  busy: boolean;
  error: string | null;
}>();
const emit = defineEmits<{ submit: [profile: CustomerProfile] }>();

const inputs = ref<InstanceType<typeof HeadlessProfileFields> | null>(null);

function submit() {
  if (props.busy) return;
  const profile = inputs.value?.read();
  if (profile) emit("submit", profile);
}
</script>

<template>
  <ScreenFrame>
    <form class="min-h-0 flex-1 overflow-y-auto" novalidate @submit.prevent="submit">
      <h1 class="text-display-s text-fg-primary">Your details</h1>
      <p class="mt-2 text-body-m text-fg-secondary">
        The payment provider needs them to verify you. This app does not keep them.
      </p>
      <HeadlessProfileFields ref="inputs" :fields="fields" />
      <p v-if="error" class="mt-4 text-body-m text-fg-error" role="alert">{{ error }}</p>
      <!-- Lets the keyboard's own action send the form. -->
      <button type="submit" class="hidden" />
    </form>

    <template #actions>
      <PillButton class="mt-6 w-full" :disabled="busy" @click="submit">
        {{ busy ? "Sending…" : "Continue" }}
      </PillButton>
    </template>
  </ScreenFrame>
</template>
