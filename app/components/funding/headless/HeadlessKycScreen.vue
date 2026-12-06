<script setup lang="ts">
// The identity check: the verification page, edge to edge. The URL is for one buyer and is
// never logged or stored. The checkout reads the result; the buyer has nothing to confirm here.
import ScreenFrame from "../../ui/ScreenFrame.vue";

defineProps<{ url: string }>();
</script>

<template>
  <ScreenFrame class="w-full">
    <!-- `*` passes the camera down to the page's own nested frames. -->
    <iframe
      :src="url"
      class="min-h-0 w-full flex-1 border-0"
      title="Identity check"
      allow="camera *; microphone *"
      referrerpolicy="no-referrer"
    />
  </ScreenFrame>
</template>
