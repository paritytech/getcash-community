<script setup lang="ts">
// The price moved between the quote and the order. The buyer confirms the new amount or stops.
import { computed } from "vue";
import { cashAmount } from "../../../utils/cash";
import { fmtFiat } from "../../../utils/money";
import DetailRows from "../../ui/DetailRows.vue";
import PillButton from "../../ui/PillButton.vue";
import ScreenFrame from "../../ui/ScreenFrame.vue";

const props = defineProps<{
  /** The amount the buyer pays now, and the one shown before. */
  charge: string;
  previousCharge: string;
  fiat: string;
  /** The CASH amount, as the amount screen shows it. */
  receive: string;
  method: "card" | "bank";
}>();
const emit = defineEmits<{ confirm: []; stop: [] }>();

const rows = computed(() => [
  { label: "Price before", value: fmtFiat(props.previousCharge, props.fiat) },
  { label: "You’ll receive", value: cashAmount(props.receive) },
]);
</script>

<template>
  <ScreenFrame>
    <div class="flex flex-col items-center text-center">
      <p class="text-label-l text-fg-secondary">The price changed</p>
      <p class="text-display-xl text-fg-primary">{{ fmtFiat(charge, fiat) }}</p>
      <p class="text-paragraph-l text-fg-secondary">
        {{
          method === "bank"
            ? "Send this exact amount inc. fees"
            : "Will be charged to the card inc. fees"
        }}
      </p>
    </div>
    <DetailRows class="mt-6" :rows="rows" />

    <template #actions>
      <div class="flex flex-col gap-3 pt-6">
        <PillButton class="w-full" @click="emit('confirm')">Confirm the new price</PillButton>
        <PillButton variant="tertiary" class="w-full" @click="emit('stop')">Stop</PillButton>
      </div>
    </template>
  </ScreenFrame>
</template>
