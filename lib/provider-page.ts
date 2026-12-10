// The provider's page, opened outside the app. Inside the host the host opens it, in its own
// browser on iOS and the system browser on Android. Outside it the browser opens a tab.
import { HostCallFailedError, navigateTo, type HostError } from "@parity/product-sdk-host";
import { httpsUrl } from "@getsome/meld";
import { isHosted } from "./host-account";

/** Why the page did not open: the user or the host refused it, or it could not be opened. */
export type ProviderPageFailure = "denied" | "unavailable";

export class ProviderPageError extends Error {
  constructor(
    readonly kind: ProviderPageFailure,
    message: string,
  ) {
    super(message);
    this.name = "ProviderPageError";
  }
}

function refused(error: HostError): boolean {
  if (!(error instanceof HostCallFailedError)) return false;
  const { payload } = error;
  if (payload.tag === "Denied") return true;
  const reason = payload.tag === "Domain" ? payload.value.value : undefined;
  return (
    typeof reason === "object" &&
    reason !== null &&
    "tag" in reason &&
    reason.tag === "PermissionDenied"
  );
}

/** Opens `url`, which must be https. Throws a ProviderPageError. */
export async function openProviderPage(url: string): Promise<void> {
  if (httpsUrl(url) === undefined) {
    throw new ProviderPageError("unavailable", "the page is not an https address");
  }
  if (!isHosted()) {
    // Before any await: a tab opened after the tap's turn is blocked as a pop-up.
    window.open(url, "_blank", "noopener,noreferrer");
    return;
  }
  const opened = await navigateTo(url);
  if (!opened.ok) {
    throw new ProviderPageError(
      refused(opened.error) ? "denied" : "unavailable",
      opened.error.message,
    );
  }
}
