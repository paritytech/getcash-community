// The exact payment: a provider that quoted a fixed figure, a fiat sale through Meld, is paid that
// figure from the key on Asset Hub and nothing else. What the sale landed above it stays on the
// key. A direct withdrawal's destination is paid the same way, a figure sized at all the key
// holds but the payment's cost (`emptiesKey`).
//
// NEVER TWICE. The key keeps funds after this payment, so its balance alone cannot say the payment
// went out. The nonce says it instead. The key signs nothing on Asset Hub before this payment (the
// sale reaches it by XCM, which spends no nonce), so every attempt is signed at one nonce, marked
// in flight before the broadcast, and a second copy is stale. A key past that nonce was paid from:
// the payment stands when the balance fell by at least the amount. A key past it that did not fall
// that far, or past it with nothing in flight, is not decided here. The run stops for a human
// rather than risk paying twice. A payment that empties the key is read from what the key still
// holds instead: under half the amount it is out, and otherwise the chain refused it.
//
// A transfer the chain refused at dispatch spent its nonce and moved nothing, so the next attempt
// takes the next one. A dry run before every broadcast keeps that rare.
//
// DONE AT THE BEST BLOCK. The payment resolves once a best block holds it, and that block is kept
// on the state for the driver to watch until it is final (inclusion.ts). The attempt stays in
// flight meanwhile, so one whose block is replaced is found unpaid at its nonce and goes out
// again there: still one nonce, still never twice.

import type { PolkadotSigner } from "polkadot-api";
import { TOKENS, type TokenSpec } from "@getsome/core";
import {
  asLocation,
  describeDispatchError,
  includedInBlock,
  isStable,
  priceNativeFeeIn,
  signedOrigin,
  type Location,
} from "@getsome/funding";
import { bounded } from "./bounded";
import type { AssetHubApi } from "./fees";
import { seenAtBest, type SeenBlock } from "./inclusion";
import { mayStillLand, PAY_MORTAL_PERIOD } from "./mortality";
import { AT_BEST } from "./paseo";
import { MAX_REJECTIONS, WithdrawRejectedError } from "./tick";

/** Headroom on the payment's fee estimate, percent. */
export const PAY_FEE_HEADROOM_PCT = 25;

/** The least a sale's key must hold of `token` once the provider is paid for the worker to send it
 *  home, base units: a whole unit of a stable, a tenth of the native. Below it the fees of the way
 *  back take most of it, and it stays on the key. */
export const residueReturnFloor = (token: TokenSpec): bigint => {
  const unit = 10n ** BigInt(token.decimals);
  return isStable(token.symbol) ? unit : unit / 10n;
};

/** A pallet-assets token that pays its own fee: its symbol, its id and the location the fee is
 *  charged and priced under. */
interface FeeAsset {
  symbol: string;
  assetHubId: number;
  location: Location;
}

/** `token` as the asset the key pays in and is charged in, a stable or dotUSD; null for the
 *  native. Any other pallet-assets token cannot pay its own fee, so no payment is made in it. */
function feeAssetOf(token: TokenSpec): FeeAsset | null {
  const { symbol, assetHubId } = token;
  if (assetHubId === undefined) return null;
  if (!isStable(symbol) && assetHubId !== TOKENS.DOTUSD.assetHubId) {
    throw new Error(`no exact payment can be made in ${symbol}`);
  }
  return { symbol, assetHubId, location: asLocation(token.location) };
}

/** Cross-tick memory for the payment. The driver persists it; `payExactOnce` mutates it. */
export interface ExactPayState {
  /** The nonce the payment is signed at: the key's first on Asset Hub, one further for each
   *  attempt the chain refused at dispatch. */
  nonce: number;
  /** An attempt at `nonce` may have left: set before its broadcast. */
  inFlight: boolean;
  /** The key's balance in the token when that attempt left, base units. */
  balanceBefore: string | null;
  /** The block that attempt is anchored at: it can land only within PAY_MORTAL_PERIOD blocks of
   *  it, so once the finalized chain is past that with the nonce unmoved, it never will. */
  anchor?: number | null;
  /** Refusals at dispatch so far. */
  rejections: number;
  /** The best block the payment was seen in, kept until the finalized chain settles it, with no
   *  hash for one whose answer was lost. Absent before any, and once it is final. */
  seen?: SeenBlock | null;
}

