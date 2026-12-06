// What the payment screens show: the amount the buyer pays, and the bank details as lines.

import { DECIMAL, isMoreDecimal } from "../decimal";

/** The amount the buyer pays: `sourceTotalAmount` when the provider adds fees on top. */
export function chargeOf(line: {
  readonly sourceAmount: string;
  readonly sourceTotalAmount?: string;
}): string {
  const { sourceAmount, sourceTotalAmount: total } = line;
  if (total === undefined || !DECIMAL.test(total) || !DECIMAL.test(sourceAmount)) {
    return sourceAmount;
  }
  return isMoreDecimal(total, sourceAmount) ? total : sourceAmount;
}

export interface BankLine {
  readonly key: string;
  readonly label: string;
  readonly value: string;
}

/** The key that holds the transfer's reference. */
export const BANK_REFERENCE = "reference";

/** Bank details as the adapter gives them: one or more text lines. */
export function bankDetailsOf(raw: unknown): Readonly<Record<string, string>> | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const lines = Object.values(raw);
  if (lines.length === 0 || lines.some((line) => typeof line !== "string")) return undefined;
  return raw as Record<string, string>;
}

/** Known lines, in the sequence a transfer form asks for them. */
const LABELS: Readonly<Record<string, string>> = {
  accountHolderName: "Account holder",
  iban: "IBAN",
  swiftBic: "BIC",
  [BANK_REFERENCE]: "Reference",
  bankName: "Bank",
  bankAddress: "Bank address",
  beneficiaryAddress: "Account holder address",
};

/** `sortCode` gives "Sort code". */
function labelOf(key: string): string {
  const words = key.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Every line the provider gave. A key with no known label keeps its place after the known ones. */
export function bankLines(instructions: Readonly<Record<string, string>>): BankLine[] {
  const known = Object.keys(LABELS).filter((key) => key in instructions);
  const others = Object.keys(instructions).filter((key) => !(key in LABELS));
  return [...known, ...others].map((key) => ({
    key,
    label: LABELS[key] ?? labelOf(key),
    value: instructions[key] ?? "",
  }));
}
