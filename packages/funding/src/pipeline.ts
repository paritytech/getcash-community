// The funding pipeline: converts the deposit delivered to the ephemeral on Asset Hub into the
// coinage underlying on the People chain with one extrinsic signed by the ephemeral, through the
// tier the request was quoted (route.ts) and never another. On the pool tier the deposit is the
// native: one program pays its own fees in native, exchanges the rest through the AssetConversion
// pool inside the XCM holding, and sends the result to the ephemeral's People address, by
// teleport or by reserve transfer as the network allows (cash-transfer.ts). On the PSM tier the
// deposit is the external (USDT): one batch mints CASH through the PSM and sends it, the dispatch
// fee and the XCM's own fees both paid in the external, the latter from an allowance the mint
// leaves on the burner and the program refunds the unspent part of (psm-batch.ts). The pool tier
// fed with a stable, USDC or USDT the PSM will not serve, is the stable pool tier: one program
// pays its fees in the stable as the PSM tier does, exchanges the stable for the native and the
// native for CASH inside the holding, and sends the CASH. On the dotUSD tier the deposit is the
// underlying itself, dotUSD: one program pays its fees in it and sends the rest, with nothing to
// exchange and so nothing to quote. The handoff session's funded gate takes over from there; this
// pipeline never touches the settle.
//
// EVERYTHING THE BURNER HOLDS IS CONVERTED AND MOVED. The burner serves one request and the claim
// sweeps its whole balance, so anything left behind is stranded. The program withdraws the full
// deposit minus its dispatch fee and converts everything the fees leave. The target decides when
// to convert, never how much. One exception, on the pool tier: a deposit the pool cannot absorb
// whole falls back to buying the target, and the surplus stays on the burner, recoverable with its
// secret. The PSM's rate is fixed, so on its tier the surplus simply lands as extra CASH; what its
// tier keeps back is the external's min_balance, which the burner's account must hold to survive
// the batch, and it stays there with the unspent fee allowance (psm-batch.ts). The stable pool
// tier keeps back the same, and falls back to the target as the native pool tier does.
//
// THE CLOCK STARTS WHEN FUNDS ARE SEEN, not when the run does. Waiting for a deposit has no
// natural bound, while the conversion after it does: a submitted program that never credits
// People is a fault.
//
// BALANCE-DRIVEN AND RE-ENTRANT: every tick reads the two balances and performs the next step; a
// reload resumes from chain state, never from memory. A cold re-entry during the XCM flight reads
// as await-native until the arrival; nothing is bought twice because no native is left behind.
//
// FAILURE CONTAINMENT: a tick that throws is retried on the next tick; only the overall timeout, a
// detected arrival shortfall and the PSM's third refusal are terminal. Before the program is paid
// for, both chains run it in a dry run, and one that would fail, trap assets or land short is not
// submitted. A program rejected at inclusion anyway rolls back whole and costs its dispatch fee,
// and the next tick re-prices and retries. Chain reads are lazy: the gating quote or fee estimate
// only when the decision needs it, the dry run only at the submitting step.
//
// THE SUBMIT WAITS FOR INCLUSION; THE ARRIVAL IS READ AT PEOPLE'S BEST BLOCK. The submit
// resolves once the program is in a best block with its outcome, so a conversion holds the tick
// for one inclusion at most. The deposit is read at Asset Hub's best block, whoever sent it. A
// conversion built on it sits in a later block of the same chain, so a fork that takes the
// deposit takes the conversion too, and the deposit is read again before anything goes out; a
// transfer a fork drops lands again, from the transaction pool or the sender's own retry. The run
// is done, and the claim registered, as soon as People's best block holds the target. A shortfall
// ends the run, so it is confirmed at People's finalized block. A submit whose answer was lost is
// settled from the chain: the nonce unmoved means nothing landed and the same nonce may go out
// again. A best block can be replaced, so the block the program landed in is kept, with its
// hash, through done, until the chain is final past it: the finalized chain holding another
// hash at that height means the program was dropped, People drops the arrival with it, and it
// goes out again under the same nonce. The nonce cannot tell the two apart: the conversion
// empties the burner, the account is reaped, and a reaped account's nonce starts over. The
// driver keeps ticking a done run until its conversion is final, and takes the done back when
// the block was dropped. A done run stays done while its block stands, whatever the host has
// since taken off People; only a program sent again starts the arrival over. Once a claim is
// registered the host takes the CASH off People as it lands, so what People holds is no verdict
// on the conversion any more: any growth past the pre-send balance is the arrival, never a
// shortfall, and the host's word on the claim ends the run.
//
// A PSM REFUSAL IS RETRIED THREE TIMES, THEN HELD. A mint the PSM refuses (the pair paused, or the
// mint over its ceiling) is tried again on the next tick, and the third refusal stops the run with
// FundingHeldError: the deposit stays on the burner, recoverable through its secret, until a
// resume with a fresh counter. Never the pool instead: the tier was quoted and committed, and
// converting at a rate the buyer did not agree to is worse than waiting. Only the PSM's own
// refusals count; a transport error or a timeout is retried as any other, without limit.
//
// THE SAME PAID REJECTION THREE TIMES IN A ROW HOLDS THE RUN. A program rejected at inclusion
// costs its dispatch fee. After MAX_PROGRAM_REJECTIONS rejections with the same answer the run
// is held with the deposit on the burner, as a PSM refusal holds it. A different answer, or a
// program that lands, starts the count over. A dry run's refusal costs nothing and is not counted.
// Nor is an exchange that missed a floor the slippage share raised above the target: the pool
// moved, and the next tick takes a fresh quote.
//
// THE DISPATCH FEE IS PRICED ON THE PROGRAM THAT GOES OUT. The fee is taken before the program
// runs, for the declared weight, and the unused part comes back after it. The stable tiers keep
// that much out of the conversion. The fee grows with the transaction's length, so the gate's
// stand-in can price it short. The submit prices the program it sends and builds it again when
// the figure moved. A charge above what was kept leaves the account under min_balance, and the
// withdrawal sweeps the rest of the fee asset into the holding. The transfer names the CASH and
// leaves the rest there. The refund deposits it back with the unspent allowance, which keeps the
// account alive. The fee's margin is kept with it while the rest still covers the target
// (`leftToConvert`), so a charge a little above the price is paid from the margin.
//
// A TRAP IS FOUND FROM STORAGE, NOT FROM EVENTS. The program names the burner as the claimer of
// whatever it leaves in People's holding, so a deposit that fails there traps the CASH sent, less
// the fee People charged before the failure, under the burner's own origin. While the submit is in
// a block and People shows nothing arrived, one read of AssetTraps at People's finalized block, tried
// against every amount from the one sent down by the fee earmark, says whether the CASH is there
// (trap.ts). FundingTrappedError then ends the run as a recovery, never as a timeout, and nothing
// is converted twice: the trap waits for the burner's claim.

import {
  assetHubAssetLocation,
  sendableNative,
  TOKENS,
  type SendableNativeOptions,
} from "@getsome/core";
import { paseo_next_v2 } from "@polkadot-api/descriptors";
import type {
  HexString,
  PolkadotClient,
  PolkadotSigner,
  Transaction,
  TxEventsPayload,
  TypedApi,
} from "polkadot-api";
import type { CashTransfer } from "./cash-transfer";
import { describeDispatchError, psmRefusalKind, type PsmRefusalKind } from "./dispatch-error";
import {
  buildFundingProgram,
  buildStableFundingProgram,
  destinationEarmark,
  dryRunFundingProgram,
  estimateFundingProgramFees,
  estimateStableProgramFees,
  priceDispatchFee,
  ProgramRejectedError,
  withFeeMargin,
  type PeopleApi,
  type Pool,
  buildDotUsdFundingProgram,
  estimateDotUsdProgramFees,
  dotUsdTxOptions,
  type StableLegFees,
} from "./funding-program";
import {
  buildPsmBatch,
  dryRunPsmBatch,
  estimatePsmBatchFees,
  psmBatchTxOptions,
  psmMintOut,
  sizePsmMint,
  type PsmBatchFees,
  type PsmRoute,
} from "./psm-batch";
import {
  depositTokenOf,
  isStablePoolRoute,
  type ConversionRoute,
  type StablePoolRoute,
} from "./route";
import { asLocation, stableTxOptions } from "./stable";
import { findTrap, trapScanSpan } from "./trap";

type AssetHubApi = TypedApi<typeof paseo_next_v2>;
type AssetLocation = Parameters<AssetHubApi["query"]["AssetConversion"]["Pools"]["getValue"]>[0][0];

/** The step a tick performs or waits in. 'await-native' waits for the deposit the route expects,
 *  the native on the pool tier and the external on the PSM tier; 'swap' submits the one
 *  transaction that converts it and sends the result, an exchange or a mint; 'await-arrival'
 *  holds until that XCM has credited People in a best block. The two names predate the PSM tier
 *  and are persisted in TopUpRecord and the worker's job blob, so they keep their names and
 *  widen their meaning. */
export type FundingStep = "await-native" | "swap" | "await-arrival" | "done";

/** Extra underlying bought to cover the destination's execution fee, the one fee paid in the
 *  underlying. The remote RefundSurplus returns what it does not consume, so an over-buy lands as
 *  extra underlying. Fallback when the caller passes no live estimate (estimateDestinationFeeCash),
 *  which is the primary source; 0.001 at 6 decimals, some twenty times the 43 base units People
 *  charges today at every amount, so it survives People's fee constants moving by an order of
 *  magnitude while over-buying a thousandth of a CASH when it does fire. */
export const DEFAULT_REMOTE_FEE_BUFFER = 1_000n;
/** Native the deposit carries beyond the pool quote for the program's own fees: dispatch, local
 *  execution and delivery. A sizing figure, not a reserve: everything the fees leave is converted.
 *  Fallback when the caller passes no live estimate; 0.02 at 10 decimals. Pool tier only: the
 *  PSM tier's fees come from its batch's live estimate. */
