// Places a headless order bound to the burner and maps it to a core DepositChannel. The burner is
// the deposit address; the buyer pays in the card form or by a bank transfer.

import type { DepositChannel, OpenChannelArgs } from "@getsome/core";
import type { MeldQuoteRaw } from "../quote";
import { RESUME_WINDOW_MS } from "../session";
import type { HeadlessClient } from "./client";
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
