// What the withdrawal's journey says: the band under the timeline per phase, the wait before it,
// and the list's words for a sale before its balance is asked.

import { saleAwaitingDeposit, type WithdrawalRecord } from "../../funding/requests/model";
import { delay, normal, type TimelineMessage } from "../../funding/timeline/route";
import { waitingForRoom } from "./phases";

/** What a fiat sale waits on before its balance is asked: the seller's KYC with the provider. */
export const SALE_KYC_LABEL = "Waiting for you to finish with the provider";

/** A fiat sale past KYC whose balance is not asked yet: its screen asks, so the list sends the
 *  seller there. */
export const SALE_READY_LABEL = "Verified. Open it to pay from your balance";

export const WAITING_FOR_PAYMENT = "Waiting for your payment";
/** The funding product is approved without a sheet, so a requested payment is processing. */
export const PAYMENT_PROCESSING = "Your payment is being processed";
export const CANCELLED_TEXT = "This withdrawal was cancelled.";

/** The band before the first milestone. A sale asks the balance only once the provider knows
 *  where the funds go. */
export function waitingText(record: WithdrawalRecord): string {
  if (saleAwaitingDeposit(record)) return SALE_KYC_LABEL;
  return record.payment.requestedAt === undefined ? WAITING_FOR_PAYMENT : PAYMENT_PROCESSING;
}

const CONVERTING = "Converting your CASH";
const CONVERSION_DELAYED =
  "The conversion is taking longer than usual. It will continue automatically.";
const RAIL_DELAYED = "Your CASH is ready and waiting for the network to confirm it";
const WAITING_FOR_ROOM = "Waiting for room to redeem your CASH. It will continue automatically.";

/** The band per phase: the conversion and the arrival a crypto withdrawal goes through, and the
 *  payment provider a sale does. */
function phaseText(record: WithdrawalRecord, index: number): string {
  const { route } = record;
  if (route === "crypto") {
    // The direct rail has no provider: its arrival ends with the funds on the destination.
    return index === 0 ? CONVERTING : `Sending your ${record.destination.asset} to your wallet`;
  }
  switch (index) {
    case 0:
      return CONVERTING;
    case 1:
      return "Moving your money to the payment provider";
    case 2:
      return "Handing your money to the payment provider";
    case 3:
      return "The provider is preparing your payout";
    default:
      return `Sending the money to your ${route}`;
  }
}

/** The band per phase: the rail's delay from the hand-off on, the conversion's before it, and
 *  the redeem's wait for the PSM's room in its place. */
export function withdrawalMessage(
  record: WithdrawalRecord,
  index: number,
  delayed: boolean,
): TimelineMessage {
  if (!delayed) return normal(phaseText(record, index));
  if (waitingForRoom(record)) return delay(WAITING_FOR_ROOM);
  return delay(index < 2 ? CONVERSION_DELAYED : RAIL_DELAYED);
}
