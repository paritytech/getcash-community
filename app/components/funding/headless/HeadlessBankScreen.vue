<script setup lang="ts">
// The provider's bank account for one transfer. After the time limit the provider cancels the
// order, so the account is hidden and only the reference stays.
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { CircleAlert, Copy } from "lucide-vue-next";
import { BANK_REFERENCE, bankLines } from "@getsome/meld";
import { useCopyToClipboard } from "../../../composables/useCopyToClipboard";
import { fmtFiat } from "../../../utils/money";
import CopiedPill from "../../ui/CopiedPill.vue";
import PillButton from "../../ui/PillButton.vue";
import ScreenFrame from "../../ui/ScreenFrame.vue";

const props = defineProps<{
  instructions: Readonly<Record<string, string>>;
  /** The amount to send. */
  charge: string;
  fiat: string;
  /** The time limit, in ms epoch. */
  expiresAt?: number;
}>();
const emit = defineEmits<{ paid: []; leave: [] }>();

const { copy } = useCopyToClipboard();

const lapsed = ref(false);
let timer: ReturnType<typeof setTimeout> | undefined;
onMounted(() => {
  if (props.expiresAt === undefined) return;
  const left = props.expiresAt - Date.now();
  if (left <= 0) lapsed.value = true;
  else timer = setTimeout(() => (lapsed.value = true), left);
});
onBeforeUnmount(() => clearTimeout(timer));

const payBefore = computed(() =>
  props.expiresAt === undefined
    ? null
    : new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(
        props.expiresAt,
      ),
);

const rows = computed(() => {
  const lines = bankLines(props.instructions).map((line) => ({ ...line, copy: line.value }));
  if (lapsed.value) return lines.filter((line) => line.key === BANK_REFERENCE);
  const amount = fmtFiat(props.charge, props.fiat);
  return [
    { key: "amount", label: "Send this exact amount", value: amount, copy: props.charge },
    ...lines,
  ];
});
</script>

<template>
  <ScreenFrame>
    <div class="min-h-0 flex-1 overflow-y-auto">
      <div v-if="lapsed" class="flex flex-col items-center gap-2 text-center" role="alert">
        <CircleAlert class="size-8 text-fg-secondary" aria-hidden="true" />
        <h1 class="text-display-s text-fg-primary">The time to pay passed</h1>
        <p class="text-body-m text-fg-secondary">
          Do not send this transfer. If you sent money, the provider returns it. Check with the
          provider and give this reference.
        </p>
      </div>
      <p v-else class="text-body-m text-fg-primary" role="status">
        <template v-if="payBefore">Pay before {{ payBefore }}. </template>Use an instant transfer. A
        standard transfer can arrive too late.
      </p>

      <button
        v-for="row in rows"
        :key="row.key"
        type="button"
        class="flex w-full items-center justify-between gap-4 border-b border-stroke-primary py-3 text-left"
        :aria-label="`Copy ${row.label}`"
        @click="copy(row.copy)"
      >
        <span class="min-w-0">
          <span class="block text-body-s text-fg-secondary">{{ row.label }}</span>
          <span class="mt-1 block text-paragraph-l break-words text-fg-primary">
            {{ row.value }}
          </span>
        </span>
        <Copy class="size-6 shrink-0 text-fg-secondary" aria-hidden="true" />
      </button>
    </div>

    <template #actions>
      <div class="flex flex-col pt-6">
        <CopiedPill />
        <PillButton v-if="lapsed" variant="tertiary" class="w-full" @click="emit('leave')">
          Back to top-ups
        </PillButton>
        <PillButton v-else class="w-full" @click="emit('paid')">I sent the transfer</PillButton>
      </div>
    </template>
  </ScreenFrame>
</template>
