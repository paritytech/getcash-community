<script setup lang="ts">
// A step with nothing for the buyer to do: a read, a review, an order call.
defineProps<{ title: string; body?: string }>();
</script>

<template>
  <div class="flex flex-1 flex-col items-center justify-center gap-4 text-center" role="status">
    <span
      class="size-8 animate-spin rounded-full border-2 border-fg-secondary border-r-transparent"
      aria-hidden="true"
    />
    <div class="flex flex-col gap-2">
      <h1 class="text-display-s text-fg-primary">{{ title }}</h1>
      <p v-if="body" class="text-body-m text-fg-secondary">{{ body }}</p>
    </div>
  </div>
</template>