export const DEFAULT_KEEP_NATIVE_FOR_FEES = 200_000_000n;
/** Headroom the deposit is asked ABOVE the live pool quote, percent. Applied once, when the
 *  deposit is sized: the conversion gate checks the plain quote, so this is exactly how far the
 *  pool may move against the deposit between sizing and converting before it stops clearing the
 *  gate. The surplus is converted and claimed with the rest, so the buyer never receives less
 *  than the target and receives up to this much more. 1, as the worker converts on a dry run of
 *  the live pool and the headroom only covers the move between sizing and converting. Pool tier
 *  only: the PSM's rate does not move. */
export const DEFAULT_SLIPPAGE_PCT = 1;
/** The same headroom for the native the buyer sends straight to the burner on Asset Hub. The funds
 *  land as soon as they are sent, so the pool has only that long to move, not the minutes or hours
 *  a swap or a bank transfer takes. */
export const DIRECT_SLIPPAGE_PCT = 1;
/** The headroom for a stable the buyer sends straight to the burner and the pools swap twice.
 *  Smaller: the native's price is in both swaps and cancels, so the ask moves only with the gap
 *  between the two pools. */
export const DIRECT_STABLE_SLIPPAGE_PCT = 0.5;
/** The headroom a direct deposit on `route` is asked with. */
export function directSlippagePct(route: ConversionRoute): number {
  return isStablePoolRoute(route) ? DIRECT_STABLE_SLIPPAGE_PCT : DIRECT_SLIPPAGE_PCT;
}
/** PSM refusals of the mint before the run is held. */
export const MAX_PSM_REFUSALS = 3;
/** Bound on a tick's chain reads (balances, pool quote, pool discovery). A transport that
 *  dies without rejecting leaves reads pending forever; unbounded, one such tick would
 *  freeze the loop silently, with no transient ever reported. */
export const DEFAULT_TICK_TIMEOUT_MS = 20_000;
/** Bound on a submitted extrinsic reaching a best block. Later ticks wait for the arrival, so
 *  this is the longest a conversion holds the tick. */
export const DEFAULT_INCLUSION_TIMEOUT_MS = 60_000;

export function bounded<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms / 1000}s`)), ms);
    work.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(timer);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });
}

/** Terminal: the XCM arrived but the destination fee exceeded remoteFeeBuffer, leaving the
 *  People balance below the settle target. */
export class FundingShortfallError extends Error {
  constructor(
    readonly arrived: bigint,
    readonly needed: bigint,
  ) {
    super(
      `funding shortfall: ${arrived} of ${needed} underlying arrived on People; ` +
        "the XCM remote fee exceeded remoteFeeBuffer; retry with a larger buffer",
    );
    this.name = "FundingShortfallError";
  }
}

/** Terminal for the conversion: the program left the CASH in People's trap, keyed to the burner,
 *  and a claim signed by the burner takes it back. The run turns into that recovery. */
export class FundingTrappedError extends Error {
  constructor(
    /** The CASH the trap holds, which the claim must name exactly. */
    readonly amount: bigint,
    /** The key People counts the trap under. */
    readonly key: HexString,
    /** The burner's public key, the claimer the program named. */
    readonly claimerHex: string,
  ) {
    super(`funding trapped: ${amount} underlying is in People's trap ${key}`);
    this.name = "FundingTrappedError";
  }
}

/** Paid rejections in a row with the same answer before the run is held. */
export const MAX_PROGRAM_REJECTIONS = 3;

/** How long after the program's block was found replaced an empty burner, with nothing on
 *  People, is taken as the deposit gone with it. A program the chain put back into a later block
 *  shows its CASH on People well within this. */
export const DEPOSIT_GONE_AFTER_MS = 60_000;

/** Terminal: the chain would not take the conversion. The run stops and the deposit stays on the
 *  burner, recoverable through its secret; it is not sent through the pool instead.
 *
 *  Either the PSM was unavailable for MAX_PSM_REFUSALS ticks — paused, or over its ceiling — where
 *  a resume with a fresh counter tries again once the ceiling has been raised; or it refused the
 *  swap as quoted, where a resume replays the same frozen rate and amount and fails identically,
 *  and only a fresh quote can serve the buyer; or the program was rejected at inclusion with the
 *  same answer MAX_PROGRAM_REJECTIONS times in a row, each costing its dispatch fee. */
export class FundingHeldError extends Error {
  constructor(
    readonly reason: string,
    readonly kind: PsmRefusalKind | "rejected" = "unavailable",
  ) {
    super(
      kind === "will-not-serve"
        ? `funding held: the PSM will not mint this swap as quoted: ${reason}`
        : kind === "rejected"
          ? `funding held: the program was rejected ${MAX_PROGRAM_REJECTIONS} times in a row: ${reason}`
          : `funding held: the PSM refused the mint ${MAX_PSM_REFUSALS} times, last: ${reason}`,
    );
    this.name = "FundingHeldError";
  }
}

/** Not terminal: the deposit passed the gate, but the pool's quote for what the fees leave of it
 *  is under the target. Nothing was submitted, and a later tick converts once the price covers
 *  the target. */
export class FundingPriceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FundingPriceError";
  }
}

export interface FundingBalances {
  /** The deposit on Asset Hub in the asset the route expects: the native the burner can send on
   *  the pool tier, the external on the PSM tier, the stable on the stable pool tier. */
  depositAh: bigint;
  underlyingPeople: bigint;
}

export interface FundingTargets {
  /** What the settle claims (base units); the pipeline must land ≥ this on People. */
  settleAmount: bigint;
  /** The deposit the conversion needs RIGHT NOW, its own fees included: the conversion gate. On
   *  the pool tier the plain quote for settle+buffer plus keepNativeForFees, no headroom; on the
   *  PSM tier the mint that pays out settle+buffer and the XCM's fees, plus the dispatch fee in
   *  the external; on the stable pool tier the plain two-hop quote plus the same fees. */
  depositNeeded: bigint;
}

/** Pure next-step decision from observed balances. */
export function decideStep(b: FundingBalances, t: FundingTargets): FundingStep {
  if (b.underlyingPeople >= t.settleAmount) return "done";
  if (b.depositAh >= t.depositNeeded) return "swap";
  return "await-native";
}

/** The native pool of each pallet-assets asset, in the order asked, named by its exact key: the
 *  native's Location, then the asset's. Anyone can add a pool to the table, so it is never
 *  searched; one read of those keys confirms the pools exist. */
export async function discoverPools(
  api: AssetHubApi,
  underlyingAssetIds: readonly number[],
): Promise<Pool[]> {
  const native = asLocation(TOKENS.PAS.location);
  const pools = underlyingAssetIds.map((assetId): Pool => ({
    native,
    underlying: asLocation(assetHubAssetLocation(assetId)),
  }));
  const found = await api.query.AssetConversion.Pools.getValues(
    pools.map((pool) => [[pool.native, pool.underlying]]),
  );
  const missing = found.indexOf(undefined);
  if (missing !== -1) {
    throw new Error(
      `no native AssetConversion pool found for underlying asset ${underlyingAssetIds[missing]}`,
    );
  }
  return pools;
}

/** `discoverPools` for one underlying. */
export async function discoverPool(api: AssetHubApi, underlyingAssetId: number): Promise<Pool> {
  return (await discoverPools(api, [underlyingAssetId]))[0]!;
}

/** `amount` plus `slippagePct` of it: the headroom a deposit is asked with. */
export function withHeadroom(amount: bigint, slippagePct: number): bigint {
  return (amount * BigInt(Math.round((100 + slippagePct) * 100))) / 10_000n;
}

/** Fresh exact-IN quote: the underlying `nativeIn` buys right now. The funding program gives all
 *  the native the burner can send above its fees; this asks whether the pool can take that much.
 *
 *  `null` when the pool cannot price this much (too shallow for the amount): that is an
 *  answer about the pool, not a transport failure, so it is returned rather than thrown and
 *  the caller can size down instead of retrying the same question every tick. */
export async function quoteUnderlyingOut(
  api: AssetHubApi,
  pool: { native: AssetLocation; underlying: AssetLocation },
  nativeIn: bigint,
): Promise<bigint | null> {
  const quoted = await api.apis.AssetConversionApi.quote_price_exact_tokens_for_tokens(
    pool.native,
    pool.underlying,
    nativeIn,
    true,
  );
  return quoted === undefined ? null : quoted;
}

/** Fresh exact-out quote: the native that buys `underlyingOut` right now. What the conversion
 *  gate compares the burner's balance against; no headroom, so a deposit that carries any is
 *  admitted as long as the pool has not moved past it. */
export async function quoteNativeIn(
  api: AssetHubApi,
  pool: { native: AssetLocation; underlying: AssetLocation },
  underlyingOut: bigint,
): Promise<bigint> {
  const quoted = await api.apis.AssetConversionApi.quote_price_tokens_for_exact_tokens(
    pool.native,
    pool.underlying,
    underlyingOut,
    true,
  );
  if (quoted === undefined) {
    throw new Error("pool cannot quote this amount: insufficient liquidity");
  }
  return quoted;
}

/** The exact-out quote plus `slippagePct` headroom: what the deposit is ASKED for. The only
 *  place the headroom is applied (see DEFAULT_SLIPPAGE_PCT); the gate uses the plain quote. */
export async function quoteNativeInMax(
  api: AssetHubApi,
  pool: { native: AssetLocation; underlying: AssetLocation },
  underlyingOut: bigint,
  slippagePct: number,
): Promise<bigint> {
  return withHeadroom(await quoteNativeIn(api, pool, underlyingOut), slippagePct);
}

/** Native the ask carries on top of the headroom for a burner the chain keeps open: the
 *  existential deposit that stays on it, and the dispatch fee of the one attempt the chain may
 *  refuse before the pipeline holds that deposit back. The gate counts neither, so they stay out
 *  of keepNativeForFees. */
