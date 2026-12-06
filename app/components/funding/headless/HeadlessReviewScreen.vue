<script setup lang="ts">
// The provider reviews the identity check. The checkout reads the result and moves on by itself;
// a buyer who leaves starts the top-up again and continues from the result.
import ScreenFrame from "../../ui/ScreenFrame.vue";
</script>

<template>
  <ScreenFrame>
    <div class="flex flex-1 flex-col items-center pt-16 text-center" role="status">
      <h1 class="text-heading-l text-fg-primary">Your identity check is in review</h1>
      <p class="mt-2 text-body-m text-fg-secondary">
        This usually takes a few minutes. You can wait here or come back later. No payment was made.
      </p>
    </div>
  </ScreenFrame>
</template>
