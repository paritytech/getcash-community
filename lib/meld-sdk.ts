// Meld's SDK presents the card form of a headless order. It is loaded only when a card form
// opens. The checkout holds a payment credential: it goes to the SDK and nowhere else.

import type { CheckoutEvent } from "@getsome/meld";
import type { MeldOrder, MeldStatic, MeldWidgetHandle } from "@meldcrypto/sdk";
import { devLog } from "./log";

export type CardFormEvent = Extract<
  CheckoutEvent,
  { type: "card-ready" | "card-submitted" | "card-error" | "left" }
>;

export type CardFormSdk = Pick<MeldStatic, "configure" | "capabilities" | "mount">;
export type CardFormEnvironment = "sandbox" | "production";

export interface CardFormOptions {
  /** Meld's order, as the adapter gave it. */
  readonly checkout: Readonly<Record<string, unknown>>;
  readonly host: Element;
  readonly environment: CardFormEnvironment;
  readonly emit: (event: CardFormEvent) => void;
  readonly load?: () => Promise<CardFormSdk>;
}

const loadSdk = async (): Promise<MeldStatic> => (await import("@meldcrypto/sdk")).default;

const isOrder = (checkout: Readonly<Record<string, unknown>>): checkout is MeldOrder =>
  typeof checkout.id === "string" &&
  typeof checkout.paymentMethodType === "string" &&
  typeof checkout.paymentMethodResponseDetails === "object" &&
  checkout.paymentMethodResponseDetails !== null;

/** The origins the card form of `provider` loads, as Meld's SDK lists them. */
export async function cardFormOrigins(
  provider: string,
  environment: CardFormEnvironment,
  load: () => Promise<Pick<MeldStatic, "configure" | "requiredCsp">> = loadSdk,
): Promise<string[]> {
  const sdk = await load();
  sdk.configure({ environment });
  const csp = sdk.requiredCsp([provider]);
  return [...csp.frameSrc, ...csp.scriptSrc, ...csp.connectSrc, ...csp.imgSrc];
}

/** Mounts the card form. The function it returns removes the form and stops its events. */
export function openCardForm(options: CardFormOptions): () => void {
  let closed = false;
  let ready = false;
  let form: MeldWidgetHandle | undefined;

  const emit = (event: CardFormEvent): void => {
    if (!closed) options.emit(event);
  };
  const fail = (code: string): void => {
    devLog("meld-sdk", "card form error", { code, ready }, "warn");
    emit({ type: "card-error" });
  };

  void (options.load ?? loadSdk)()
    .then((sdk) => {
      if (closed) return;
      const { checkout } = options;
      sdk.configure({ environment: options.environment });
      if (!isOrder(checkout) || !sdk.capabilities(checkout).embeddable) {
        return fail("NOT_PRESENTABLE");
      }
      form = sdk.mount(checkout, options.host, {
        onReady: () => {
          ready = true;
          emit({ type: "card-ready" });
        },
        onPaymentSubmitted: () => emit({ type: "card-submitted" }),
        onCancel: () => emit({ type: "left" }),
        // After ready, a recoverable error leaves the form in use.
        onError: (error) => {
          if (!(ready && error.recoverable)) fail(error.code);
        },
      });
      // The form can fail, and be closed, before `mount` returns.
      if (closed) form.unmount();
    })
    .catch(() => fail("SDK_FAILED"));

  return () => {
    closed = true;
    form?.unmount();
  };
}