export async function keepAliveNative(api: AssetHubApi, dispatchNative: bigint): Promise<bigint> {
  return (await api.constants.Balances.ExistentialDeposit()) + dispatchNative;
}

/** The native budget the rail must deliver for `settleAmount` to be claimable on the pool tier:
 *  the pool quote for settle+buffer plus the headroom (DEFAULT_SLIPPAGE_PCT), plus the native
 *  the funding program spends on its own fees, plus `keepAliveNative` where the caller measured
 *  it. The single source of truth for app-side budget sizing; uses the same defaults as the
 *  pipeline.
 *
 *  No credit is netted off. Each request has its own burner, so there is nothing on it to
 *  net against, and a quote that shrinks itself against a balance the buyer cannot see is
 *  a quote they cannot check. */
export async function sizeNativeBudget(input: {
  client: PolkadotClient;
  underlyingAssetId: number;
  settleAmount: bigint;
  remoteFeeBuffer?: bigint;
  slippagePct?: number;
  keepNativeForFees?: bigint;
  keepAliveNative?: bigint;
}): Promise<bigint> {
  const keep = input.keepNativeForFees ?? DEFAULT_KEEP_NATIVE_FOR_FEES;
  const buyTarget = input.settleAmount + (input.remoteFeeBuffer ?? DEFAULT_REMOTE_FEE_BUFFER);
  const api = input.client.getTypedApi(paseo_next_v2);
  const pool = await discoverPool(api, input.underlyingAssetId);
  const nativeInMax = await quoteNativeInMax(
    api,
    pool,
    buyTarget,
    input.slippagePct ?? DEFAULT_SLIPPAGE_PCT,
  );
  return nativeInMax + keep + (input.keepAliveNative ?? 0n);
}

/** Fresh exact-out quote on the stable/native pool: the stable that buys `nativeOut` right now.
 *  `stablePool.underlying` is the stable. */
export async function quoteStableIn(
  api: AssetHubApi,
  stablePool: Pool,
  nativeOut: bigint,
): Promise<bigint> {
  const quoted = await api.apis.AssetConversionApi.quote_price_tokens_for_exact_tokens(
    stablePool.underlying,
    stablePool.native,
    nativeOut,
    true,
  );
  if (quoted === undefined) {
    throw new Error("stable pool cannot quote this amount: insufficient liquidity");
  }
  return quoted;
}

/** Fresh exact-in quote on the stable/native pool: the native `stableIn` buys right now, or null
 *  when the pool cannot price that much, as `quoteUnderlyingOut` answers. */
export async function quoteNativeOut(
  api: AssetHubApi,
  stablePool: Pool,
  stableIn: bigint,
): Promise<bigint | null> {
  const quoted = await api.apis.AssetConversionApi.quote_price_exact_tokens_for_tokens(
    stablePool.underlying,
    stablePool.native,
    stableIn,
    true,
  );
  return quoted === undefined ? null : quoted;
}

/** The plain two-hop exact-out quote: the native that buys `underlyingOut`, and the stable that
 *  buys that native. No headroom: the stable pool tier's gate compares the deposit against it. */
export async function quoteStableForUnderlying(
  api: AssetHubApi,
  pool: Pool,
  stablePool: Pool,
  underlyingOut: bigint,
): Promise<{ nativeIn: bigint; stableIn: bigint }> {
  const nativeIn = await quoteNativeIn(api, pool, underlyingOut);
  const stableIn = await quoteStableIn(api, stablePool, nativeIn);
  return { nativeIn, stableIn };
}

/** The stable the burner must hold so `stableIn` reaches the first exchange: the min_balance that
 *  stays on the burner and one cushion over every fee, as `psmDepositNeeded` asks. */
export function stableDepositNeeded(
  stableIn: bigint,
  fees: Pick<
    StableLegFees,
    "dispatchExternal" | "localExternal" | "deliveryExternal" | "minBalanceExternal"
  >,
): bigint {
  return (
    stableIn +
    fees.minBalanceExternal +
    withFeeMargin(fees.dispatchExternal + fees.localExternal + fees.deliveryExternal)
  );
}

/** Cross-tick memory for one conversion. The driver persists it between ticks; `tickOnce`
 *  mutates it in place. */
export interface TickState {
  /** Submits so far, rejected ones included. */
  attempts: number;
  /** PSM refusals of the mint so far, at the dry run or at inclusion; MAX_PSM_REFUSALS hold the
   *  run. A transport error or a timeout does not count. */
  psmRefusals: number;
  /** Set while the program is in a best block; holds the run in await-arrival. Released when
   *  that block is replaced. */
  xcmSubmitted: boolean;
  /** People balance before the submit left; arrival = growth above this. */
  peopleAtXcm: bigint;
  /** When the first tick saw funds (ms); null while the deposit is still awaited. */
  fundsSeenAt: number | null;
  /** When the deposit left the best chain after it was seen (ms): a fork took its block, with
   *  the conversion's when one went out. The run waits for it again; null once it is back, and
   *  while it never left. */
  depositLeftAt: number | null;
  /** When the program's block was first found replaced, while the burner has stayed empty and
   *  nothing has shown on People since (ms). Past DEPOSIT_GONE_AFTER_MS the deposit is taken as
   *  gone with it. Null otherwise. */
  replacedAt: number | null;
  /** When the latest read that found the burner's deposit account empty at the best block
   *  started (ms): the worker's own word that no deposit was there then. Null before any. */
  emptyReadAt: number | null;
  /** When the latest read that found money on that account, of any amount, started (ms). The
   *  later of this and `emptyReadAt` is what the latest read found. Null before any. */
  heldReadAt: number | null;
  /** The burner's nonce at the latest block before the last submit, kept until the chain's final
   *  word on it: with `xcmSubmitted` unset the answer is owed and a tick settles from the chain
   *  what became of the submit; set, the conversion's block going final lets it go. */
  nonceAtSubmit: number | null;
  /** The block the program was seen in and its hash, kept until the chain is final past it: the
   *  finalized chain holding that hash at that height makes the conversion final, another hash
   *  means the block was replaced. A lost answer settled as landed names the latest block with
   *  no hash; once the chain is final past it, the burner's finalized nonce, or else People's
   *  finalized block, says whether the program ran. Null once settled. */
  inclusionBlock: number | null;
  inclusionHash: string | null;
  /** The target was seen on People in a best block. The run stays done on it while the
   *  program's block stands, whatever the host has since taken off People; a block the chain
   *  replaced, or a program sent again, starts the arrival over. */
  arrived: boolean;
  /** Paid rejections in a row, with their answer in `lastRejection`. MAX_PROGRAM_REJECTIONS
   *  hold the run. A different answer starts over; a landed program clears both. */
  rejections: number;
  lastRejection: string | null;
  /** The CASH the submitted program sends to People, fee earmark included, which is the most a
   *  trap of it could hold: what the dry run received before the submit, then the conversion
   *  event's figure at inclusion. Null while nothing has been sent. */
  sentToPeople: bigint | null;
  /** What People charged the program in the pre-submit dry run: the most it charges a failing
   *  one, so the least a trap could hold is `sentToPeople` less this. */
  peopleFeeCash: bigint | null;
}

export const freshTickState = (): TickState => ({
  attempts: 0,
  psmRefusals: 0,
  xcmSubmitted: false,
  peopleAtXcm: 0n,
  fundsSeenAt: null,
  depositLeftAt: null,
  replacedAt: null,
  emptyReadAt: null,
  heldReadAt: null,
  nonceAtSubmit: null,
  inclusionBlock: null,
  inclusionHash: null,
  arrived: false,
  rejections: 0,
  lastRejection: null,
  sentToPeople: null,
  peopleFeeCash: null,
});

export interface TickOnceInput {
  api: AssetHubApi;
  /** People's api, for the dry run of the forwarded program before the submit. */
  peopleApi: PeopleApi;
  /** The tier the request was quoted, as recorded on it (recordedRoute); never decided here. */
  route: ConversionRoute;
  /** How the CASH moves to People, as the chains answered through `chooseCashTransfer`; never
   *  decided here. */
  transfer: CashTransfer;
  /** The native/CASH pool keys; discovered once and passed in. The pool tiers only. */
  pool?: Pool;
  /** The stable/native pool keys, `underlying` being the stable; discovered once and passed in.
   *  The stable pool tier only. */
  stablePool?: Pool;
  /** The burner, passed as address and signer. */
  address: string;
  signer: PolkadotSigner;
  beneficiaryHex: string;
  settleAmount: bigint;
  peopleParaId: number;
  assetHubParaId: number;
  remoteFeeBuffer: bigint;
  /** Native pool tier only; the stable tiers price their fees live in the stable. */
  keepNativeForFees: bigint;
  /** Pool tiers only. On the stable pool tier it also bounds the first exchange's floor. */
  slippagePct: number;
  /** PSM, stable pool and dotUSD tiers: the deposit the buyer was asked for, frozen at quote
   *  time. The gate checks for exactly this rather than re-pricing the fees, since re-pricing
   *  moves the bar under a deposit that was already sized against it. Absent on a request quoted
   *  before it was recorded, which falls back to the live figure. */
  quotedDeposit?: bigint;
  /** Pool tier: how far below the pool's quote for what it converts the exchange may fill,
   *  percent, for a burner whose target is a token one and does not bound the price (a
   *  withdrawal's key sent home whole). The target stays the floor where it is higher. Absent:
   *  `slippagePct` is the share, and a fill that misses a floor it raised is retried without
   *  counting toward the hold. */
  quoteFloorPct?: number;
  tickTimeoutMs: number;
  /** Bound on the submit reaching a best block; past it the tick throws and a later tick settles
   *  from the chain what became of the submit. */
  inclusionTimeoutMs: number;
  /** Extra options merged into the submit this tick makes, after the PSM tier's fee asset. */
  signOptions?: Record<string, unknown>;
  /** The burner's CASH on People at the given block: the best block for the arrival, the
   *  finalized one to confirm a shortfall. */
  readUnderlyingOnPeople: (ss58: string, at: BlockTag) => Promise<bigint>;
  /** A claim is registered with the host, which takes the CASH off People as it lands. Any
   *  growth on People past the pre-send balance is then the arrival, whatever its size. */
  claimRegistered?: boolean;
  now: () => number;
  /** The submit's hash and block, reported at inclusion. */
  onTx?: (info: { call: "swap"; txHash: string; block?: number }) => void;
  /** Reports swallowed in-tick conditions such as the shallow-pool fallback. */
  onTransientError?: (error: unknown) => void;
  /** Whether the conversion may still go out, asked before anything of the submit is recorded. */
  maySubmit?: () => boolean;
  /** Runs right before the broadcast, once `state` holds what a wake mid-send needs. */
  onBeforeSubmit?: (call: "swap") => Promise<void> | void;
  /** The conversion's progress as its submit shows it. */
  onConversion?: (fact: ConversionFact) => void;
}

