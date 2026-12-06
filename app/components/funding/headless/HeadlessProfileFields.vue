<script setup lang="ts">
// The inputs for the customer fields a provider misses. Nothing here keeps the values.
import { computed, reactive, ref } from "vue";
import {
  identityFields,
  readProfile,
  type CustomerProfile,
  type ProfileField,
} from "@getsome/meld";

const props = defineProps<{ fields: readonly ProfileField[] }>();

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

defineExpose({
  /** The values to send, or nothing when an input is not valid: that input then says why. */
  read(): CustomerProfile | null {
    const read = readProfile(shown.value, values);
    invalid.value = "invalid" in read ? read.invalid : [];
    return "profile" in read ? read.profile : null;
  },
});
</script>

<template>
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
</template>
