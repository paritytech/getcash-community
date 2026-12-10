<script setup lang="ts">
// Where a Meld payment stands once it is out of the buyer's hands: refunded, failed, or finished
// by them and waiting on the poll. Until then the slot shows, where the payment is still made.
import { ArrowDown, CircleX } from "lucide-vue-next";
import { useRequestsStore } from "../../../stores/requests";

const requests = useRequestsStore();
</script>

<template>
  <!-- A refund is reassuring, not an error: the money came back. Its own calm treatment, before
       the red failure below, so it never reads as "payment failed, try again". -->
  <div
    v-if="requests.meldStage === 'failed' && requests.meldRefunded"
    class="flex min-h-0 w-full flex-1 flex-col items-center justify-center gap-2 text-center"
  >
    <ArrowDown class="size-8 text-fg-primary" aria-hidden="true" />
    <p class="text-label-l font-semibold text-fg-primary">Payment refunded</p>
    <p class="max-w-[260px] text-body-m text-fg-secondary">
      {{
        requests.meldFailureMessage ??
        "Your payment was refunded. The money has been returned to you."
      }}
    </p>
  </div>
  <div
    v-else-if="requests.meldStage === 'failed'"
    class="flex min-h-0 w-full flex-1 flex-col items-center justify-center gap-2 text-center"
  >
    <CircleX class="size-8 text-fg-error" aria-hidden="true" />
    <!-- The adapter's own reason: the four failure states are not interchangeable, and
         `unobserved` (the buyer may have been charged) must not read as "try again". -->
    <p class="max-w-[240px] text-label-m text-fg-error">
      {{ requests.meldFailureMessage ?? "Payment could not be completed" }}
    </p>
  </div>
  <div
    v-else-if="requests.meldSubmitted"
    class="flex min-h-0 w-full flex-1 items-center justify-center"
  >
    <span
      class="size-8 animate-spin rounded-full border-[3px] border-stroke-primary border-t-fg-primary"
    />
  </div>
  <slot v-else />
</template>
