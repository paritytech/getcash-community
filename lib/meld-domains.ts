// The provider domains a headless screen loads, and the Host's permission for them. A Host can
// block each request to a domain it gave no permission for, so the app asks for the full list in
// one request before the screen opens. Only exact domains are asked for, never a wildcard.

import { isHosted } from "./host-account";
import { devLog } from "./log";
import { reportFailure } from "./telemetry";

const HOSTNAME = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

function httpsDomainOf(source: string): string | undefined {
  try {
    const { protocol, hostname } = new URL(source);
    return protocol === "https:" && HOSTNAME.test(hostname) ? hostname : undefined;
  } catch {
    return undefined;
  }
}

/** The exact domains of https URLs or origins. A wildcard origin is left out. */
export const domainsOf = (sources: readonly string[]): string[] =>
  [...new Set(sources.map(httpsDomainOf).filter((domain) => domain !== undefined))].sort();

/** `VITE_MELD_HEADLESS_DOMAINS`: a comma list of domains the provider pages load besides the ones
 *  Meld's SDK and the page's own URL name. */
export function extraDomainsOf(value: string | undefined): string[] {
  const domains = (value ?? "")
    .split(",")
    .map((domain) => domain.trim().toLowerCase())
    .filter((domain) => domain !== "");
  const bad = domains.find((domain) => !HOSTNAME.test(domain));
  if (bad !== undefined) {
    throw new Error(`VITE_MELD_HEADLESS_DOMAINS takes exact domains only, not "${bad}"`);
  }
  return domains;
}

const extraDomains = (): string[] =>
  extraDomainsOf(import.meta.env.VITE_MELD_HEADLESS_DOMAINS as string | undefined);

/** What one screen loads: the origins it names, and the build's extra domains. */
export const screenDomains = (origins: readonly string[], extra = extraDomains()): string[] =>
  [...new Set([...domainsOf(origins), ...extra])].sort();

/**
 * Asks the Host for network access to `domains`, in one request. False when the Host refuses or
 * cannot answer: requirement `HOST-12`. Outside a Host there is no permission to ask for.
 */
export async function requestDomains(screen: string, domains: readonly string[]): Promise<boolean> {
  if (domains.length === 0 || !isHosted()) return true;
  let answer: string;
  try {
    const { requestPermission } = await import("@parity/product-sdk-host");
    const result = await requestPermission({ tag: "Remote", value: { domains: [...domains] } });
    if (result.ok && result.value) return true;
    answer = result.ok ? "no" : "error";
  } catch {
    answer = "unavailable";
  }
  devLog("host", `network permission refused for ${screen}`, { answer, domains }, "warn");
  reportFailure("permission-refused", {
    reason: "network",
    context: { requirement: "HOST-12", screen, answer, domains: domains.join(",") },
  });
  return false;
}