/** `prepared`: the fees are estimated and both chains passed the dry run, so the conversion goes
 *  out next. `converted`: it is in a best block, succeeded and carries the tier's conversion
 *  event. A submit whose answer was lost and is settled from the nonce reports no `converted`. */
export type ConversionFact =
  { type: "prepared" } | { type: "converted"; txHash: string; block: number };

export interface TickOutcome {
  /** The effective step after the in-flight override. */
  step: FundingStep;
  balances: FundingBalances;
  /** A transaction went out and landed ok. */
  submitted: boolean;
}

type BlockTag = "best" | "finalized";

/** The burner's deposit on Asset Hub in the asset the route expects, at a block tag or a block
 *  hash: the native the account can send (`sendableNative`), or the holding of the pallet-assets
 *  id the route's token names. */
export async function readDeposit(
  api: AssetHubApi,
  route: ConversionRoute,
  address: string,
  at: BlockTag | HexString,
  options?: SendableNativeOptions,
): Promise<bigint> {
  const token = depositTokenOf(route);
  if (token.assetHubId === undefined) {
    const [account, existentialDeposit] = await Promise.all([
      api.query.System.Account.getValue(address, { at }),
      api.constants.Balances.ExistentialDeposit(),
    ]);
    return sendableNative(account, existentialDeposit, options);
  }
  const held = await api.query.Assets.Account.getValue(token.assetHubId, address, { at });
  return held?.balance ?? 0n;
}

/** The burner's nonce, from the runtime call the signer takes its own nonce from. */
const readNonce = (api: AssetHubApi, address: string, at: BlockTag) =>
  api.apis.AccountNonceApi.account_nonce(address, { at });

const readBlockNumber = (api: AssetHubApi, at: BlockTag) =>
  api.query.System.Number.getValue({ at });

/** A submit's outcome in the first block it was seen in. */
export type Inclusion = { txHash: string } & TxEventsPayload;

/** The event a successful transaction of each tier carries once it converted the deposit. A fee
 *  paid in an asset other than the native is swapped through the pool as well, so on the PSM tier
 *  only the mint counts. The dotUSD tier exchanges nothing: its successful send is the conversion. */
const CONVERSION_EVENT = {
  psm: { pallet: "Psm", name: "Minted" },
  pool: { pallet: "AssetConversion", name: "SwapCreditExecuted" },
  dotusd: null,
} satisfies Record<ConversionRoute["tier"], { pallet: string; name: string } | null>;

/** Whether an inclusion converted the deposit: the transaction succeeded and its events hold the
 *  tier's conversion event. */
export function isConverted(
  route: ConversionRoute,
  inclusion: { ok: boolean; events: ReadonlyArray<{ type: string; value: { type: string } }> },
): boolean {
  if (!inclusion.ok) return false;
  const expected = CONVERSION_EVENT[route.tier];
  return (
    expected === null ||
    inclusion.events.some((e) => e.type === expected.pallet && e.value.type === expected.name)
  );
}

export type Watch = ReturnType<Transaction["signSubmitAndWatch"]>;

/** Resolves at the first event that places the transaction in a block, with its outcome there,
 *  and lets the watch go; past `timeoutMs` it rejects and lets the watch go too. */
export function includedInBlock(watch: Watch, timeoutMs: number, what: string): Promise<Inclusion> {
  return new Promise<Inclusion>((resolve, reject) => {
    let subscription: { unsubscribe: () => void } | null = null;
    let settled = false;
    const settle = (outcome: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      subscription?.unsubscribe();
      outcome();
    };
    const timer = setTimeout(
      () => settle(() => reject(new Error(`${what} not in a block after ${timeoutMs / 1000}s`))),
      timeoutMs,
    );
    subscription = watch.subscribe({
      next: (event) => {
        if (event.type === "finalized" || (event.type === "txBestBlocksState" && event.found)) {
          settle(() => resolve(event));
        }
      },
      error: (error: unknown) =>
        settle(() => reject(error instanceof Error ? error : new Error(String(error)))),
      complete: () => settle(() => reject(new Error(`${what} watch ended before any block`))),
    });
    // The watch may have settled before the subscription could be held.
    if (settled) subscription.unsubscribe();
  });
}

/** The deposit is gone from the best chain: the run waits for it as before it came. */
function markDepositLeft(state: TickState, now: number): void {
  state.fundsSeenAt = null;
  state.depositLeftAt = now;
}

/** The program is in a block. The latch holds until finality settles it, and the rejection
 *  count starts over. */
function markLanded(state: TickState, block: number, hash: string | null): void {
  state.xcmSubmitted = true;
  state.inclusionBlock = block;
  state.inclusionHash = hash;
  state.rejections = 0;
  state.lastRejection = null;
}

/** Signs and broadcasts the tier's one transaction and resolves with its outcome at inclusion.
 *  Before the broadcast, `state` records what a tick that never hears the answer needs; a program
 *  that landed keeps it, with the block it was seen in, until finality settles it. A rejection is
 *  the caller's to describe. */
async function submitConversion<Options>(
  input: TickOnceInput,
  state: TickState,
  balances: FundingBalances,
  tx: { signSubmitAndWatch: (from: PolkadotSigner, txOptions?: Options) => Watch },
  options: NoInfer<Options> | undefined,
  what: string,
): Promise<Inclusion> {
  const { api, address } = input;
  const nonce = await bounded(readNonce(api, address, "best"), input.tickTimeoutMs, "nonce read");
  // A lost submit found unmoved earlier this tick landed since; the next tick settles it.
  if (state.nonceAtSubmit !== null && nonce !== state.nonceAtSubmit) {
    throw new Error(`${what} not sent: the nonce moved during the tick, an earlier submit landed`);
  }
  if (input.maySubmit?.() === false) {
    throw new Error(`${what} not sent: the run was stopped during the tick`);
  }
  state.nonceAtSubmit = nonce;
  state.peopleAtXcm = balances.underlyingPeople;
  state.arrived = false;
  // Counted before the broadcast, so a submit whose answer is lost is still counted.
  state.attempts += 1;
  input.onConversion?.({ type: "prepared" });
  await input.onBeforeSubmit?.("swap");
  const included = await includedInBlock(
    tx.signSubmitAndWatch(input.signer, options),
    input.inclusionTimeoutMs,
    `${what} submit`,
  );
  input.onTx?.({ call: "swap", txHash: included.txHash, block: included.block.number });
  if (isConverted(input.route, included)) {
    input.onConversion?.({
      type: "converted",
      txHash: included.txHash,
      block: included.block.number,
    });
  }
  if (included.ok) {
    markLanded(state, included.block.number, included.block.hash);
    // What went out, as the chain reports it on the pool tiers; the dry run's exact figure
    // stands on the others, and where the events do not say.
    state.sentToPeople = sentAmountOf(input.route, included.events) ?? state.sentToPeople;
  } else {
    state.nonceAtSubmit = null;
    state.sentToPeople = null;
    state.peopleFeeCash = null;
  }
  return included;
}

/** Whether a swap's path, as the pool's event carries it, ends in the CASH as Asset Hub keys it. A
 *  fee paid in a stable is swapped to the native before the program and the unused part swapped
 *  back after it, and neither of those ends in CASH. */
function swapEndsInCash(path: unknown): boolean {
  const last = Array.isArray(path) ? (path.at(-1) as [unknown, unknown] | undefined) : undefined;
  const location = last?.[0] as
    { parents?: number; interior?: { type?: string; value?: unknown } } | undefined;
  if (location?.parents !== 0 || location.interior?.type !== "X2") return false;
  const junctions = location.interior.value as Array<{ type: string; value: unknown }> | undefined;
  const index = junctions?.find((j) => j.type === "GeneralIndex")?.value;
  return (typeof index === "bigint" || typeof index === "number") && BigInt(index) === CASH_ID;
}
const CASH_ID = BigInt(TOKENS.CASH.assetHubId);

/** The CASH an inclusion's events say the program sent to People, earmark included, on the pool
 *  tiers: what the last exchange into CASH returned, which the program withdraws whole. Null on
 *  the other tiers, whose figure was known before the submit: the PSM's batch withdraws the
 *  fixed amount it was built with, whatever its mint paid out at the fee of the day, so the
 *  mint's event can say more than went out; the dotUSD tier exchanges nothing. Null too when
 *  the events do not say. */
export function sentAmountOf(
  route: ConversionRoute,
  events: ReadonlyArray<{ type: string; value: { type: string; value?: unknown } }>,
): bigint | null {
  if (route.tier !== "pool") return null;
  const expected = CONVERSION_EVENT.pool;
  const conversions = events.filter(
    (e) =>
      e.type === expected.pallet &&
      e.value.type === expected.name &&
      swapEndsInCash((e.value.value as { path?: unknown })?.path),
  );
  const last = conversions.at(-1)?.value.value as Record<string, unknown> | undefined;
  const amount = last?.amount_out;
  return typeof amount === "bigint" ? amount : null;
}