export const freshExactPayState = (): ExactPayState => ({
  nonce: 0,
  inFlight: false,
  balanceBefore: null,
  anchor: null,
  rejections: 0,
});

/**
 * Terminal: whether the key paid cannot be told from the chain, so nothing more is sent from it.
 * The key signed on Asset Hub past the payment's nonce and its balance does not show the payment,
 * or it signed with no payment in flight at all.
 */
export class PaymentUnresolvedError extends Error {
  constructor(readonly detail: string) {
    super(`the payment cannot be confirmed, and is not sent again: ${detail}`);
    this.name = "PaymentUnresolvedError";
  }
}

export interface ExactPayInput {
  assetHubApi: AssetHubApi;
  /** The key: its Asset Hub SS58 and its signer. */
  key: { address: string; signer: PolkadotSigner };
  /** The account paid, SS58: a provider's deposit address, or a withdrawal's destination. */
  to: string;
  /** Exactly what it is paid, base units of `token`. */
  amount: bigint;
  /** The token the key holds and pays in: the native, or a stable or dotUSD, which pays the
   *  transfer's fee itself. */
  token: TokenSpec;
  /** The amount is all the key holds of `token` but the payment's cost, so a key past the
   *  payment's nonce is read from what it still holds (`exactPaymentShows`). */
  emptiesKey?: boolean;
  tickTimeoutMs: number;
  submitTimeoutMs: number;
  signOptions?: Record<string, unknown>;
  /** The number of the block `signOptions` anchors the payment at. */
  anchorNumber?: number;
  /** The key's balance in `token` and its nonce on Asset Hub, at the best head. */
  readKey: () => Promise<{ free: bigint; nonce: number }>;
  /** The finalized head's number on Asset Hub. */
  readFinalizedNumber?: () => Promise<number>;
  /** Runs before the broadcast, so the driver can persist the attempt about to be made. */
  onBeforeSubmit?: () => Promise<void> | void;
  onTx?: (info: { call: "pay"; txHash: string; block?: number; ok: boolean }) => void;
}

/** The transfer: `amount` of `token` to `to`, the key kept alive with what is left. */
export function buildExactPay(api: AssetHubApi, to: string, amount: bigint, token: TokenSpec) {
  const target = { type: "Id" as const, value: to };
  if (token.assetHubId === undefined) {
    return api.tx.Balances.transfer_keep_alive({ dest: target, value: amount });
  }
  return api.tx.Assets.transfer_keep_alive({ id: token.assetHubId, target, amount });
}

/** The options a payment in `token` is signed and priced with: a stable or dotUSD charges the fee
 *  in itself, the native needs nothing. */
const feeOptionsOf = (token: TokenSpec): Record<string, unknown> => {
  const asset = feeAssetOf(token);
  return asset === null ? {} : { asset: asset.location };
};

/**
 * What paying `amount` of `token` to `to` costs the key beyond the amount: the transfer's fee with
 * headroom, priced into a stable or dotUSD through its pool, and what the key keeps to stay alive:
 * the existential deposit in the native, the asset's min_balance otherwise, read live.
 */
export async function exactPaymentCost(
  api: AssetHubApi,
  from: string,
  to: string,
  amount: bigint,
  token: TokenSpec,
): Promise<bigint> {
  const asset = feeAssetOf(token);
  const feeNative = await buildExactPay(api, to, amount, token).getEstimatedFees(
    from,
    feeOptionsOf(token) as never,
  );
  const [fee, keep] = await Promise.all([
    asset === null ? feeNative : priceNativeFeeIn(api, asset.location, feeNative, asset.symbol),
    asset === null ? api.constants.Balances.ExistentialDeposit() : minBalanceOf(api, asset),
  ]);
  return (fee * BigInt(100 + PAY_FEE_HEADROOM_PCT)) / 100n + keep;
}

