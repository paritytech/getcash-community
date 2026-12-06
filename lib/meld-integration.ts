// How this build takes a card or bank payment. `VITE_MELD_INTEGRATION` is `widget` (default) or
// `headless`. A headless build also names Meld's environment, for the card form's SDK.

import { isHosted } from "./host-account";

export type MeldIntegration = "widget" | "headless";
export type MeldEnvironment = "sandbox" | "production";

export function integrationOf(value: string | undefined): MeldIntegration {
  if (value === undefined || value === "" || value === "widget") return "widget";
  if (value === "headless") return value;
  throw new Error(`VITE_MELD_INTEGRATION must be "widget" or "headless", not "${value}"`);
}

export function environmentOf(value: string | undefined): MeldEnvironment {
  if (value === "sandbox" || value === "production") return value;
  throw new Error(
    `VITE_MELD_INTEGRATION=headless needs VITE_MELD_ENVIRONMENT: "sandbox" or "production"`,
  );
}

export const MELD_INTEGRATION = integrationOf(
  import.meta.env.VITE_MELD_INTEGRATION as string | undefined,
);

/**
 * A published build takes a headless buy only in a Host: outside one, the burner belongs to the
 * mock world and nothing collects what a provider sends to it. The dev server also takes it in the
 * mock world, to run the checkout against a sandbox adapter.
 */
export const isHeadlessBuy = (): boolean =>
  MELD_INTEGRATION === "headless" && (isHosted() || import.meta.env.DEV);

export const meldEnvironment = (): MeldEnvironment =>
  environmentOf(import.meta.env.VITE_MELD_ENVIRONMENT as string | undefined);
