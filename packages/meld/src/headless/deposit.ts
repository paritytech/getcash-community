// Places a headless order bound to the burner and maps it to a core DepositChannel. The burner is
// the deposit address; the buyer pays in the card form or by a bank transfer.

import type { DepositChannel, OpenChannelArgs } from "@getsome/core";
import type { MeldClientLike } from "../client";
import type { MeldQuoteRaw } from "../quote";
import { RESUME_WINDOW_MS } from "../session";
import type { HeadlessClient } from "./client";
import { BANK_REFERENCE } from "./payment";
import type { HeadlessOption, HeadlessOrder } from "./types";

export interface HeadlessOrders {
  readonly placeOrder: HeadlessClient["placeOrder"];
  /** Gets each order. A card order holds a payment credential: keep it in memory only. */
  readonly onOrder: (order: HeadlessOrder, option: HeadlessOption) => void;
}

/** One burner has at most one order, so the key is made from the burner's address alone. */
export const orderKeyOf = (walletAddress: string): string => `getcash-order-${walletAddress}`;

/** The option of a quote line, with the values the quote was asked with. */
export function optionOf(raw: MeldQuoteRaw): HeadlessOption {
  const { provider, context } = raw;
  return {
    provider: provider.serviceProvider,
    country: context.country,
    fiat: context.fiat,
    sourceAmount: provider.sourceAmount,
    destinationCurrencyCode: context.token.meldCurrencyCode,
    paymentMethodType: context.method,
  };
}

export async function requestHeadlessDeposit(
  orders: HeadlessOrders,
  args: OpenChannelArgs,
): Promise<DepositChannel> {
  const raw = args.quote.raw as MeldQuoteRaw | undefined;
  if (!raw?.provider || !raw.context) {
    throw new Error("A headless order needs a Meld quote (missing raw provider/context)");
  }
  const option = optionOf(raw);
  const order = await orders.placeOrder({
    ...option,
    idempotencyKey: orderKeyOf(args.destAddress),
    walletAddress: args.destAddress,
  });
  orders.onOrder(order, option);
  const payBy = order.surface === "bank" ? order.expiresAt : undefined;
  return {
    depositChannelId: order.fundingRequestId,
    deposit: {
      address: args.destAddress,
      amount: args.quote.source.amount,
      formatted: args.quote.source.formatted,
      assetSymbol: args.quote.source.assetSymbol,
      expiresAt: payBy ?? Date.now() + RESUME_WINDOW_MS,
    },
  };
}

/** What a request record keeps of its order: enough to send the same order call again. */
export interface HeadlessOrderRecord {
  readonly option: HeadlessOption;
  /** A bank transfer's reference. The provider traces a late transfer with it. */
  readonly reference?: string;
}

export function orderRecordOf(order: HeadlessOrder, option: HeadlessOption): HeadlessOrderRecord {
  const reference = order.surface === "bank" ? order.instructions[BANK_REFERENCE] : undefined;
  return { option, ...(reference === undefined ? {} : { reference }) };
}

export interface HeadlessResume {
  readonly fundingRequestId: string;
  readonly option: HeadlessOption;
  /** The burner's address. */
  readonly walletAddress: string;
}

/** The adapter can still give a payment surface in these states. */
const PAYABLE = new Set(["created", "session_opened"]);

/**
 * The order of an open request, to pay it now. Null when it can no longer be paid here.
 *
 * A bank order gives its details from the request's status. A card order, and an order with no
 * known outcome, repeat the order call with the burner's key. A new key is never made.
 */
export async function resumeHeadlessOrder(
  ports: Pick<HeadlessOrders, "placeOrder"> & Pick<MeldClientLike, "getStatus">,
  { fundingRequestId, option, walletAddress }: HeadlessResume,
): Promise<HeadlessOrder | null> {
  const status = await ports.getStatus(fundingRequestId);
  if (!PAYABLE.has(status.status)) return null;
  if (status.surface === "bank" && status.status === "session_opened") {
    const { paymentInstructions: instructions, expiresAt } = status;
    if (instructions === undefined) return null;
    const payBy = expiresAt === undefined ? {} : { expiresAt };
    return { fundingRequestId, surface: "bank", instructions, ...payBy };
  }
  return ports.placeOrder({ ...option, idempotencyKey: orderKeyOf(walletAddress), walletAddress });
}
