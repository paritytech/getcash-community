// What the headless checkout needs from the app: the adapter's calls, the quote on screen, the
// request's store and the Host's permission.

import type { HeadlessClient, HeadlessOption, HeadlessOrder } from "@getsome/meld";

export interface CheckoutPorts {
  readonly api: Pick<HeadlessClient, "saveCustomer" | "getReadiness" | "acceptTerms" | "startKyc">;
  /** The quote on screen: its option and the amount the buyer pays. Null when there is none. */
  quote(): { readonly option: HeadlessOption; readonly charge: string } | null;
  requote(): Promise<void>;
  /** Places the order of the quote on screen. A repeat sends the same call. */
  order(): Promise<HeadlessOrder>;
  /** The order of a request the buyer left. Null when it can no longer be paid here. */
  resume(): Promise<HeadlessOrder | null>;
  /** Asks the Host for the domains a provider's card form (`form`) or an identity check page
   *  (`page`, a URL) loads. False when the Host refuses. */
  permit(target: { readonly form: string } | { readonly page: string }): Promise<boolean>;
  /** Leaves a provider out of the next quotes. */
  exclude(provider: string): void;
  /** Gives up the burner of the quote on screen: an order exists for it that cannot be opened. */
  skipBurner(): Promise<void>;
  /** Withdraws the request on screen. False when a payment can be on its way. */
  cancel(): Promise<boolean>;
  /** Stamps the request as paid by the buyer, which hands it to tracking. */
  markPaid(): Promise<void>;
  /** The buyer left an open request. */
  left(): void;
  wait?(ms: number): Promise<void>;
}