/** A paid rejection: the program was in a block and rolled back, and the dispatch fee is gone.
 *  The same answer MAX_PROGRAM_REJECTIONS times in a row holds the run. Otherwise the tick fails
 *  and the next one re-prices and retries. The miss a `floor` spares is not counted. */
function rejected(
  state: TickState,
  what: string,
  dispatchError: unknown,
  execArgs: unknown,
  floor?: ExchangeFloor,
): never {
  const answer = describeDispatchError(dispatchError, execArgs);
  if (answer === floor?.spared) {
    throw new Error(`${what} dispatch rejected: ${answer}`);
  }
  state.rejections = answer === state.lastRejection ? state.rejections + 1 : 1;
  state.lastRejection = answer;
  if (state.rejections >= MAX_PROGRAM_REJECTIONS) {
    throw new FundingHeldError(`${what}: ${answer}`, "rejected");
  }
  throw new Error(`${what} dispatch rejected: ${answer}`);
}

/** The last submit's answer was lost, to a worker killed mid-send or to the inclusion bound. The
 *  chain says whether it landed: People up, or the burner emptied, or the nonce moved with the
 *  deposit short of what the program needs, and it did. The nonce alone cannot tell, since a
 *  program that reaped the burner starts its nonce over; the deposit alone cannot either, since
 *  a dearer program leaves an intact deposit short. Nothing landed and the nonce unmoved, the
 *  same nonce may go out again; the nonce moved with the deposit still convertible, the program
 *  failed at dispatch and the tick goes on to re-gate and retry. A paid rejection whose fee left
 *  the deposit short of a dearer program reads as landed too, and the run then waits out its
 *  bound. A program that landed is in the latest block or an earlier one, so that is the block
 *  finality is then checked against. */
async function settleLostSubmit(
  input: TickOnceInput,
  state: TickState,
  balances: FundingBalances,
  depositNeeded: bigint,
  nonceAtSubmit: number,
): Promise<void> {
  const { api, route, address } = input;
  const nonce = await bounded(readNonce(api, address, "best"), input.tickTimeoutMs, "nonce read");
  const deposit = await bounded(
    readDeposit(api, route, address, "best"),
    input.tickTimeoutMs,
    "deposit read (latest)",
  );
  const landed =
    balances.underlyingPeople > state.peopleAtXcm ||
    deposit === 0n ||
    (nonce > nonceAtSubmit && deposit < depositNeeded);
  if (!landed) {
    if (nonce > nonceAtSubmit) state.nonceAtSubmit = null;
    return;
  }
  markLanded(
    state,
    await bounded(readBlockNumber(api, "best"), input.tickTimeoutMs, "block number read (latest)"),
    null,
  );
}

/** A lost answer settled as landed knows no block hash, only that the program is in the latest
 *  block or an earlier one. Once the finalized chain is past that block, it shows whether the
 *  program ran: the burner's nonce moved there. A burner the program reaped starts its nonce
 *  over, and its empty account says nothing, since the deposit was taken at the best block and a
 *  fork can take it with the program; so People says it, from its finalized block. Otherwise the
 *  block was replaced: the latch is released, and a later tick finds the program again in a best
 *  block, or sends it again once the deposit is back. Read after the block number, so they see at
 *  least that block. */
async function convertedAtFinalized(
  input: TickOnceInput,
  nonceAtSubmit: number,
  ranOnPeople: () => Promise<boolean>,
): Promise<boolean> {
  const { api, route, address } = input;
  const [nonce, deposit] = await bounded(
    Promise.all([
      readNonce(api, address, "finalized"),
      readDeposit(api, route, address, "finalized"),
    ]),
    input.tickTimeoutMs,
    "nonce and deposit reads (finalized)",
  );
  if (nonce > nonceAtSubmit) return true;
  if (deposit !== 0n) return false;
  return ranOnPeople();
}

/** The program is in a best block the chain may yet replace, so the finalized chain has the last
 *  word once it is past that block: the hash it holds at that height is the block's, the
 *  conversion is final and the pre-send record is let go; another hash, the block was replaced,
 *  and the latch is released so the tick re-gates and sends again under the same nonce. The
 *  nonce cannot tell the two apart, since the conversion empties the burner and a reaped
 *  account's nonce starts over. */
async function settleInclusion(
  input: TickOnceInput,
  state: TickState,
  nonceAtSubmit: number,
  inclusionBlock: number,
  inclusionHash: string | null,
  ranOnPeople: () => Promise<boolean>,
): Promise<void> {
  const { api } = input;
  const finalizedBlock = await bounded(
    readBlockNumber(api, "finalized"),
    input.tickTimeoutMs,
    "block number read (finalized)",
  );
  // Strictly past: a block's hash is recorded by the block after it, so at the block's own
  // height the entry is not there yet.
  if (finalizedBlock <= inclusionBlock) return;
  const final =
    inclusionHash === null
      ? await convertedAtFinalized(input, nonceAtSubmit, ranOnPeople)
      : (await bounded(
          api.query.System.BlockHash.getValue(inclusionBlock, { at: "finalized" }),
          input.tickTimeoutMs,
          "block hash read (finalized)",
        )) === inclusionHash;
  if (final) {
    state.nonceAtSubmit = null;
    state.replacedAt = null;
  } else {
    // People drops the arrival with the block.
    state.xcmSubmitted = false;
    state.arrived = false;
    state.replacedAt ??= input.now();
  }
  state.inclusionBlock = null;
  state.inclusionHash = null;
}

/**
 * One reading of the balances and at most one action on them. Retryable by calling again. The
 * returned "done" holds while the program's block stands, and a later tick takes it back when
 * the chain discards the block. A thrown FundingShortfallError or FundingHeldError ends the run,
 * the shortfall once the driver has seen the conversion final.
 */
