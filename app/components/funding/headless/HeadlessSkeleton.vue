<script setup lang="ts">
// The checkout while a call is in progress, in the shapes of the screen that comes next.
import ScreenFrame from "../../ui/ScreenFrame.vue";
import SkeletonBlock from "../../ui/SkeletonBlock.vue";
import SkeletonRow from "../../ui/SkeletonRow.vue";

defineProps<{
  /** A provider's page comes next: it fills the screen. */
  page?: boolean;
}>();
</script>

<template>
  <ScreenFrame aria-label="Loading" aria-busy="true">
    <div v-if="page" class="min-h-0 flex-1 animate-pulse rounded-container bg-action-disabled" />
    <template v-else>
      <div class="flex flex-col items-center">
        <SkeletonBlock class="h-16 w-44" />
        <SkeletonBlock class="mt-3 h-5 w-28" />
      </div>
      <div class="mt-6 flex flex-col gap-4">
        <SkeletonRow v-for="n in 3" :key="n" />
      </div>
    </template>
    <template v-if="!page" #actions>
      <SkeletonBlock class="h-12 w-full" />
    </template>
  </ScreenFrame>
</template>
