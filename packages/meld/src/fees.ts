// A quote line's fees, from either shape Meld sends: four flat fields, or, from Meld-Version
// 2026-11-01, a `fees` object of typed items.

export interface QuoteFees {
  /** The fees taken out of `sourceAmount`. */
  readonly totalFee?: string;
  /** The provider's own fee (Transak's, say). */
  readonly transactionFee?: string;
  /** The chain's charge for the provider's transfer to the address it was given. */
  readonly networkFee?: string;
  /** Our cut, surfaced to the buyer as the service fee. */
  readonly partnerFee?: string;
}

type Component = Exclude<keyof QuoteFees, "totalFee">;

const COMPONENT_OF: Readonly<Record<string, Component>> = {
  PROVIDER: "transactionFee",
  NETWORK: "networkFee",
  PARTNER: "partnerFee",
};

const DECIMAL = /^\d+(\.\d+)?$/;

/** The sum of two non-negative decimal texts, exact. */
function addDecimals(a: string, b: string): string {
  const fraction = (text: string) => text.split(".")[1] ?? "";
  const scale = Math.max(fraction(a).length, fraction(b).length);
  const units = (text: string) =>
    BigInt((text.split(".")[0] ?? "0") + fraction(text).padEnd(scale, "0"));
  const sum = (units(a) + units(b)).toString().padStart(scale + 1, "0");
  return scale === 0 ? sum : `${sum.slice(0, -scale)}.${sum.slice(-scale)}`;
}

const text = (value: unknown): string | undefined => (value == null ? undefined : String(value));

/**
 * Only fees taken out of `sourceAmount` are read (`settlement: "DEDUCTED"`): the flat fields
 * always meant that. A fee the provider adds on top shows in the line's `sourceTotalAmount`.
 */
function fromItems(fees: Record<string, unknown>): QuoteFees {
  const out: { -readonly [K in keyof QuoteFees]: string } = {};
  const total = text(fees.totalDeducted);
  if (total !== undefined) out.totalFee = total;
  for (const raw of Array.isArray(fees.items) ? fees.items : []) {
    const item = raw as { type?: unknown; amount?: unknown; settlement?: unknown };
    const component = COMPONENT_OF[String(item.type)];
    const amount = text(item.amount);
    if (component === undefined || item.settlement !== "DEDUCTED") continue;
    if (amount === undefined || !DECIMAL.test(amount)) continue;
    const before = out[component];
    out[component] = before === undefined ? amount : addDecimals(before, amount);
  }
  return out;
}

export function feesOf(quote: Record<string, unknown>): QuoteFees {
  const { fees } = quote;
  if (typeof fees === "object" && fees !== null) return fromItems(fees as Record<string, unknown>);
  const out: { -readonly [K in keyof QuoteFees]: string } = {};
  for (const key of ["totalFee", "transactionFee", "networkFee", "partnerFee"] as const) {
    const value = text(quote[key]);
    if (value !== undefined) out[key] = value;
  }
  return out;
}