export async function tickOnce(input: TickOnceInput, state: TickState): Promise<TickOutcome> {
  const { api, route, address } = input;
  const buyAmount = input.settleAmount + input.remoteFeeBuffer;
  const readStartedAt = input.now();
  const [depositAh, peopleHeld] = await bounded(
    Promise.all([
      // What keeps an account open can land after this read and be gone by the next, so a refused
      // withdrawal holds the existential deposit back whatever the account shows.
      readDeposit(api, route, address, "best", {
        keepAlive: state.lastRejection === WITHDRAWAL_REFUSED,
      }),
      input.readUnderlyingOnPeople(address, "best"),
    ]),
    input.tickTimeoutMs,
    "tick balance reads",
  );
  if (depositAh === 0n) state.emptyReadAt = readStartedAt;
  else state.heldReadAt = readStartedAt;

  const readTrap = (sent: bigint) =>
    bounded(
      findTrap(
        input.peopleApi,
        input.beneficiaryHex,
        sent,
        trapScanSpan(state.peopleFeeCash),
        // What the program's dry run had to land before it was submitted.
        input.settleAmount - state.peopleAtXcm,
      ),
      input.tickTimeoutMs,
      "trap read",
    );
  // The program ran on People: People's finalized block holds the CASH it sent, or a trap holds
  // it there. Asked only of a burner found empty, since a fork can take the deposit, the program
  // and the arrival People saw at its best block all together. A claim the host made final since
  // leaves nothing there, and ends the run on its own.
  const ranOnPeople = async (): Promise<boolean> => {
    const held = await bounded(
      input.readUnderlyingOnPeople(address, "finalized"),
      input.tickTimeoutMs,
      "People read (finalized)",
    );
    if (held > state.peopleAtXcm) return true;
    if (state.sentToPeople === null) return false;
    return (await readTrap(state.sentToPeople)) !== null;
  };
  if (state.xcmSubmitted && state.nonceAtSubmit !== null && state.inclusionBlock !== null) {
    await settleInclusion(
      input,
      state,
      state.nonceAtSubmit,
      state.inclusionBlock,
      state.inclusionHash,
      ranOnPeople,
    );
  }
  // The program's block was replaced. An empty burner then means either that the chain put the
  // program back into a later block, which empties the burner too, or that the fork took the
  // deposit with it. Only People tells them apart, so the run waits for its CASH there: a burner
  // still empty with nothing on People a while later is a deposit gone and a program that never
  // ran. Its submit is settled as such, and the run waits for the deposit as before it came.
  // A claim registered with the host is left to the host: it may take the CASH off People as it
  // lands, so an empty People proves nothing there.
  if (state.replacedAt !== null) {
    if (depositAh > 0n || peopleHeld > state.peopleAtXcm || input.claimRegistered) {
      state.replacedAt = null;
    } else if (input.now() - state.replacedAt >= DEPOSIT_GONE_AFTER_MS && !(await ranOnPeople())) {
      state.xcmSubmitted = false;
      state.arrived = false;
      state.nonceAtSubmit = null;
      state.inclusionBlock = null;
      state.inclusionHash = null;
      state.replacedAt = null;
      markDepositLeft(state, input.now());
    }
  }

  const balances: FundingBalances = { depositAh, underlyingPeople: peopleHeld };

  // Nothing has arrived: the program may have left the CASH in People's trap. One read of the
  // traps at People's best block, tried against the amounts the program could have left, says so.
  // Not once the arrival was seen: what People holds then is what the claim left there. After
  // the inclusion is settled, so a program whose block was discarded is sent again, not scanned
  // for.
  if (
    state.xcmSubmitted &&
    !state.arrived &&
    state.sentToPeople !== null &&
    peopleHeld <= state.peopleAtXcm
  ) {
    const trap = await readTrap(state.sentToPeople);
    if (trap !== null) throw new FundingTrappedError(trap.amount, trap.key, input.beneficiaryHex);
  }

  const arrivedShort = (held: bigint) => held > state.peopleAtXcm && held < input.settleAmount;
  // Once the target arrived, or a claim is registered, what People holds is what the claim left
  // there, never a shortfall.
  if (state.xcmSubmitted && !state.arrived && !input.claimRegistered && arrivedShort(peopleHeld)) {
    // The transfer arrived yet the target is missed: the destination fee ate past the buffer.
    // The verdict ends the run, so People's finalized block gives it.
    const finalized = await bounded(
      input.readUnderlyingOnPeople(address, "finalized"),
      input.tickTimeoutMs,
      "People read (finalized)",
    );
    if (arrivedShort(finalized)) throw new FundingShortfallError(finalized, input.settleAmount);
  }

  // Only the convert-vs-await-native decision needs the pool price or the PSM batch's fees.
  const needsGate = !state.xcmSubmitted && balances.underlyingPeople < input.settleAmount;
  // The gate asks whether what arrived buys the target right now; it does not bound the spend.
  // Net of what People already holds, so a run resumed after a partial arrival does not demand
  // the whole deposit a second time.
  const buyNow = buyAmount > balances.underlyingPeople ? buyAmount - balances.underlyingPeople : 0n;
  const earmark = destinationEarmark(buyNow, input.remoteFeeBuffer);
  let depositNeeded = 0n;
  let nativeNeeded = 0n;
  let psmFees: PsmBatchFees | null = null;
  let stableIn = 0n;
  let stableFees: StableLegFees | null = null;
  let dotUsdFees: StableLegFees | null = null;
  if (needsGate && route.tier === "dotusd") {
    // The deposit is the underlying itself, so there is no quote: a deposit short of the bare
    // target waits without the fee reads, and past it the gate is the target plus the program's
    // own fees.
    if (balances.depositAh < buyNow) {
      depositNeeded = buyNow;
    } else {
      dotUsdFees = await bounded(
        estimateDotUsdProgramFees({
          api,
          beneficiaryHex: input.beneficiaryHex,
          peopleParaId: input.peopleParaId,
          // At the magnitude the program will carry: everything the burner holds.
          depositUnderlying: balances.depositAh,
          remoteFeesCash: earmark,
          transfer: input.transfer,
          feeProbeAddress: address,
          dryRunFrom: address,
        }),
        input.tickTimeoutMs,
        "dotUSD program fee estimate",
      );
      // The figure the buyer was asked against, frozen at quote time; the live figure stands in
      // where it is missing or no longer owed whole.
      const frozen = buyNow === buyAmount ? input.quotedDeposit : undefined;
      depositNeeded = frozen ?? stableDepositNeeded(buyNow, dotUsdFees);
    }
  } else if (needsGate && isStablePoolRoute(route)) {
    // The plain two-hop quote first, as the native pool tier's gate is plain; a deposit short of
    // even the bare swap waits without the fee reads.
    const pool = poolOf(input);
    const stablePool = stablePoolOf(input);
    const quote = await bounded(
      quoteStableForUnderlying(api, pool, stablePool, buyNow),
      input.tickTimeoutMs,
      "stable pool quote",
    );
    stableIn = quote.stableIn;
    if (balances.depositAh < stableIn) {
      depositNeeded = stableIn;
    } else {
      stableFees = await bounded(
        estimateStableProgramFees({
          api,
          stable: route.external,
          stablePool,
          pool,
          beneficiaryHex: input.beneficiaryHex,
          peopleParaId: input.peopleParaId,
          // At the magnitude the program will carry: everything the burner holds, and the
          // native the target is quoted at as the floor.
          depositStable: balances.depositAh,
          minNativeOut: quote.nativeIn,
          minUnderlyingOut: buyNow,
          remoteFeesCash: earmark,
          transfer: input.transfer,
          feeProbeAddress: address,
          dryRunFrom: address,
        }),
        input.tickTimeoutMs,
        "stable program fee estimate",
      );
      // The figure the buyer was asked against, frozen at quote time; the live figure stands in
      // where it is missing or no longer owed whole.
      const frozen = buyNow === buyAmount ? input.quotedDeposit : undefined;
      depositNeeded = frozen ?? stableDepositNeeded(stableIn, stableFees);
    }
  } else if (needsGate && route.tier === "pool") {
    // The PLAIN quote: the deposit was asked with headroom on top, and re-applying it here would
    // demand that headroom twice and strand a deposit on any move.
    nativeNeeded = await bounded(
      quoteNativeIn(api, poolOf(input), buyNow),
      input.tickTimeoutMs,
      "pool quote",
    );
    depositNeeded = nativeNeeded + input.keepNativeForFees;
  } else if (needsGate && route.tier === "psm") {
    // The PSM's rate is fixed, so the gate is arithmetic on the batch's own fees. Those take
    // several reads, and a deposit short of even the bare mint waits without them.
    const floor = sizePsmMint(buyNow, route).externalIn;
    if (balances.depositAh < floor) {
      depositNeeded = floor;
    } else {
      psmFees = await bounded(
        estimatePsmBatchFees({
          api,
          route,
          beneficiaryHex: input.beneficiaryHex,
          peopleParaId: input.peopleParaId,
          // At the magnitude the batch will carry: everything the burner holds.
          depositExternal: balances.depositAh,
          remoteFeesCash: earmark,
          transfer: input.transfer,
          feeProbeAddress: address,
          dryRunFrom: address,
        }),
        input.tickTimeoutMs,
        "psm batch fee estimate",
      );
      // Gate on what the buyer was asked for. Both figures cover the same costs, but the fees in
      // them are priced through the pool, so re-pricing here raises the bar whenever PAS has risen
      // since the quote and leaves a deposit that was exactly right waiting for a reversal. The
      // live figure stands in only for a request quoted before this was recorded, and for one
      // resumed after a partial arrival, where the frozen figure covers more than is still owed.
      const frozen = buyNow === buyAmount ? input.quotedDeposit : undefined;
      depositNeeded = frozen ?? psmDepositNeeded(buyNow, route, psmFees);
    }
  }
  if (!state.xcmSubmitted && state.nonceAtSubmit !== null) {
    await settleLostSubmit(input, state, balances, depositNeeded, state.nonceAtSubmit);
  }
  const step = decideStep(balances, { settleAmount: input.settleAmount, depositNeeded });
  // Hold in await-arrival while the submitted XCM has not yet credited People. A stale read right
  // after the submit still shows the native, and without this latch it would be converted twice.
  let effective = state.xcmSubmitted && step !== "done" ? "await-arrival" : step;
  // With a claim registered the host takes the CASH as it lands, so any growth on People since
  // the send is the arrival, however little the claim left of it.
  if (input.claimRegistered && state.xcmSubmitted && peopleHeld > state.peopleAtXcm) {
    effective = "done";
  }
  // Once the arrival was seen the run stays done while the program's block stands: the host
  // takes the CASH off People as soon as it is claimed.
  if (effective === "done") {
    state.arrived = true;
  } else if (state.arrived && state.xcmSubmitted) {
    effective = "done";
  }
  // The deposit left the best chain before any program went out for it: a fork took the block it
  // was seen in. Only an empty burner says so; a paid rejection leaves the deposit short, not gone.
  if (
    state.fundsSeenAt !== null &&
    effective === "await-native" &&
    depositAh === 0n &&
    !state.xcmSubmitted &&
    state.nonceAtSubmit === null
  ) {
    markDepositLeft(state, input.now());
  }
  // Any money on the account again, short of the gate or not, ends the wait for the deposit that
  // left: the run waits on its deposit window as for any deposit.
  if (depositAh > 0n) state.depositLeftAt = null;
  // Funds seen: from here the conversion is on the clock, and a deposit that left is back.
  if (effective !== "await-native") {
    state.fundsSeenAt ??= input.now();
    state.depositLeftAt = null;
  }

  // The pre-send record stays until the conversion is final: a later tick settles it, and sends
  // again if the chain discards the block.
  if (effective === "done") return { step: "done", balances, submitted: false };

  if (effective === "swap" && route.tier === "dotusd") {
    // The gate priced the program this very tick: a deposit past the bare target always did.
    if (dotUsdFees === null) throw new Error("dotUSD tier: the swap step has no fee estimate");
    await sendDotUsdToPeople(input, state, balances, buyNow, earmark, dotUsdFees);
    return { step: effective, balances, submitted: true };
  }

  if (effective === "swap" && isStablePoolRoute(route)) {
    // The gate priced the program this very tick: a deposit past the bare swap always did.
    if (stableFees === null) throw new Error("stable pool tier: the swap step has no fee estimate");
    await swapThroughStablePool(
      input,
      state,
      route,
      balances,
      buyNow,
      earmark,
      stableFees,
      stableIn,
    );
    return { step: effective, balances, submitted: true };
  }

  if (effective === "swap" && route.tier === "psm") {
    // The gate priced the batch this very tick: a deposit past the floor always did.
    if (psmFees === null) throw new Error("psm tier: the swap step has no fee estimate");
    await mintThroughPsm(input, state, route, balances, buyNow, earmark, psmFees);
    return { step: effective, balances, submitted: true };
  }

  if (effective === "swap") {
    const pool = poolOf(input);
    // Withdraw all the native the burner can send minus the dispatch fee, pay the XCM's fees in
    // native, exchange the rest inside the holding, and send the result to the burner on People.
    const fees = await bounded(
      estimateFundingProgramFees({
        api,
        pool,
        beneficiaryHex: input.beneficiaryHex,
        peopleParaId: input.peopleParaId,
        nativeBalance: balances.depositAh,
        minUnderlyingOut: buyNow,
        remoteFeesCash: earmark,
        transfer: input.transfer,
        feeProbeAddress: address,
        // The burner holds the native, so the delivery fee is priced from the real forwarded
        // program.
        dryRunFrom: address,
      }),
      input.tickTimeoutMs,
      "funding program fee estimate",
    );
    const payFeesNative = fees.payFeesNative;
    // Convert everything the fees leave, not just enough for the target.
    let spend = balances.depositAh - fees.dispatchNative - payFeesNative;
    if (spend <= 0n) {
      throw new Error(
        `deposit ${balances.depositAh} cannot cover the funding program's own fees ` +
          `(dispatch ${fees.dispatchNative} + PayFees ${payFeesNative})`,
      );
    }
    let absorbable = await bounded(
      quoteUnderlyingOut(api, pool, spend),
      input.tickTimeoutMs,
      "pool quote (whole balance)",
    );
    if (absorbable === null) {
      // The pool is too shallow for the whole deposit. Buying just the target (the quote
      // that admitted this tick, with the headroom as room for the fill) still completes
      // the request; retrying the same oversized quote every tick would only run the clock
      // out. The surplus native stays on the burner, reachable through its secret. (Should
      // the destination fee then eat past the buffer, the shortfall above fires although native
      // remains: a fresh run re-buys the deficit from that surplus, this run does not.)
      // Reported through the transient hook because it is the one observability channel for
      // a swallowed condition.
      const target = withHeadroom(nativeNeeded, input.slippagePct);
      spend = target < spend ? target : spend;
      input.onTransientError?.(
        new Error(
          `pool cannot absorb the whole balance in one exchange; buying the target with ${spend} instead`,
        ),
      );
      absorbable = await bounded(
        quoteUnderlyingOut(api, pool, spend),
        input.tickTimeoutMs,
        "pool quote (target)",
      );
      if (absorbable === null) throw new Error("pool cannot quote even the target amount");
    }
    // A fill under the target would fail the whole program and cost a dispatch fee, so a quote
    // already under it waits for the next tick instead of submitting. The floor is the target, or
    // a share of the quote where a surplus puts that higher, so the surplus converts at the
    // quoted price too.
    if (absorbable < buyNow) {
      throw new FundingPriceError(
        `pool quote ${absorbable} for the spend is below the target ${buyNow}; waiting for the price`,
      );
    }
    const floor = exchangeFloorFor(input, buyNow, absorbable, POOL_EXCHANGE_MISSED);
    const execArgs = buildFundingProgram({
      pool,
      withdrawNative: spend + payFeesNative,
      payFeesNative,
      minUnderlyingOut: floor.amount,
      remoteFeesCash: earmark,
      beneficiaryHex: input.beneficiaryHex,
      peopleParaId: input.peopleParaId,
      transfer: input.transfer,
      // The weighed weight, declared as the ceiling.
      maxWeight: fees.maxWeight,
    });
    // Run the program on both chains before paying for it. A program that would fail, trap assets
    // or land short of what People still lacks is not submitted; the next tick re-prices and tries
    // again with nothing spent. What the dry run received on People is what the program sends,
    // until the inclusion's events say exactly, and what it charged bounds a trap's shortfall.
    const { landed, received } = await bounded(
      dryRunFundingProgram({
        api,
        peopleApi: input.peopleApi,
        execArgs,
        from: address,
        beneficiaryHex: input.beneficiaryHex,
        peopleParaId: input.peopleParaId,
        assetHubParaId: input.assetHubParaId,
        mustLand: input.settleAmount - balances.underlyingPeople,
      }),
      input.tickTimeoutMs,
      "funding program dry run",
    );
    state.sentToPeople = received;
    state.peopleFeeCash = received - landed;
    const tx = api.tx.PolkadotXcm.execute(execArgs);
    // The dispatch fee is paid in native.
    const res = await submitConversion(
      input,
      state,
      balances,
      tx,
      input.signOptions,
      "funding program",
    );
    // A rejected program rolls back whole: the deposit stays native and the next tick re-prices
    // and retries. It happens when the pool moved past the floor, a fee allowance fell short, or
    // the balance was already spent by an earlier run.
    if (!res.ok) rejected(state, "funding program", res.dispatchError, execArgs, floor);
    return { step: effective, balances, submitted: true };
  }

  return { step: effective, balances, submitted: false };
}