/**
 * The least the key must hold of `token` on Asset Hub to pay `amount` to `to`: the amount and the
 * payment's cost. The sale is held to it before anything leaves People.
 */
export const exactPaymentFloor = async (
  api: AssetHubApi,
  from: string,
  to: string,
  amount: bigint,
  token: TokenSpec,
): Promise<bigint> => amount + (await exactPaymentCost(api, from, to, amount, token));

/** The asset's `min_balance` on Asset Hub, below which an account of it is reaped. */
async function minBalanceOf(api: AssetHubApi, asset: FeeAsset): Promise<bigint> {
  const details = await api.query.Assets.Asset.getValue(asset.assetHubId);
  if (details === undefined) throw new Error(`${asset.symbol} is not an asset on Asset Hub`);
  return details.min_balance;
}

/**
 * Whether the key, read at one head, shows the payment out: past the payment's nonce with its
 * balance down by at least the amount. A payment that empties the key shows in what is left, under
 * half the amount, so that neither a deposit since nor a fee over its estimate changes the reading
 * (`exitRan` in tick.ts).
 */
export const exactPaymentShows = (
  key: { free: bigint; nonce: number },
  state: Pick<ExactPayState, "nonce" | "balanceBefore">,
  amount: bigint,
  emptiesKey = false,
): boolean =>
  key.nonce > state.nonce &&
  (emptiesKey ? key.free < amount / 2n : BigInt(state.balanceBefore ?? "0") - key.free >= amount);

/**
 * An attempt the chain included and refused: its nonce is spent and nothing moved, so the next
 * attempt is signed at `nextNonce`. Throws a WithdrawRejectedError at MAX_REJECTIONS.
 */
function refused(state: ExactPayState, nextNonce: number, reason: string): never {
  state.nonce = nextNonce;
  state.inFlight = false;
  state.balanceBefore = null;
  state.anchor = null;
  state.seen = null;
  state.rejections += 1;
  if (state.rejections >= MAX_REJECTIONS) throw new WithdrawRejectedError("pay", reason);
  throw new Error(`payment rejected: ${reason}`);
}

/**
 * What the key's nonce says about the payment: `paid` once the key signed past the payment's nonce
 * and shows the payment out, `open` while the key still stands at it. A payment that empties the
 * key and does not show past its nonce was refused, as `refused` has it. Throws
 * PaymentUnresolvedError for anything else.
 */
function judge(
  key: { free: bigint; nonce: number },
  state: ExactPayState,
  { amount, emptiesKey }: Pick<ExactPayInput, "amount" | "emptiesKey">,
): "paid" | "open" {
  if (key.nonce > state.nonce) {
    if (!state.inFlight) {
      throw new PaymentUnresolvedError(
        `the key is at nonce ${key.nonce} on Asset Hub, and no payment was in flight at ${state.nonce}`,
      );
    }
    if (exactPaymentShows(key, state, amount, emptiesKey)) return "paid";
    if (emptiesKey) {
      refused(state, key.nonce, `the key still holds ${key.free} of the ${amount} it pays`);
    }
    const fell = BigInt(state.balanceBefore ?? "0") - key.free;
    throw new PaymentUnresolvedError(
      `the key signed at nonce ${state.nonce} and its balance fell by ${fell}, less than the ${amount} it pays`,
    );
  }
  // The best head can fall behind for a moment when a block with the key's last transaction is
  // dropped. Nothing is sent meanwhile, and the next tick reads again.
  if (key.nonce < state.nonce) {
    throw new Error(
      `the key is at nonce ${key.nonce} on Asset Hub, behind the payment's ${state.nonce}`,
    );
  }
  return "open";
}

/**
 * A payment whose answer was lost and which the key shows paid at the best head: no block is
 * known, so the driver watches it from that head until the finalized chain shows it too. True,
 * for the caller to answer with.
 */
async function watchedFromBest(
  input: Pick<ExactPayInput, "assetHubApi" | "tickTimeoutMs">,
  state: ExactPayState,
): Promise<true> {
  state.seen ??= await seenAtBest(input.assetHubApi, input.tickTimeoutMs);
  return true;
}

