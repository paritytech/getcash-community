// A provider's page opened from the app: a refusal is kept for the screen to word.

import { describe, expect, it, vi } from "vitest";
import { useProviderPage } from "../app/composables/useProviderPage";
import { openProviderPage, ProviderPageError } from "../lib/provider-page";

vi.mock("../lib/provider-page", async (original) => ({
  ...(await original<typeof import("../lib/provider-page")>()),
  openProviderPage: vi.fn(),
}));

const URL = "https://pay.test/checkout";

describe("useProviderPage", () => {
  it("opens the flow's page", async () => {
    const page = useProviderPage(() => URL);

    await page.open();

    expect(openProviderPage).toHaveBeenCalledExactlyOnceWith(URL);
    expect(page.failure.value).toBeNull();
    expect(page.opening.value).toBe(false);
  });

  it("keeps a refusal and forgets it on the next opening", async () => {
    const page = useProviderPage(() => URL);

    vi.mocked(openProviderPage).mockRejectedValueOnce(new ProviderPageError("denied", "refused"));
    await page.open();
    expect(page.failure.value).toBe("denied");

    await page.open();
    expect(page.failure.value).toBeNull();
  });
});
