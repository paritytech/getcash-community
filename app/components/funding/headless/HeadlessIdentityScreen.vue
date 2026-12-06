<script setup lang="ts">
// The identity form. `submit` carries the values to the adapter; nothing here keeps them.
import { computed, reactive, ref } from "vue";
import {
  identityFields,
  readProfile,
  type CustomerProfile,
  type ProfileField,
} from "@getsome/meld";
import PillButton from "../../ui/PillButton.vue";
import ScreenFrame from "../../ui/ScreenFrame.vue";

const props = defineProps<{
  /** The fields the provider misses. */
  fields: readonly ProfileField[];
  busy: boolean;
  error: string | null;
}>();
const emit = defineEmits<{ submit: [profile: CustomerProfile] }>();

const INPUTS: Readonly<
  Record<ProfileField, { label: string; type: string; autocomplete: string; problem: string }>
> = {
  firstName: {
    label: "First name",
    type: "text",
    autocomplete: "given-name",
    problem: "Enter your first name.",
  },
  lastName: {
    label: "Last name",
    type: "text",
    autocomplete: "family-name",
    problem: "Enter your last name.",
  },
  dateOfBirth: {
    label: "Date of birth",
    type: "date",
    autocomplete: "bday",
    problem: "Enter your date of birth.",
  },
  email: {
    label: "Email",
    type: "email",
    autocomplete: "email",
    problem: "Enter a valid email address.",
  },
};

const shown = computed(() => identityFields(props.fields));
const values = reactive<CustomerProfile>({});
const invalid = ref<readonly ProfileField[]>([]);

function submit() {
  if (props.busy) return;
  const read = readProfile(shown.value, values);
  invalid.value = "invalid" in read ? read.invalid : [];
  if ("profile" in read) emit("submit", read.profile);
}
</script>

<template>
  <ScreenFrame>
    <form class="min-h-0 flex-1 overflow-y-auto" novalidate @submit.prevent="submit">
      <h1 class="text-display-s text-fg-primary">Your details</h1>
      <p class="mt-2 text-body-m text-fg-secondary">
        The payment provider needs them to verify you. This app does not keep them.
      </p>
      <label v-for="field in shown" :key="field" class="mt-4 flex flex-col gap-2">
        <span class="text-label-m text-fg-secondary">{{ INPUTS[field].label }}</span>
        <input
          v-model="values[field]"
          :type="INPUTS[field].type"
          :autocomplete="INPUTS[field].autocomplete"
          :aria-invalid="invalid.includes(field)"
          autocapitalize="none"
          spellcheck="false"
          class="h-12 rounded-medium bg-surface-container px-4 text-body-l text-fg-primary"
        />
        <span v-if="invalid.includes(field)" class="text-body-s text-fg-error">
          {{ INPUTS[field].problem }}
        </span>
      </label>
      <p v-if="error" class="mt-4 text-body-m text-fg-error" role="alert">{{ error }}</p>
      <!-- Lets the keyboard's own action send the form. -->
      <button type="submit" class="hidden" />
    </form>

    <template #actions>
      <PillButton class="mt-6 w-full" :disabled="busy" @click="submit">
        {{ busy ? "Sending…" : "Continue" }}
      </PillButton>
    </template>
  </ScreenFrame>
</template>
