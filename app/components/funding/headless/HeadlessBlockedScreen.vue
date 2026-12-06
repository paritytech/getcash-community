<script setup lang="ts">
// The identity check was refused for good. `reason` is the provider's text: shown, never stored.
import ErrorState from "../../ui/ErrorState.vue";
import PillButton from "../../ui/PillButton.vue";
import ScreenFrame from "../../ui/ScreenFrame.vue";

defineProps<{ reason?: string }>();
const emit = defineEmits<{ close: [] }>();
</script>

<template>
  <ScreenFrame>
    <div class="flex flex-1 flex-col justify-center">
      <ErrorState
        title="Verification was not approved"
        :body="reason ?? 'The provider did not approve the identity check. No payment was made.'"
      />
    </div>
    <template #actions>
      <PillButton variant="tertiary" class="mt-6 w-full" @click="emit('close')">Close</PillButton>
    </template>
  </ScreenFrame>
</template>