const poolOf = (input: TickOnceInput): Pool => {
  if (input.pool === undefined) throw new Error("pool tier: the tick was given no pool keys");
  return input.pool;
};

/** The least the exchange may fill: the target, or `floorPct` below the pool's quote for what is
 *  converted when that is more. */
export function exchangeFloor(target: bigint, quoted: bigint, floorPct: number): bigint {
  if (!(floorPct >= 0 && floorPct < 100)) return target;
  const held = (quoted * BigInt(Math.round((100 - floorPct) * 100))) / 10_000n;
  return held > target ? held : target;
}

/** How a rejection reads when the exchange into CASH filled under its floor: the pool tier's only
 *  exchange, and the stable tier's second. */
const POOL_EXCHANGE_MISSED = "ExchangeAsset failed with NoDeal";
const STABLE_EXCHANGE_MISSED = "ExchangeAsset #2 failed with NoDeal";
/** How a rejection reads when the chain would not let the pool tier's program withdraw what it
 *  named. The program withdraws once, so the instruction carries no number. */
const WITHDRAWAL_REFUSED = "WithdrawAsset failed with FailedToTransactAsset";

interface ExchangeFloor {
  amount: bigint;
  /** The rejection that is retried without counting toward the hold. Set when the slippage share
   *  alone put the floor above the target, so missing it is the pool moving under a surplus. */
  spared: string | null;
}

function exchangeFloorFor(
  input: TickOnceInput,
  target: bigint,
  quoted: bigint,
  missed: string,
): ExchangeFloor {
  const amount = exchangeFloor(target, quoted, input.quoteFloorPct ?? input.slippagePct);
  return { amount, spared: input.quoteFloorPct === undefined && amount > target ? missed : null };
}

/** What the conversion takes from a deposit that pays its own dispatch fee: all of it but
 *  `heldBack` and the fee. The fee is priced at one block and charged at a later one, so its
 *  margin stays out too while the rest still covers `needed`, what the target takes. A tighter
 *  deposit gives up as much of the margin as the target takes, never the priced fee. */
export function leftToConvert(
  deposit: bigint,
  dispatch: bigint,
  heldBack: bigint,
  needed: bigint,
): bigint {
  const afterFee = deposit - dispatch - heldBack;
  const afterMargin = deposit - withFeeMargin(dispatch) - heldBack;
  if (afterMargin >= needed) return afterMargin;
  return afterFee < needed ? afterFee : needed;
}

const stablePoolOf = (input: TickOnceInput): Pool => {
  if (input.stablePool === undefined) {
    throw new Error("stable pool tier: the tick was given no stable pool keys");
  }
  return input.stablePool;
};

/** The stable pool tier's swap step: everything the fees leave, through both pools, to the burner
 *  on People, after the dry run of the program. The program is built with the gate's dispatch
 *  figure, then priced itself and built again if the fee moved. Every failure is the next tick's
 *  to retry. */
async function swapThroughStablePool(
  input: TickOnceInput,
  state: TickState,
  route: StablePoolRoute,
  balances: FundingBalances,
  buyNow: bigint,
  remoteFeesCash: bigint,
  fees: StableLegFees,
  stableForTarget: bigint,
): Promise<void> {
  const { api, address } = input;
  const pool = poolOf(input);
  const stablePool = stablePoolOf(input);
  const twoHop = async (stableIn: bigint) => {
    const nativeOut = await bounded(
      quoteNativeOut(api, stablePool, stableIn),
      input.tickTimeoutMs,
      "stable pool quote (whole balance)",
    );
    if (nativeOut === null) return null;
    const cashOut = await bounded(
      quoteUnderlyingOut(api, pool, nativeOut),
      input.tickTimeoutMs,
      "pool quote (whole balance)",
    );
    return cashOut === null ? null : { nativeOut, cashOut };
  };
  let fellBack = false;
  let floor: ExchangeFloor = { amount: buyNow, spared: null };
  // Converts everything the fees leave, not just enough for the target: the dispatch fee with its
  // margin, the min_balance and the fee allowance stay out, as on the PSM tier.
  const carve = async (dispatch: bigint) => {
    let spend = leftToConvert(balances.depositAh, dispatch, fees.heldBackExternal, stableForTarget);
    if (spend <= 0n) {
      throw new Error(
        `deposit ${balances.depositAh} cannot cover the stable program's own fees ` +
          `(dispatch ${dispatch} + held back ${fees.heldBackExternal})`,
      );
    }
    let quotes = await twoHop(spend);
    if (quotes === null) {
      // A pool too shallow for the whole deposit: buy the target instead, as the native pool tier
      // does, and the surplus stable stays on the burner, reachable through its secret.
      const target = withHeadroom(stableForTarget, input.slippagePct);
      spend = target < spend ? target : spend;
      if (!fellBack) {
        fellBack = true;
        input.onTransientError?.(
          new Error(
            `a pool cannot absorb the whole balance in one exchange; buying the target with ${spend} instead`,
          ),
        );
      }
      quotes = await twoHop(spend);
      if (quotes === null) throw new Error("the pools cannot quote even the target amount");
    }
    // As on the native pool tier: a quote already under the target waits for the next tick
    // instead of submitting, and the second exchange's floor follows the quote above it.
    if (quotes.cashOut < buyNow) {
      throw new FundingPriceError(
        `pool quote ${quotes.cashOut} for the spend is below the target ${buyNow}; waiting for the price`,
      );
    }
    floor = exchangeFloorFor(input, buyNow, quotes.cashOut, STABLE_EXCHANGE_MISSED);
    // The first exchange's floor is its quote less the headroom.
    const minNativeOut =
      (quotes.nativeOut * BigInt(Math.round((100 - input.slippagePct) * 100))) / 10_000n;
    return buildStableFundingProgram({
      stablePool,
      pool,
      withdrawStable: spend + fees.feeAllowanceExternal,
      payFeesStable: fees.feeAllowanceExternal,
      minNativeOut,
      minUnderlyingOut: floor.amount,
      remoteFeesCash,
      beneficiaryHex: input.beneficiaryHex,
      peopleParaId: input.peopleParaId,
      transfer: input.transfer,
      maxWeight: fees.maxWeight,
    });
  };
  let execArgs = await carve(fees.dispatchExternal);
  // The gate priced the dispatch on a stand-in. Price the program itself and build it again if
  // the fee moved. The amounts shift by the difference and keep their length, so once is enough.
  const options = stableTxOptions(route.external);
  const priced = await bounded(
    priceDispatchFee(api, api.tx.PolkadotXcm.execute(execArgs), address, options, "stable program"),
    input.tickTimeoutMs,
    "stable program dispatch price",
  );
  if (priced.dispatchExternal !== fees.dispatchExternal) {
    execArgs = await carve(priced.dispatchExternal);
  }
  // Both chains run the program before it is paid for; one that would fail, trap assets or land
  // short of what People still lacks is not submitted, and the next tick re-prices.
  const { landed, received } = await bounded(
    dryRunFundingProgram({
      api,
      peopleApi: input.peopleApi,
      execArgs,
      from: address,
      beneficiaryHex: input.beneficiaryHex,
      peopleParaId: input.peopleParaId,
      assetHubParaId: input.assetHubParaId,
      mustLand: input.settleAmount - balances.underlyingPeople,
    }),
    input.tickTimeoutMs,
    "stable program dry run",
  );
  state.sentToPeople = received;
  state.peopleFeeCash = received - landed;
  const tx = api.tx.PolkadotXcm.execute(execArgs);
  // The dispatch fee is charged in the stable, the one asset the burner holds.
  const res = await submitConversion(
    input,
    state,
    balances,
    tx,
    { ...options, ...input.signOptions },
    "stable program",
  );
  // A rejected program rolls back whole: the deposit stays in the stable minus the dispatch fee,
  // and the next tick re-prices and retries.
  if (!res.ok) rejected(state, "stable program", res.dispatchError, execArgs, floor);
}

