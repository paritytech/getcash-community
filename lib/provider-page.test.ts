import { afterEach, describe, expect, it, vi } from "vitest";
import {
  HostCallFailedError,
  HostUnavailableError,
  navigateTo,
  type HostError,
} from "@parity/product-sdk-host";
import { openProviderPage } from "./provider-page";

const hosted = vi.hoisted(() => ({ value: true }));
vi.mock("./host-account", () => ({ isHosted: () => hosted.value }));
vi.mock("@parity/product-sdk-host", async (original) => ({
  ...(await original<typeof import("@parity/product-sdk-host")>()),
  navigateTo: vi.fn(),
}));

const PAGE = "https://pay.test/checkout?session=1";
const failed = (error: HostError) => ({ ok: false as const, error });

afterEach(() => {
  hosted.value = true;
  vi.mocked(navigateTo).mockReset();
  vi.unstubAllGlobals();
});

describe("openProviderPage", () => {
  it("hands the page to the host", async () => {
    vi.mocked(navigateTo).mockResolvedValue({ ok: true, value: undefined });

    await openProviderPage(PAGE);

    expect(navigateTo).toHaveBeenCalledExactlyOnceWith(PAGE);
  });

  it("opens nothing that is not https", async () => {
    for (const url of ["http://pay.test/checkout", "polkadotapp://getcash.dot", "not a url"]) {
      await expect(openProviderPage(url)).rejects.toMatchObject({ kind: "unavailable" });
    }
    expect(navigateTo).not.toHaveBeenCalled();
  });

  it("tells a refusal from a page that could not be opened", async () => {
    const denied = new HostCallFailedError("navigateTo failed", {
      tag: "Domain",
      value: { tag: "V1", value: { tag: "PermissionDenied" } },
    });
    vi.mocked(navigateTo).mockResolvedValueOnce(failed(denied));
    await expect(openProviderPage(PAGE)).rejects.toMatchObject({ kind: "denied" });

    vi.mocked(navigateTo).mockResolvedValueOnce(failed(new HostUnavailableError("no host")));
    await expect(openProviderPage(PAGE)).rejects.toMatchObject({ kind: "unavailable" });
  });

  it("opens a tab outside the host", async () => {
    hosted.value = false;
    const open = vi.fn();
    vi.stubGlobal("window", { open });

    await openProviderPage(PAGE);

    expect(open).toHaveBeenCalledExactlyOnceWith(PAGE, "_blank", "noopener,noreferrer");
    expect(navigateTo).not.toHaveBeenCalled();
  });
});
