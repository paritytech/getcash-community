// What the readiness forms show and send. The rules are the adapter's, so a value the adapter
// would refuse does not leave the form.

import { PROFILE_FIELDS, type CustomerProfile, type ProfileField } from "./types";

/** The identity form's fields: the ones the checklist misses, and always the email. */
export const identityFields = (missing: readonly ProfileField[]): ProfileField[] =>
  PROFILE_FIELDS.filter((field) => field === "email" || missing.includes(field));

const isName = (value: string): boolean => value.length >= 1 && value.length <= 100;

/** A real calendar day before `today`. */
function isPastDay(value: string, today: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const day = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(day.getTime()) && day.toISOString().slice(0, 10) === value && value < today;
}

const VALID: Readonly<Record<ProfileField, (value: string, today: string) => boolean>> = {
  firstName: isName,
  lastName: isName,
  dateOfBirth: isPastDay,
  email: (value) => value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value),
};

/** The trimmed values of `fields`, or the fields whose value cannot be sent. */
export function readProfile(
  fields: readonly ProfileField[],
  values: CustomerProfile,
  now = new Date(),
): { readonly profile: CustomerProfile } | { readonly invalid: readonly ProfileField[] } {
  const today = now.toISOString().slice(0, 10);
  const entries = fields.map((field) => [field, (values[field] ?? "").trim()] as const);
  const invalid = entries.filter(([field, value]) => !VALID[field](value, today));
  return invalid.length > 0
    ? { invalid: invalid.map(([field]) => field) }
    : { profile: Object.fromEntries(entries) };
}

/** A document code as a name: `TERMS_OF_SERVICE` gives "Terms of service". */
export function documentLabel(code: string): string {
  const words = code
    .replace(/[_:.-]+/g, " ")
    .trim()
    .toLowerCase();
  return words === "" ? code : words[0]!.toUpperCase() + words.slice(1);
}
