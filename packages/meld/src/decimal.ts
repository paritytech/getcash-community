// Exact arithmetic on non-negative decimal texts ("12.50"). No floating point.

export const DECIMAL = /^\d+(\.\d+)?$/;

const fraction = (text: string): string => text.split(".")[1] ?? "";

/** Both texts as whole units of one common scale. */
function scaled(a: string, b: string): { units: [bigint, bigint]; scale: number } {
  const scale = Math.max(fraction(a).length, fraction(b).length);
  const units = (text: string) =>
    BigInt((text.split(".")[0] ?? "0") + fraction(text).padEnd(scale, "0"));
  return { units: [units(a), units(b)], scale };
}

export function addDecimals(a: string, b: string): string {
  const { units, scale } = scaled(a, b);
  const sum = (units[0] + units[1]).toString().padStart(scale + 1, "0");
  return scale === 0 ? sum : `${sum.slice(0, -scale)}.${sum.slice(-scale)}`;
}

export function isMoreDecimal(a: string, b: string): boolean {
  const { units } = scaled(a, b);
  return units[0] > units[1];
}