/** The dotUSD tier's swap step: send everything the fees leave, not just the target, to the
 *  burner on People, after the dry run. Nothing is exchanged, so there is no quote to take and no
 *  price to wait for; a surplus lands as extra CASH. */
async function sendDotUsdToPeople(
  input: TickOnceInput,
  state: TickState,
  balances: FundingBalances,
  buyNow: bigint,
  remoteFeesCash: bigint,
  fees: StableLegFees,
): Promise<void> {
  const { api, address } = input;
  // The dispatch fee with its margin, the min_balance and the fee allowance stay out, as on the
  // stable tiers.
  const carve = (dispatch: bigint) => {
    const send = leftToConvert(balances.depositAh, dispatch, fees.heldBackExternal, buyNow);
    if (send <= 0n) {
      throw new Error(
        `deposit ${balances.depositAh} cannot cover the dotUSD program's own fees ` +
          `(dispatch ${dispatch} + held back ${fees.heldBackExternal})`,
      );
    }
    return buildDotUsdFundingProgram({
      withdrawUnderlying: send + fees.feeAllowanceExternal,
      payFeesUnderlying: fees.feeAllowanceExternal,
      remoteFeesCash,
      beneficiaryHex: input.beneficiaryHex,
      peopleParaId: input.peopleParaId,
      transfer: input.transfer,
      maxWeight: fees.maxWeight,
    });
  };
  let execArgs = carve(fees.dispatchExternal);
  // Price the program itself and build it again if the fee moved.
  const options = dotUsdTxOptions();
  const priced = await bounded(
    priceDispatchFee(api, api.tx.PolkadotXcm.execute(execArgs), address, options, "dotUSD program"),
    input.tickTimeoutMs,
    "dotUSD program dispatch price",
  );
  if (priced.dispatchExternal !== fees.dispatchExternal) {
    execArgs = carve(priced.dispatchExternal);
  }
  // Both chains run the program before it is paid for; one that would fail, trap assets or land
  // short of what People still lacks is not submitted, and the next tick re-prices.
  const { landed, received } = await bounded(
    dryRunFundingProgram({
      api,
      peopleApi: input.peopleApi,
      execArgs,
      from: address,
      beneficiaryHex: input.beneficiaryHex,
      peopleParaId: input.peopleParaId,
      assetHubParaId: input.assetHubParaId,
      mustLand: input.settleAmount - balances.underlyingPeople,
    }),
    input.tickTimeoutMs,
    "dotUSD program dry run",
  );
  state.sentToPeople = received;
  state.peopleFeeCash = received - landed;
  const tx = api.tx.PolkadotXcm.execute(execArgs);
  // The dispatch fee is charged in the underlying, the one asset the burner holds.
  const res = await submitConversion(
    input,
    state,
    balances,
    tx,
    { ...options, ...input.signOptions },
    "dotUSD program",
  );
  // A rejected program rolls back whole: the deposit stays on the burner minus the dispatch fee,
  // and the next tick re-prices and retries.
  if (!res.ok) rejected(state, "dotUSD program", res.dispatchError, execArgs);
}

/** The external the PSM tier asks the buyer for, so `buyNow` CASH reaches People: the mint that
 *  pays out exactly `buyNow`, plus what stays out of the mint, plus the cushion.
 *
 *  The dispatch fee is charged in the external before the mint. The XCM's local execution and
 *  delivery are paid in the external too, from the allowance the mint leaves on the burner beside
 *  the external's min_balance, which keeps the account alive for the program to withdraw from and
 *  refund into. Without the held-back part the mint reaps the account and the program fails at its
 *  first instruction; without the dispatch fee the mint finds the balance short.
 *
 *  The cushion covers every fee at once and is taken here, once. It stays out of the mint with
 *  the fees it covers while the mint still pays out `buyNow` (`leftToConvert`), so a deposit made
 *  at this figure still mints the full `buyNow` when the pool has moved against the dispatch fee
 *  by up to the cushion. */
export function psmDepositNeeded(
  buyNow: bigint,
  route: PsmRoute,
  fees: Pick<
    PsmBatchFees,
    "dispatchExternal" | "localExternal" | "deliveryExternal" | "minBalanceExternal"
  >,
): bigint {
  return (
    sizePsmMint(buyNow, route).externalIn +
    fees.minBalanceExternal +
    withFeeMargin(fees.dispatchExternal + fees.localExternal + fees.deliveryExternal)
  );
}

/** The PSM tier's swap step: mint everything the dispatch fee leaves and send the CASH to the
 *  burner on People, in one batch, after the dry run of the whole batch. Counts the PSM's
 *  refusals towards the hold; every other failure is the next tick's to retry. */
async function mintThroughPsm(
  input: TickOnceInput,
  state: TickState,
  route: PsmRoute,
  balances: FundingBalances,
  buyNow: bigint,
  remoteFeesCash: bigint,
  fees: PsmBatchFees,
): Promise<void> {
  const { api, address } = input;
  const refused = (dispatchError: unknown) => {
    const kind = psmRefusalKind(dispatchError);
    if (kind === null) return;
    // Nothing to wait for, so hold on the first one rather than spending a retry budget on a
    // question whose answer cannot change.
    if (kind === "will-not-serve") {
      throw new FundingHeldError(describeDispatchError(dispatchError), kind);
    }
    state.psmRefusals += 1;
    if (state.psmRefusals >= MAX_PSM_REFUSALS) {
      throw new FundingHeldError(describeDispatchError(dispatchError));
    }
  };
  const mintForTarget = sizePsmMint(buyNow, route).externalIn;
  // Mint everything the dispatch fee with its margin and the held-back external leave, not just
  // enough for the target; the gate already saw that this pays out the target.
  const carve = (dispatch: bigint) => {
    const externalIn = leftToConvert(
      balances.depositAh,
      dispatch,
      fees.heldBackExternal,
      mintForTarget,
    );
    return buildPsmBatch(api, {
      route,
      externalIn,
      cashMinted: psmMintOut(externalIn, route.feeRate),
      feeAllowanceExternal: fees.feeAllowanceExternal,
      remoteFeesCash,
      beneficiaryHex: input.beneficiaryHex,
      peopleParaId: input.peopleParaId,
      transfer: input.transfer,
      maxWeight: fees.maxWeight,
    });
  };
  let { batch, execArgs } = carve(fees.dispatchExternal);
  // Price the program itself and build it again if the fee moved.
  const options = psmBatchTxOptions(route.external);
  const priced = await bounded(
    priceDispatchFee(api, batch, address, options, "psm batch"),
    input.tickTimeoutMs,
    "psm batch dispatch price",
  );
  if (priced.dispatchExternal !== fees.dispatchExternal) {
    ({ batch, execArgs } = carve(priced.dispatchExternal));
  }
  // The whole batch on both chains before paying for it, the mint included: a PSM refusal
  // surfaces here, with nothing spent, rather than at inclusion.
  try {
    const { landed, received } = await bounded(
      dryRunPsmBatch({
        api,
        peopleApi: input.peopleApi,
        batch: { batch, execArgs },
        from: address,
        beneficiaryHex: input.beneficiaryHex,
        peopleParaId: input.peopleParaId,
        assetHubParaId: input.assetHubParaId,
        mustLand: input.settleAmount - balances.underlyingPeople,
      }),
      input.tickTimeoutMs,
      "psm batch dry run",
    );
    state.sentToPeople = received;
    state.peopleFeeCash = received - landed;
  } catch (error) {
    if (error instanceof ProgramRejectedError) refused(error.dispatchError);
    throw error;
  }
  // The dispatch fee is charged in the external, the one asset the burner holds.
  const res = await submitConversion(
    input,
    state,
    balances,
    batch,
    { ...options, ...input.signOptions },
    "psm batch",
  );
  // A rejected batch rolls back whole, the mint included: the deposit stays in the external
  // minus the dispatch fee, and the next tick re-prices and retries.
  if (!res.ok) {
    refused(res.dispatchError);
    rejected(state, "psm batch", res.dispatchError, execArgs);
  }
}
