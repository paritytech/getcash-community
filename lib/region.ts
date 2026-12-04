// The fiat a country pays in, for naming a region the catalog has no corridor for.

const COUNTRY_FIAT: Record<string, string> = {
  US: "USD",
  IN: "INR",
  BR: "BRL",
  GB: "GBP",
  CA: "CAD",
  AU: "AUD",
  JP: "JPY",
  CH: "CHF",
  MX: "MXN",
  AE: "AED",
  TR: "TRY",
  SG: "SGD",
  NG: "NGN",
  ZA: "ZAR",
  DE: "EUR",
  FR: "EUR",
  ES: "EUR",
  IT: "EUR",
  NL: "EUR",
  PT: "EUR",
  IE: "EUR",
  AT: "EUR",
  BE: "EUR",
  FI: "EUR",
  GR: "EUR",
  LU: "EUR",
};

export function countryFiat(country: string): string | null {
  return COUNTRY_FIAT[country] ?? null;
}
