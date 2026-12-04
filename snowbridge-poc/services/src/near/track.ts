import { describeError } from "../common/errors";
import { FINAL_STATUSES, type OneClickClient, type StatusResponse } from "./api";

export type TrackOptions = {
  intervalMs?: number;
  // Gives up with an error; it does not mean the swap failed.
  timeoutMs?: number;
  // The requested deadline. An address still unpaid past it plus `graceMs` is reported as expired.
  refundsFrom?: string;
  graceMs?: number;
  onChange?: (status: StatusResponse) => void;
  onError?: (message: string) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

export type TrackResult = { final: StatusResponse; expired: boolean };

// Polls /v0/status until SUCCESS, REFUNDED or FAILED; 1Click has no webhooks. An unpaid address never leaves PENDING_DEPOSIT, so
// the expiry is ours: past the requested deadline the caller is told, and decides. Late money can still be swapped or refunded
// by 1Click, so a real app keeps polling slowly until the address closes.
export async function trackSwap(client: OneClickClient, depositAddress: string, options: TrackOptions = {}): Promise<TrackResult> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const intervalMs = options.intervalMs ?? 3_000;
  const giveUpAt = now() + (options.timeoutMs ?? 30 * 60_000);
  const expiresAt = options.refundsFrom ? Date.parse(options.refundsFrom) + (options.graceMs ?? 0) : Infinity;
  let last: StatusResponse | undefined;

  for (;;) {
    let current: StatusResponse | undefined;
    try {
      current = await client.status(depositAddress);
    } catch (error) {
      // A new address can take a moment to appear, and the API has had 5xx answers; neither ends the swap.
      options.onError?.(describeError(error));
    }
    if (current) {
      const changed = !last || current.status !== last.status || current.updatedAt !== last.updatedAt;
      last = current;
      // Outside the try: a throwing callback is the caller's bug and surfaces, instead of being retried as a failed poll.
      if (changed) options.onChange?.(current);
      if (FINAL_STATUSES.has(current.status)) return { final: current, expired: false };
      if (current.status === "PENDING_DEPOSIT" && now() > expiresAt) return { final: current, expired: true };
    }
    if (now() > giveUpAt) throw new Error(`stopped tracking ${depositAddress} after ${options.timeoutMs ?? 30 * 60_000} ms${last ? ` in ${last.status}` : ""}`);
    await sleep(intervalMs);
  }
}
