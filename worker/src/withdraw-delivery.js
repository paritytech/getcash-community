// A direct withdrawal off the PSM tier lands on the key's own Asset Hub account, and the key pays
// the destination from it with one signed transfer: everything it holds but the transfer's cost.

import { depositTokenOf, recordedRoute } from "@getsome/funding";
import {
  addressOf,
  DEFAULT_WITHDRAW_TICK_TIMEOUT_MS,
  exactPaymentCost,
  PaymentUnresolvedError,
  readDestinationBalance,
} from "@getsome/withdraw";
import { paseo_next_v2 } from "@polkadot-api/descriptors";
import { exactPaymentOut, payRailExact } from "./providers.js";
import { asBig, bounded, connectChain } from "./shared.js";

export const destinationOf = (record) => addressOf(record.landingHex);

/** What the key's transfer sends, base units of the landing token. 0 before it is sized. */
export const deliveryAmountOf = (record) => asBig(record.leg?.amount, 0n);

export function delivered(record) {
  record.leg = { ...record.leg, paid: true };
  record.landed = true;
  record.done = true;
  record.phase = "done";
  delete record.failure;
  delete record.failedAt;
  delete record.lastError;
}

/** The finalized chain's word on the transfer. Final, and the landing it spent is final too;
 *  gone, and the job is live again. */
export function transferSettled(record, outcome) {
  if (outcome === "final") {
    record.state = { ...record.state, xcmBlock: null, xcmHash: null };
    return;
  }
  record.done = false;
  record.phase = "deliver";
}

async function sizeDelivery(record, to) {
  const token = depositTokenOf(recordedRoute(record));
  const client = await connectChain(record.assetHubGenesis, "asset hub");
  try {
    const assetHubApi = client.getTypedApi(paseo_next_v2);
    const held = await bounded(
      readDestinationBalance(assetHubApi, record.keyPublicKeyHex, token.assetHubId),
      DEFAULT_WITHDRAW_TICK_TIMEOUT_MS,
      "key read on asset hub",
    );
    const cost = await bounded(
      exactPaymentCost(assetHubApi, record.keyAddress, to, held, token),
      DEFAULT_WITHDRAW_TICK_TIMEOUT_MS,
      "transfer cost",
    );
    return held - cost;
  } finally {
    client.destroy();
  }
}

async function deliver(record, engine) {
  const to = destinationOf(record);
  const { exact } = record.leg;
  // An attempt that may still land keeps its amount and its nonce.
  if (!exact.inFlight) {
    const amount = await sizeDelivery(record, to);
    const least = BigInt(record.minLanding);
    if (amount < least) {
      // A landing in a block the chain may still replace can be off the key for a moment.
      if (engine.messageUnsettled(record)) throw new Error("waiting for the landing to be final");
      engine.fail(
        record,
        "unfundable",
        `the key can send on ${amount}, below the ${least} the withdrawal is held to`,
      );
      return;
    }
    record.leg = { ...record.leg, amount: amount.toString() };
  }
  await payRailExact(record, to, deliveryAmountOf(record), exact, {
    onBeforeSubmit: engine.save,
    onTx: (info) => record.txs.push(info),
  });
  delivered(record);
}

/**
 * One pass over a delivery whose transfer is not out: the message leg until the funds are on the
 * key, then the transfer, at the best block. `engine` lends `tickMessageLeg`, `messageUnsettled`,
 * `fail` and `save`.
 */
export async function tickDelivery(record, nowMs, engine) {
  try {
    // Asked first: an attempt in flight can land as soon as the funds are back on the key, and
    // the message leg would then wait for an arrival that already left it.
    if (await exactPaymentOut(record, deliveryAmountOf(record), record.leg.exact)) {
      delivered(record);
      return;
    }
    if (!record.landed || engine.messageUnsettled(record)) {
      await engine.tickMessageLeg(record, nowMs);
    }
    if (!record.landed || record.phase === "failed") return;
    record.phase = "deliver";
    await deliver(record, engine);
  } catch (error) {
    if (!(error instanceof PaymentUnresolvedError)) throw error;
    engine.fail(record, "unresolved", error.message);
  }
}
