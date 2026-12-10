<script setup lang="ts">
// Continue's label on a Meld quote: it names the provider whose page it opens, once the quote
// names one.
import { computed } from "vue";
import { ArrowUpRight } from "lucide-vue-next";
import { asName } from "../../../funding/top-up-projection";
import { useSessionStore } from "../../../stores/session";

const session = useSessionStore();
const provider = computed(() => {
  const name = session.quoted?.provider;
  return name ? asName(name) : null;
});
</script>

<template>
  <span v-if="provider" class="flex items-center justify-center gap-2">
    Continue to {{ provider }}
    <ArrowUpRight class="size-5" aria-hidden="true" />
  </span>
  <template v-else>Continue</template>
</template>