/**
 * Whether an attempt that may already have left did land, from the chain alone. The rail leg asks
 * this before the provider: a provider that already saw the funds may have closed the order, and
 * its record would then read as a sale that was never paid. False with nothing in flight, and
 * while the key still stands at the payment's nonce; throws PaymentUnresolvedError as the payment
 * itself would. An attempt still unlanded once the finalized chain is past its mortality can never
 * land: it is no longer in flight, and the payment is free to go again or to stand down.
 */
export async function exactPaymentLanded(
  input: Pick<
    ExactPayInput,
    "assetHubApi" | "readKey" | "readFinalizedNumber" | "amount" | "emptiesKey" | "tickTimeoutMs"
  >,
  state: ExactPayState,
): Promise<boolean> {
  if (!state.inFlight) return false;
  const key = await bounded(input.readKey(), input.tickTimeoutMs, "key read");
  if (judge(key, state, input) === "paid") return watchedFromBest(input, state);
  const anchor = state.anchor ?? null;
  if (anchor !== null && input.readFinalizedNumber !== undefined) {
    const finalized = await bounded(
      input.readFinalizedNumber(),
      input.tickTimeoutMs,
      "finalized head read",
    );
    if (!mayStillLand(anchor, finalized)) {
      // Read again after the finalized head, so the best head holds every block the attempt
      // could have landed in.
      const again = await bounded(input.readKey(), input.tickTimeoutMs, "key read");
      if (judge(again, state, input) === "paid") return watchedFromBest(input, state);
      state.inFlight = false;
      state.balanceBefore = null;
      state.anchor = null;
    }
  }
  return false;
}

/**
 * Resolves once the payment is on chain: sent now, or sent earlier and its answer lost. Throws
 * PaymentUnresolvedError when that cannot be told, a WithdrawRejectedError once the chain refused
 * it MAX_REJECTIONS times, and anything else as transient.
 */
export async function payExactOnce(input: ExactPayInput, state: ExactPayState): Promise<void> {
  const key = await bounded(input.readKey(), input.tickTimeoutMs, "key read");
  if (judge(key, state, input) === "paid") {
    await watchedFromBest(input, state);
    return;
  }

  const tx = buildExactPay(input.assetHubApi, input.to, input.amount, input.token);
  const dr = await bounded(
    input.assetHubApi.apis.DryRunApi.dry_run_call(
      signedOrigin(input.key.address) as never,
      tx.decodedCall as never,
      5,
      AT_BEST,
    ),
    input.tickTimeoutMs,
    "payment dry run",
  );
  if (!dr.success) throw new Error("not submitted: Asset Hub would not dry-run the payment");
  if (!dr.value.execution_result.success) {
    const reason = describeDispatchError(dr.value.execution_result.value.error);
    throw new Error(`not submitted: the payment fails on Asset Hub: ${reason}`);
  }

  // Marked before the driver persists and before the broadcast, so an attempt whose answer is
  // lost, or whose worker dies mid flight, is still known to have maybe left.
  if (!state.inFlight) state.balanceBefore = key.free.toString();
  state.inFlight = true;
  // The newest attempt's anchor: an earlier one at this nonce lands no later than this one can.
  state.anchor = input.anchorNumber ?? state.anchor ?? null;
  await input.onBeforeSubmit?.();
  const res = await includedInBlock(
    tx.signSubmitAndWatch(input.key.signer, {
      ...feeOptionsOf(input.token),
      ...input.signOptions,
      nonce: state.nonce,
      mortality: { mortal: true, period: PAY_MORTAL_PERIOD },
    } as never),
    input.submitTimeoutMs,
    "payment submit",
  );
  input.onTx?.({ call: "pay", txHash: res.txHash, block: res.block?.number, ok: res.ok });
  if (res.ok) {
    // In a best block the chain may yet replace: the driver watches it until it is final. The
    // attempt stays in flight, so one whose block is replaced goes out again at the same nonce.
    state.seen = { number: res.block.number, hash: res.block.hash };
    return;
  }
  refused(state, state.nonce + 1, describeDispatchError(res.dispatchError));
}
