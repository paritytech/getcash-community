<script setup lang="ts">
// The identity check: the verification page, edge to edge. The URL is for one buyer and is
// never logged or stored. The checkout reads the result; the buyer has nothing to confirm here.
// `hidden`: the page has work to do but nothing to ask, so the review screen lies over it.
import ScreenFrame from "../../ui/ScreenFrame.vue";
import HeadlessReviewScreen from "./HeadlessReviewScreen.vue";

defineProps<{ url: string; provider: string; hidden: boolean }>();
</script>

<template>
  <ScreenFrame class="relative w-full">
    <!-- `*` passes the camera down to the page's own nested frames. -->
    <iframe
      :src="url"
      :inert="hidden"
      class="min-h-0 w-full flex-1 border-0"
      title="Identity check"
      allow="camera *; microphone *"
      referrerpolicy="no-referrer"
    />
    <HeadlessReviewScreen
      v-if="hidden"
      class="absolute inset-0 bg-surface-main"
      :provider="provider"
    />
  </ScreenFrame>
</template>
