// Offline coverage over a scripted chain: the step decision, single ticks of the funding program
// on every tier, pool discovery, the quote headroom, the deposit sizing, the dispatch-error
// decoder, and the manual rail.

import { isDeepStrictEqual } from "node:util";
import { TOKENS } from "@getsome/core";
import { AccountId, InvalidTxError, type PolkadotClient } from "polkadot-api";
import { describe, expect, it } from "vitest";
import { describeDispatchError } from "./dispatch-error";
import { createManualRail } from "./manual-rail";
import {
  destinationEarmark,
  estimateDestinationFeeCash,
  pricedAfterSpend,
  withFeeMargin,
} from "./funding-program";
import {
  decideStep,
  DEFAULT_SLIPPAGE_PCT,
  directSlippagePct,
  discoverPool,
  exchangeFloor,
  freshTickState,
  FundingHeldError,
  FundingPriceError,
  FundingShortfallError,
  FundingTrappedError,
  isConverted,
  keepAliveNative,
  leftToConvert,
  sentAmountOf,
  DEPOSIT_GONE_AFTER_MS,
  MAX_PROGRAM_REJECTIONS,
  MAX_PSM_REFUSALS,
  psmDepositNeeded,
  quoteNativeIn,
  quoteNativeInMax,
  sizeNativeBudget,
  stableDepositNeeded,
  tickOnce,
  withHeadroom,
  type ConversionFact,
  type FundingStep,
  type TickOnceInput,
  type TickState,
} from "./pipeline";
import { psmMintOut, sizePsmMint, type PsmRoute } from "./psm-batch";
import type { ConversionRoute } from "./route";
import { trapKey } from "./trap";

const SETTLE = 5_000_000n; // 5 underlying at 6 decimals
const BUFFER = 100_000n;
const BUY = SETTLE + BUFFER;
const QUOTED = 1_281_000_000n; // native the pool quotes for BUY
const MAX_IN = (QUOTED * 10_200n) / 10_000n; // +2%, the headroom `drive` passes
/** What the page asks for at the default headroom: the quote plus DEFAULT_SLIPPAGE_PCT. */
const ASK = (QUOTED * BigInt(Math.round((100 + DEFAULT_SLIPPAGE_PCT) * 100))) / 10_000n;

// The scripted runtime's fee answers for the funding program.
const DISPATCH = 1_000n; // the execute() dispatch fee, native
const LOCAL_FEE = 100n; // query_weight_to_asset_fee for the measured weight
const DELIVERY = 0n; // query_delivery_fees
const PAYFEES = LOCAL_FEE + DELIVERY; // the pool tier's allowance is exact
/** Native the funding program spends on itself. */
const OVERHEAD = DISPATCH + PAYFEES;
/** The sizing's fee native: what a live estimate reports, exactly the funding program's own costs.
 *  Anything the deposit carries above this is converted, so the figure shapes what lands. */
const KEEP = OVERHEAD;
/** An over-funded burner. */
const FUND = QUOTED + MAX_IN + KEEP;
const EXISTENTIAL_DEPOSIT = 100_000n;
const EARMARK = destinationEarmark(BUY, BUFFER);
const SIGN_OPTIONS = { at: "0xbest" };
const ASSET_HUB_PARA = 1500;
const PEOPLE_PARA = 1004;
const POOL: ConversionRoute = { tier: "pool" };

// The PSM tier: the same target from a USDT deposit, at 0.5%.
const ROUTE: PsmRoute = { tier: "psm", external: "USDT", feeRate: 5_000 };
/** The batch's dispatch fee as ChargeAssetTxPayment charges it: the pool's USDT price for DISPATCH. */
const DISPATCH_USDT = 7_000n;
/** The margin kept out of the mint for the dispatch fee, left on the burner by a charge at the
 *  price. */
const DISPATCH_MARGIN_USDT = withFeeMargin(DISPATCH_USDT) - DISPATCH_USDT;
/** The scripted runtime's answers for the PSM program's own fees, in USDT. */
const LOCAL_USDT = 90n;
const DELIVERY_USDT = 10n;
const FEES_USDT = LOCAL_USDT + DELIVERY_USDT;
/** The PSM tier's fee allowance: the measured fees and the margin the program refunds. */
const ALLOWANCE = withFeeMargin(FEES_USDT);
/** USDt's min_balance as the scripted chain has it; the burner keeps this much through the batch. */
const MIN_BALANCE = 70_000n;
/** Kept out of the mint beside the dispatch fee: the min_balance and the fee allowance. */
const HELD_BACK = MIN_BALANCE + ALLOWANCE;
/** The USDT the buyer is asked for: the mint that pays out the target, what stays out of the mint,
 *  and the one cushion over every fee. */
const PSM_DEPOSIT =
  sizePsmMint(BUY, ROUTE).externalIn +
  MIN_BALANCE +
  withFeeMargin(DISPATCH_USDT + LOCAL_USDT + DELIVERY_USDT);
/** What lands on People: the mint over what the fees and their cushion leave of the deposit, less
 *  the destination fee. */
const PSM_LANDED =
  psmMintOut(PSM_DEPOSIT - DISPATCH_USDT - DISPATCH_MARGIN_USDT - HELD_BACK, ROUTE.feeRate) -
  BUFFER;

// The stable pool tier: the same target from a USDC deposit, through the USDC/PAS pool and then
// the PAS/CASH pool, every fee in USDC.
const STABLE_ROUTE: ConversionRoute = { tier: "pool", external: "USDC" };
/** The USDC the stable pool quotes for QUOTED native on the scripted chain. */
const STABLE_QUOTED = 1_300_000n;
/** The program's dispatch fee as ChargeAssetTxPayment charges it: the pool's USDC price for DISPATCH. */
const DISPATCH_STABLE = 7_000n;
/** The margin kept out of the exchange for the dispatch fee, left on the burner by a charge at
 *  the price. */
const DISPATCH_MARGIN_STABLE = withFeeMargin(DISPATCH_STABLE) - DISPATCH_STABLE;
/** The scripted runtime's answers for the program's own fees, in USDC. */
const LOCAL_STABLE = 90n;
const DELIVERY_QUOTED = 10n;
/** The stable in the scripted USDC/PAS pool: deep enough that no deposit here moves the price
 *  by a whole unit of the delivery fee. */
const STABLE_RESERVE = 1_000_000_000_000n;
/** The delivery fee the estimate carries: the runtime's quote at the price the program's own
 *  exchange leaves, rounded up, so one unit more on a pool this deep. */
const DELIVERY_STABLE = DELIVERY_QUOTED + 1n;
const FEES_STABLE = LOCAL_STABLE + DELIVERY_STABLE;
/** The fee allowance the program carries and refunds the unspent part of. */
const ALLOWANCE_STABLE = withFeeMargin(FEES_STABLE);
/** Kept out of the exchange beside the dispatch fee: the min_balance and the fee allowance. */
const HELD_BACK_STABLE = MIN_BALANCE + ALLOWANCE_STABLE;
/** The gate the worker waits for: the plain two-hop quote, the min_balance and one cushion over
 *  every fee. */
const STABLE_DEPOSIT =
  STABLE_QUOTED + MIN_BALANCE + withFeeMargin(DISPATCH_STABLE + LOCAL_STABLE + DELIVERY_STABLE);

/** The burner on People, as the program names it and as People's events show it. */
const BENEFICIARY = new Uint8Array(32).fill(7);
const BENEFICIARY_HEX = `0x${"07".repeat(32)}`;
const BENEFICIARY_SS58 = AccountId(42).dec(BENEFICIARY);
const FEE_RECEIVER_SS58 = AccountId(42).dec(new Uint8Array(32).fill(9));

const NATIVE_LOC = { parents: 1, interior: { type: "Here" } };
const UNDERLYING_LOC = {
  parents: 0,
  interior: {
    type: "X2",
    value: [
      { type: "PalletInstance", value: 50 },
      { type: "GeneralIndex", value: 50_000_413n },
    ],
  },
};

/** The pool table as the chain reads it: a pool is found under its exact key and no other. A pool
 *  reads as its lp token id, which is 0 for the first one. */
const poolTable = (keys: unknown[]) => ({
  getValues: async (asked: unknown[][]) =>
    asked.map(([key]) => (keys.some((held) => isDeepStrictEqual(held, key)) ? 0 : undefined)),
});

describe("decideStep", () => {
  const targets = { settleAmount: SETTLE, depositNeeded: QUOTED + KEEP };
  it("done once the underlying reached People, and not one base unit sooner", () => {
    expect(decideStep({ depositAh: 0n, underlyingPeople: SETTLE }, targets)).toBe("done");
    // the partial-arrival world: the destination fee ate past the buffer
    expect(decideStep({ depositAh: 0n, underlyingPeople: SETTLE - 1n }, targets)).toBe(
      "await-native",
    );
  });
  it("converts once the deposit covers what the conversion needs, fees included, and not sooner", () => {
    expect(decideStep({ depositAh: QUOTED + KEEP, underlyingPeople: 0n }, targets)).toBe("swap");
    expect(decideStep({ depositAh: QUOTED + KEEP - 1n, underlyingPeople: 0n }, targets)).toBe(
      "await-native",
    );
  });
});

type Instruction = { type: string; value: never };
type Fungible = { id?: unknown; fun: { value: bigint } };
type ExecuteArgs = { message: { value: Instruction[] }; max_weight: unknown };

const instruction = (args: ExecuteArgs, type: string) =>
  args.message.value.find((i) => i.type === type)?.value as never;
const exchangeOf = (args: ExecuteArgs) =>
  instruction(args, "ExchangeAsset") as {
    give: { value: Fungible[] };
    want: Fungible[];
    maximal: boolean;
  };
const withdrawOf = (args: ExecuteArgs) =>
  (instruction(args, "WithdrawAsset") as Fungible[])[0]!.fun.value;
type Transfer = { remote_fees: { value: { value: Fungible[] } }; remote_xcm: Instruction[] };
const transferOf = (args: ExecuteArgs) => instruction(args, "InitiateTransfer") as Transfer;

const incomplete = (index: number, error: string) => ({
  type: "Module",
  value: {
    type: "PolkadotXcm",
    value: {
      type: "LocalExecutionIncompleteWithError",
      value: { index, error: { type: error } },
    },
  },
});
const trapped = (amount: bigint | undefined) =>
  amount
    ? [
        {
          type: "PolkadotXcm",
          value: {
            type: "AssetsTrapped",
            value: {
              assets: { type: "V5", value: [{ fun: { type: "Fungible", value: amount } }] },
            },
          },
        },
      ]
    : [];
const fungible = (value: bigint) => ({ fun: { type: "Fungible", value } });
const toPeople = {
  type: "V5",
  value: {
    parents: 1,
    interior: { type: "X1", value: { type: "Parachain", value: PEOPLE_PARA } },
  },
};
/** What the runtime forwards for `teleported` in the holding: the fee teleport, the asset
 *  teleport, then the remote program. */
const forwardedProgram = (transfer: Transfer, teleported: bigint) => {
  const earmark = transfer.remote_fees.value.value[0]!.fun.value;
  return {
    type: "V5",
    value: [
      { type: "ReceiveTeleportedAsset", value: [fungible(earmark)] },
      { type: "PayFees", value: { asset: fungible(earmark) } },
      { type: "ReceiveTeleportedAsset", value: [fungible(teleported - earmark)] },
      { type: "ClearOrigin" },
      ...transfer.remote_xcm,
      { type: "SetTopic", value: `0x${"00".repeat(32)}` },
    ],
  };
};
/** People's side of the dry run: the teleported amounts minus the fee reach the beneficiary, or
 *  the program fails with `error()`. */
const scriptedPeople = (opts: {
  fee: () => bigint;
  error: () => string | undefined;
  trap?: bigint;
  /** The CASH People's trap holds for the burner, keyed as the chain keys it. */
  trapped?: () => bigint | null;
}) => ({
  query: {
    PolkadotXcm: {
      AssetTraps: {
        getEntries: async () => {
          const held = opts.trapped?.() ?? null;
          if (held === null) return [];
          return [{ keyArgs: [await trapKey(BENEFICIARY_HEX, held)], value: 1 }];
        },
      },
    },
    System: { Events: { getValue: async () => [] } },
  },
  apis: {
    DryRunApi: {
      dry_run_xcm: async (_origin: unknown, program: { value: Instruction[] }) => {
        const error = opts.error();
        if (error) {
          return {
            success: true,
            value: {
              execution_result: {
                type: "Incomplete",
                value: { used: {}, error: { index: 1, error: { type: error } } },
              },
              emitted_events: [],
            },
          };
        }
        const teleported = program.value
          .filter((i) => i.type === "ReceiveTeleportedAsset")
          .reduce((sum, i) => sum + (i.value as Fungible[])[0]!.fun.value, 0n);
        const fee = opts.fee();
        const deposited = (who: string, amount: bigint) => ({
          type: "Assets",
          value: { type: "Deposited", value: { who, amount } },
        });
        return {
          success: true,
          value: {
            execution_result: { type: "Complete", value: { used: {} } },
            emitted_events: [
              deposited(BENEFICIARY_SS58, teleported - fee),
              deposited(FEE_RECEIVER_SS58, fee),
              ...trapped(opts.trap),
            ],
          },
        };
      },
    },
  },
});
/** The funding program's fee reads, scripted small. */
const xcmPaymentApi = {
  query_xcm_weight: async () => ({
    success: true,
    value: { ref_time: 1_000_000n, proof_size: 1_000n },
  }),
  query_weight_to_asset_fee: async () => ({ success: true, value: LOCAL_FEE }),
  query_delivery_fees: async () => ({
    success: true,
    value: { value: [{ fun: { type: "Fungible", value: DELIVERY } }] },
  }),
};

type Outcome = { ok: true; events?: unknown[] } | { ok: false; dispatchError: unknown };

/** The conversion events a successful transaction carries, as polkadot-api flattens them. */
const SWAPPED = { type: "AssetConversion", value: { type: "SwapCreditExecuted", value: {} } };
/** An exchange's event with what it returned and the asset it returned it in, as the inclusion
 *  carries it. */
const swappedTo = (asset: unknown, amountOut: bigint) => ({
  type: "AssetConversion",
  value: {
    type: "SwapCreditExecuted",
    value: {
      amount_in: 0n,
      amount_out: amountOut,
      path: [
        [NATIVE_LOC, 0n],
        [asset, amountOut],
      ],
    },
  },
});
/** The exchange into CASH with what it returned. */
const swapped = (amountOut: bigint) => swappedTo(TOKENS.CASH.location, amountOut);
/** What People charges before a deposit fails: the trap holds that much less than was sent. */
const CHARGED_BEFORE_TRAP = 37n;
const MINTED = { type: "Psm", value: { type: "Minted", value: {} } };
/** What became of a submit's watch: let go, and whether it got as far as reporting finality. */
type WatchLog = { open: boolean; finalityReported: boolean };
type Observer = {
  next: (event: unknown) => void;
  error: (error: unknown) => void;
  complete: () => void;
};
type LoseAnswer = "dropped" | "included";

/** The block every inclusion is reported in. */
const INCLUSION_BLOCK = 42;
const INCLUSION_HASH = "0xb10c";
/** What the finalized chain holds at INCLUSION_BLOCK's height until a landing is finalized. */
const OTHER_HASH = "0x07e4";

/** polkadot-api's watch as the fakes script it. `land` runs the program on the chain, and its
 *  outcome is reported in a best block one turn after the subscribe; finality follows a turn
 *  later, on a watch still open. Without `land` the watch stays silent, as one whose answer is
 *  lost; with `error` it fails as an invalid transaction does. */
function scriptedWatch(txHash: string, log: WatchLog, land?: () => Outcome, error?: Error) {
  const block = { hash: INCLUSION_HASH, number: INCLUSION_BLOCK, index: 1 };
  return {
    subscribe(observer: Observer) {
      log.open = true;
      queueMicrotask(() => {
        if (!log.open) return;
        if (error) return observer.error(error);
        observer.next({ type: "signed", txHash });
        observer.next({ type: "broadcasted", txHash });
        if (!land) return;
        const outcome = land();
        observer.next({
          type: "txBestBlocksState",
          txHash,
          found: true,
          events: [],
          block,
          ...outcome,
        });
        queueMicrotask(() => {
          if (!log.open) return;
          log.finalityReported = true;
          observer.next({ type: "finalized", txHash, events: [], block, ...outcome });
          observer.complete();
        });
      });
      return {
        unsubscribe() {
          log.open = false;
        },
      };
    },
  };
}

/** Asset Hub's height and the burner's nonce as the fakes script it. An inclusion raises the
 *  nonce at the latest block, and the finalized block follows at once, nonce, height and the
 *  block's hash, unless finality is held, where `finalize` brings it up when the test says. Until
 *  then the finalized height is one block short of INCLUSION_BLOCK; `finalize` takes it one past,
 *  where the block's hash is on record, and a test that moves it there without `finalize`
 *  replaces the block the program was in, since the finalized chain holds another hash there. */
function scriptedChain() {
  const nonce = { latest: 0, finalized: 0 };
  const tagOf = (options?: { at?: string }) => {
    const at = options?.at;
    if (at !== "best" && at !== "finalized") throw new Error(`read at ${String(at)}`);
    return at;
  };
  const chain = {
    nonce,
    finalizedBlock: INCLUSION_BLOCK - 1,
    finalityHeld: false,
    /** The hash the finalized chain holds at INCLUSION_BLOCK's height. */
    finalHash: OTHER_HASH,
    /** Every nonce, height and hash read, as `what@at`. */
    reads: [] as string[],
    raise() {
      nonce.latest += 1;
      if (!chain.finalityHeld) chain.finalize();
    },
    finalize() {
      nonce.finalized = nonce.latest;
      chain.finalizedBlock = INCLUSION_BLOCK + 1;
      chain.finalHash = INCLUSION_HASH;
    },
    BlockHash: {
      getValue: async (_number: number, options?: { at?: string }) => {
        const at = tagOf(options);
        chain.reads.push(`hash@${at}`);
        return at === "finalized" ? chain.finalHash : INCLUSION_HASH;
      },
    },
    AccountNonceApi: {
      account_nonce: async (_who: unknown, options?: { at?: string }) => {
        const at = tagOf(options);
        chain.reads.push(`nonce@${at}`);
        return at === "finalized" ? nonce.finalized : nonce.latest;
      },
    },
    Number: {
      getValue: async (options?: { at?: string }) => {
        const at = tagOf(options);
        chain.reads.push(`number@${at}`);
        return at === "finalized" ? chain.finalizedBlock : INCLUSION_BLOCK;
      },
    },
  };
  return chain;
}

type BlockTag = "best" | "finalized";

/** People as the fakes script it. The CASH in flight shows at the best block after `arrivalIn`
 *  reads, one a tick. The finalized block shows what the best block shows, unless People's
 *  finality is held: then an arrival stays out of it until `finalize`. */
function scriptedPeopleChain(state: {
  underlyingPeople: bigint;
  inFlight: bigint;
  arrivalIn: number;
}) {
  const people = {
    finalityHeld: false,
    /** Arrived at the best block, not final yet. */
    unfinal: 0n,
    /** Every People read, by block. */
    reads: [] as BlockTag[],
    finalize() {
      people.unfinal = 0n;
    },
    read: async (_ss58: string, at: BlockTag) => {
      people.reads.push(at);
      if (state.arrivalIn > 0 && --state.arrivalIn === 0) {
        state.underlyingPeople += state.inFlight;
        if (people.finalityHeld) people.unfinal += state.inFlight;
        state.inFlight = 0n;
      }
      return at === "finalized" ? state.underlyingPeople - people.unfinal : state.underlyingPeople;
    },
  };
  return people;
}

/** Scripted Asset Hub + People. XCM arrival is counted in People reads, not wall-clock. */
function scriptedWorld(
  opts: {
    /** What People's execution takes from the arrival. */
    remoteFee?: bigint;
    /** Best People reads, one a tick, until the CASH in flight shows on People. */
    arrivalAfterReads?: number;
    /** Delay the funding program's native debit by N AH balance reads (a stale-read window). */
    staleDebitReads?: number;
    /** The most native the pool can price in one exchange; above it the exact-in quote answers
     *  `undefined`. */
    poolDepth?: bigint;
    /** Allow quotes after the XCM; a second run over the same burner quotes again. */
    quoteAfterXcm?: boolean;
    /** The runtime rejects the first N submits at the send (a fee allowance fell short). */
    rejectSubmits?: number;
    /** The pool price at inclusion, when it differs from the price the quotes saw. */
    priceAtSubmitBps?: bigint;
    /** What People's dry run charges, when it differs from what the execution takes. */
    remoteFeeAtDryRun?: bigint;
    /** Asset Hub's dry run rejects the program at InitiateTransfer with this XCM error. */
    assetHubDryRunError?: string;
    /** People's dry run fails the forwarded program with this XCM error. */
    peopleDryRunError?: string;
    /** Native the Asset Hub dry run reports trapped. */
    trapOnAssetHub?: bigint;
    /** Underlying the People dry run reports trapped. */
    trapOnPeople?: bigint;
    /** The program's deposit fails on People and the CASH sent, less a little the chain charged,
     *  sits in its trap: nothing ever arrives on the burner. */
    trapOnLanding?: boolean;
    /** The submit's watch never answers: the program is dropped, or included on a chain that
     *  moves on without telling. Lifted by the tests through `state.loseAnswer`. */
    loseAnswer?: LoseAnswer;
    /** The first N submits are seen in a best block the chain then replaces: the watch reports
     *  them ok, the chain keeps nothing of them, and the program is left for the test to
     *  re-include through `state.lost`. */
    replacedInclusions?: number;
    /** The submit fails validation instead of reaching a block. */
    invalidTx?: boolean;
  } = {},
) {
  const remoteFee = opts.remoteFee ?? 50_000n;
  const chain = scriptedChain();
  const state = {
    /** The pool's native price for the underlying, in basis points of the sizing-time rate:
     *  10_000 is the rate the deposit was sized at, 10_300 is 3% dearer. */
    priceBps: 10_000n,
    nativeAh: 0n,
    /** Consumer references on the burner: with any, the runtime keeps the existential deposit. */
    consumers: 0,
    /** The same at inclusion, when it differs from what the reads and the dry runs saw. */
    consumersAtSubmit: undefined as number | undefined,
    underlyingPeople: 0n,
    inFlight: 0n,
    arrivalIn: 0, // best People reads remaining until the in-flight amount credits
    pendingDebit: 0n,
    debitIn: 0, // AH balance reads remaining until the funding program's debit becomes visible
    /** Debits landed while Asset Hub's finality is held: the finalized block shows them not. */
    unfinalDebit: 0n,
    /** A deposit in a best block only: the finalized block shows it not. */
    unfinalCredit: 0n,
    /** The block each dry run as the burner was asked at, absent for the default. */
    dryRunsAt: [] as Array<string | undefined>,
    xcmLanded: false, // a SUCCESSFUL send; a rejected submit leaves the run still quoting
    /** What the last landed program took from the burner and sent to People. */
    lastLanding: null as { debit: bigint; arrived: bigint } | null,
    priceAtSubmitBps: opts.priceAtSubmitBps,
    quoteCalls: 0,
    loseAnswer: (opts.loseAnswer ?? null) as LoseAnswer | null,
    /** The CASH People's trap holds for the burner. */
    trapped: null as bigint | null,
    /** A dropped program, for the test to land when it chooses. */
    lost: null as (() => Outcome) | null,
    txs: [] as Array<{ call: string; args: ExecuteArgs; options: unknown; watch: WatchLog }>,
  };
  let rejectLeft = opts.rejectSubmits ?? 0;
  let replacedLeft = opts.replacedInclusions ?? 0;
  /** Native for `out` underlying at the current price. */
  const nativeFor = (out: bigint) => (((out * QUOTED) / BUY) * state.priceBps) / 10_000n;
  /** Underlying `nativeIn` buys at the current price. */
  const underlyingFor = (nativeIn: bigint) =>
    (((nativeIn * BUY) / QUOTED) * 10_000n) / state.priceBps;
  const mayWithdraw = (withdraw: bigint, fee: bigint, consumers: number) =>
    consumers === 0 || state.nativeAh - fee - withdraw >= EXISTENTIAL_DEPOSIT;
  // The program as a dry run sees it: at the current price, without the debit, and without the
  // scripted rejection or the price move at inclusion, which only the real submit meets. A dry
  // run at a block that does not hold the deposit cannot withdraw it, as on the chain.
  const dryRunCall = (args: ExecuteArgs, at?: string) => {
    const exchange = exchangeOf(args);
    const give = exchange.give.value[0]!.fun.value;
    const want = exchange.want[0]!.fun.value;
    const rejected = (index: number, error: string) => ({
      success: true,
      value: {
        execution_result: { success: false, value: { error: incomplete(index, error) } },
        emitted_events: [],
        forwarded_xcms: [],
      },
    });
    if (opts.assetHubDryRunError) return rejected(3, opts.assetHubDryRunError);
    if (at !== "best" && state.unfinalCredit > 0n) return rejected(0, "FailedToTransactAsset");
    if (!mayWithdraw(withdrawOf(args), 0n, state.consumers)) {
      return rejected(0, "FailedToTransactAsset");
    }
    const out = underlyingFor(give);
    if (out < want) return rejected(2, "NoDeal");
    return {
      success: true,
      value: {
        execution_result: { success: true, value: {} },
        emitted_events: trapped(opts.trapOnAssetHub),
        forwarded_xcms: [[toPeople, [forwardedProgram(transferOf(args), out)]]],
      },
    };
  };
  const peopleApi = scriptedPeople({
    fee: () => opts.remoteFeeAtDryRun ?? remoteFee,
    error: () => opts.peopleDryRunError,
    trap: opts.trapOnPeople,
    trapped: () => state.trapped,
  });
  // The program as the runtime runs it. The dispatch fee is charged whatever happens. On success
  // the withdrawn native leaves in full, the exchange fills at the pool rate and the result goes in
  // flight to People minus the destination fee. A rejection rolls the program back and only the
  // dispatch fee is gone. Nothing ever credits an AH underlying account.
  const execute = (args: ExecuteArgs) => ({
    decodedCall: { type: "PolkadotXcm", value: { type: "execute", value: args } },
    getEstimatedFees: async () => DISPATCH,
    signSubmitAndWatch: (_signer: unknown, options: unknown) => {
      const watch: WatchLog = { open: false, finalityReported: false };
      state.txs.push({ call: "swap", args, options, watch });
      const txHash = `0x${state.txs.length.toString(16).padStart(64, "0")}`;
      const withdraw = withdrawOf(args);
      const exchange = exchangeOf(args);
      const give = exchange.give.value[0]!.fun.value;
      const want = exchange.want[0]!.fun.value;
      const land = (): Outcome => {
        chain.raise();
        if (rejectLeft > 0) {
          rejectLeft -= 1;
          state.nativeAh -= DISPATCH;
          return { ok: false, dispatchError: incomplete(3, "FeesNotMet") };
        }
        if (!mayWithdraw(withdraw, DISPATCH, state.consumersAtSubmit ?? state.consumers)) {
          state.nativeAh -= DISPATCH;
          return { ok: false, dispatchError: incomplete(0, "FailedToTransactAsset") };
        }
        if (state.priceAtSubmitBps !== undefined) state.priceBps = state.priceAtSubmitBps;
        const out = underlyingFor(give);
        if (out < want) {
          state.nativeAh -= DISPATCH;
          return { ok: false, dispatchError: incomplete(2, "NoDeal") };
        }
        const debit = withdraw + DISPATCH;
        if (opts.staleDebitReads) {
          state.pendingDebit += debit;
          state.debitIn = opts.staleDebitReads;
        } else {
          state.nativeAh -= debit;
          if (chain.finalityHeld) state.unfinalDebit += debit;
        }
        if (opts.trapOnLanding) {
          state.trapped = out - CHARGED_BEFORE_TRAP;
        } else {
          state.inFlight = out - remoteFee;
          state.arrivalIn = opts.arrivalAfterReads ?? 3;
        }
        state.xcmLanded = true;
        state.lastLanding = { debit, arrived: state.inFlight };
        return { ok: true, events: [swapped(out)] };
      };
      if (state.loseAnswer === "included") land();
      if (state.loseAnswer === "dropped") state.lost = land;
      if (replacedLeft > 0) {
        replacedLeft -= 1;
        state.lost = land;
        return scriptedWatch(txHash, watch, () => ({ ok: true }));
      }
      return scriptedWatch(
        txHash,
        watch,
        state.loseAnswer === null ? land : undefined,
        opts.invalidTx
          ? new InvalidTxError({ type: "Invalid", value: { type: "Stale" } })
          : undefined,
      );
    },
  });
  const api = {
    query: {
      AssetConversion: {
        Pools: poolTable([[NATIVE_LOC, UNDERLYING_LOC]]),
      },
      System: {
        Number: chain.Number,
        BlockHash: chain.BlockHash,
        Account: {
          getValue: async (_who: unknown, options?: { at?: string }) => {
            if (state.debitIn > 0 && --state.debitIn === 0) {
              state.nativeAh -= state.pendingDebit;
              state.pendingDebit = 0n;
            }
            const unfinal =
              options?.at === "finalized" ? state.unfinalDebit - state.unfinalCredit : 0n;
            const free = state.nativeAh + unfinal;
            return {
              nonce: chain.nonce.latest,
              consumers: state.consumers,
              providers: free > 0n ? 1 : 0,
              data: { free, reserved: 0n, frozen: 0n },
            };
          },
        },
      },
    },
    constants: { Balances: { ExistentialDeposit: async () => EXISTENTIAL_DEPOSIT } },
    apis: {
      AccountNonceApi: chain.AccountNonceApi,
      AssetConversionApi: {
        // Exact-out, both directions at the same rate.
        quote_price_tokens_for_exact_tokens: async (
          giveLoc: unknown,
          _want: unknown,
          out: bigint,
        ) => {
          state.quoteCalls += 1;
          // the quote is never needed once the transfer is in flight
          if (!opts.quoteAfterXcm && state.xcmLanded) {
            throw new Error("quote called after the XCM; should be lazy");
          }
          return isNativeLoc(giveLoc) ? nativeFor(out) : (out * BUY) / QUOTED;
        },
        // What `nativeIn` buys, at the same rate.
        quote_price_exact_tokens_for_tokens: async (_a: unknown, _b: unknown, nativeIn: bigint) =>
          opts.poolDepth !== undefined && nativeIn > opts.poolDepth
            ? undefined // the runtime's answer for more than the pool can price
            : underlyingFor(nativeIn),
      },
      DryRunApi: {
        dry_run_call: async (
          _origin: unknown,
          call: { value: { value: ExecuteArgs } },
          _version: number,
          options?: { at?: string },
        ) => {
          state.dryRunsAt.push(options?.at);
          return dryRunCall(call.value.value, options?.at);
        },
      },
      // The landing shortfall is driven by `remoteFee`, not by these.
      XcmPaymentApi: xcmPaymentApi,
    },
    tx: {
      PolkadotXcm: { execute },
    },
  };
  const people = scriptedPeopleChain(state);
  // Asset Hub final: the debits it held back show at the finalized block too.
  const finalizeChain = chain.finalize;
  chain.finalize = () => {
    finalizeChain();
    state.unfinalDebit = 0n;
    state.unfinalCredit = 0n;
  };
  return {
    state,
    chain,
    nonce: chain.nonce,
    people,
    readPeople: people.read,
    peopleApi,
    client: { getTypedApi: () => api } as unknown as PolkadotClient,
    /** The chain discards the block the last program landed in, with held finality: the debit
     *  and the arrival are undone on both chains, the nonce at the latest block falls back, the
     *  finalized height passes the block, and finality runs on from here. */
    discard() {
      const landing = state.lastLanding;
      if (landing === null) throw new Error("nothing landed");
      state.lastLanding = null;
      state.nativeAh += landing.debit;
      state.unfinalDebit = 0n;
      if (state.inFlight > 0n) {
        state.inFlight = 0n;
        state.arrivalIn = 0;
      } else {
        state.underlyingPeople -= landing.arrived;
        people.unfinal = 0n;
      }
      state.xcmLanded = false;
      chain.nonce.latest = chain.nonce.finalized;
      chain.finalizedBlock = INCLUSION_BLOCK + 1;
      chain.finalHash = OTHER_HASH;
      chain.finalityHeld = false;
    },
  };
}

type World = ReturnType<typeof scriptedWorld>;

type Call = { type: string; value: { type: string; value: unknown } };
type MintArgs = { external_amount: bigint; max_fee: number };
type PsmRefusal =
  | "MintingStopped"
  | "AllSwapsStopped"
  | "ExceedsMaxPsmDebt"
  | "FeeTooHigh"
  | "BelowMinimumSwap"
  | "AmountTooSmallAfterConversion";

/** The pallet-assets id a location in the table names. */
const generalIndex = (id: unknown) =>
  (id as { interior: { value: Array<{ value: unknown }> } }).interior.value[1]!.value;
const isCash = (a: Fungible) => generalIndex(a.id) === BigInt(TOKENS.CASH.assetHubId);
const isUsdt = (a: Fungible) => generalIndex(a.id) === BigInt(TOKENS.USDT.assetHubId);

/** Scripted Asset Hub + People for the PSM tier. The burner holds USDT and nothing else: a read of
 *  its native, of the pool's keys or an exact-in quote throws, so a tick that touches the pool
 *  tier's reads fails the test. The default destination fee is the buffer exactly, so what lands
 *  is exactly what the mint was sized for. The program's fees charge exactly the measured figures
 *  in USDT and the rest of the allowance comes back to the burner. pallet-assets is modelled where
 *  it bites: an account left below min_balance by the mint or by the withdrawal is reaped, and the
 *  program then fails to withdraw or to deposit. */
function scriptedPsmWorld(
  opts: {
    remoteFee?: bigint;
    arrivalAfterReads?: number;
    /** The PSM refuses the mint with this error, at the dry run and at inclusion alike. */
    refuse?: PsmRefusal;
    /** The dry run passes anyway, so the refusal is met at inclusion. */
    refuseAtInclusion?: boolean;
  } = {},
) {
  const remoteFee = opts.remoteFee ?? BUFFER;
  const chain = scriptedChain();
  const state = {
    /** What the pool charges in USDT for the dispatch fee; raise it to move PAS under a quote. */
    dispatchUsdt: DISPATCH_USDT,
    usdtAh: 0n,
    underlyingPeople: 0n,
    inFlight: 0n,
    arrivalIn: 0,
    /** Lifted by the tests, as an operator raising the ceiling would. */
    refuse: (opts.refuse ?? null) as PsmRefusal | null,
    /** Every chain read and dry run throws while set: a transport error, not a refusal. */
    transportDown: false,
    peopleError: undefined as string | undefined,
    txs: [] as Array<{
      call: string;
      mint: MintArgs;
      args: ExecuteArgs;
      options: unknown;
      watch: WatchLog;
    }>,
  };
  const psmError = (variant: PsmRefusal) => ({
    type: "Module",
    value: { type: "Psm", value: { type: variant } },
  });
  const balanceLow = { type: "Module", value: { type: "Assets", value: { type: "BalanceLow" } } };
  const unwrap = (call: Call) => {
    if (call.type !== "Utility" || call.value.type !== "batch_all") {
      throw new Error(`expected Utility.batch_all, got ${call.type}.${call.value.type}`);
    }
    const calls = (call.value.value as { calls: Call[] }).calls;
    return { mint: calls[0]!.value.value as MintArgs, args: calls[1]!.value.value as ExecuteArgs };
  };
  const rejected = (error: unknown) => ({
    success: true,
    value: {
      execution_result: { success: false, value: { error } },
      emitted_events: [],
      forwarded_xcms: [],
    },
  });
  // The batch as the runtime runs it: the mint pays out the external minus the PSM's fee and
  // leaves the rest of the USDT on the burner; the program withdraws the minted CASH and the fee
  // allowance in USDT, moves the allowance to the fees register, teleports the CASH and deposits
  // what the fees did not spend back on the burner.
  const run = (mint: MintArgs, args: ExecuteArgs, atDryRun: boolean) => {
    if (state.refuse && !(atDryRun && opts.refuseAtInclusion)) {
      return { error: psmError(state.refuse) };
    }
    if (mint.external_amount > state.usdtAh) return { error: balanceLow };
    let usdt = state.usdtAh - mint.external_amount;
    // A mint that leaves the account below min_balance reaps it and sweeps the remainder: there is
    // no USDT left for the program to withdraw.
    if (usdt < MIN_BALANCE) return { error: incomplete(0, "FailedToTransactAsset") };
    const withdrawn = instruction(args, "WithdrawAsset") as Fungible[];
    const withdrawnCash = withdrawn.find(isCash)?.fun.value ?? 0n;
    const withdrawnUsdt = withdrawn.find(isUsdt)?.fun.value ?? 0n;
    if (withdrawnCash > psmMintOut(mint.external_amount, ROUTE.feeRate) || withdrawnUsdt > usdt) {
      return { error: incomplete(0, "FailedToTransactAsset") };
    }
    usdt -= withdrawnUsdt;
    // A withdrawal that leaves the account below min_balance reaps it too, and the refund then has
    // no live account to land in.
    if (usdt < MIN_BALANCE) return { error: incomplete(4, "FailedToTransactAsset") };
    const payFees = (instruction(args, "PayFees") as { asset: Fungible }).asset;
    if (!isUsdt(payFees) || payFees.fun.value > withdrawnUsdt) {
      return { error: incomplete(1, "NotHoldingFees") };
    }
    if (payFees.fun.value < FEES_USDT) return { error: incomplete(2, "NotHoldingFees") };
    return { teleported: withdrawnCash, usdtLeft: usdt + payFees.fun.value - FEES_USDT };
  };
  const dryRunCall = (call: Call) => {
    if (state.transportDown) throw new Error("connection dropped");
    const { mint, args } = unwrap(call);
    const outcome = run(mint, args, true);
    if ("error" in outcome) return rejected(outcome.error);
    return {
      success: true,
      value: {
        execution_result: { success: true, value: {} },
        emitted_events: [],
        forwarded_xcms: [[toPeople, [forwardedProgram(transferOf(args), outcome.teleported)]]],
      },
    };
  };
  const batchAll = ({ calls }: { calls: Call[] }) => {
    const call: Call = { type: "Utility", value: { type: "batch_all", value: { calls } } };
    const { mint, args } = unwrap(call);
    return {
      decodedCall: call,
      getEstimatedFees: async () => DISPATCH,
      signSubmitAndWatch: (_signer: unknown, options: unknown) => {
        const watch: WatchLog = { open: false, finalityReported: false };
        state.txs.push({ call: "swap", mint, args, options, watch });
        const txHash = `0x${state.txs.length.toString(16).padStart(64, "0")}`;
        return scriptedWatch(txHash, watch, () => {
          chain.raise();
          // ChargeAssetTxPayment takes the dispatch fee in USDT before anything runs.
          state.usdtAh -= state.dispatchUsdt;
          const outcome = run(mint, args, false);
          if ("error" in outcome) return { ok: false, dispatchError: outcome.error };
          state.usdtAh = outcome.usdtLeft;
          state.inFlight = outcome.teleported - remoteFee;
          state.arrivalIn = opts.arrivalAfterReads ?? 3;
          // The dispatch fee's swap to the native, then the mint.
          return { ok: true, events: [SWAPPED, MINTED] };
        });
      },
    };
  };
  const api = {
    query: {
      AssetConversion: {
        Pools: {
          getValues: async () => {
            throw new Error("pool discovery on the psm tier");
          },
        },
      },
      System: {
        Number: chain.Number,
        BlockHash: chain.BlockHash,
        Account: {
          getValue: async () => {
            throw new Error("native read on the psm tier");
          },
        },
      },
      Assets: {
        Asset: {
          getValue: async (assetId: number) => {
            if (state.transportDown) throw new Error("connection dropped");
            expect(assetId).toBe(TOKENS.USDT.assetHubId);
            return { min_balance: MIN_BALANCE };
          },
        },
        Account: {
          getValue: async (assetId: number) => {
            if (state.transportDown) throw new Error("connection dropped");
            if (assetId !== TOKENS.USDT.assetHubId) throw new Error(`asset ${assetId} read`);
            return state.usdtAh === 0n ? undefined : { balance: state.usdtAh };
          },
        },
      },
    },
    apis: {
      AccountNonceApi: chain.AccountNonceApi,
      AssetConversionApi: {
        // The one pool read the tier makes: the dispatch fee priced in USDT.
        quote_price_tokens_for_exact_tokens: async (give: unknown, _want: unknown, out: bigint) => {
          expect(give).toEqual(TOKENS.USDT.location);
          expect(out).toBe(DISPATCH);
          return state.dispatchUsdt;
        },
        quote_price_exact_tokens_for_tokens: async () => {
          throw new Error("exact-in quote on the psm tier");
        },
      },
      DryRunApi: { dry_run_call: async (_origin: unknown, call: Call) => dryRunCall(call) },
      // The program's own fees, priced in USDT and nothing else.
      XcmPaymentApi: {
        query_xcm_weight: xcmPaymentApi.query_xcm_weight,
        query_weight_to_asset_fee: async (_weight: unknown, asset: unknown) => {
          expect(asset).toEqual({ type: "V5", value: TOKENS.USDT.location });
          return { success: true, value: LOCAL_USDT };
        },
        query_delivery_fees: async (_dest: unknown, _message: unknown, asset: unknown) => {
          expect(asset).toEqual({ type: "V5", value: TOKENS.USDT.location });
          return {
            success: true,
            value: { value: [{ fun: { type: "Fungible", value: DELIVERY_USDT } }] },
          };
        },
      },
    },
    tx: {
      Psm: {
        mint: (args: MintArgs) => ({
          decodedCall: { type: "Psm", value: { type: "mint", value: args } },
        }),
      },
      PolkadotXcm: {
        execute: (args: ExecuteArgs) => ({
          decodedCall: { type: "PolkadotXcm", value: { type: "execute", value: args } },
        }),
      },
      Utility: { batch_all: batchAll },
    },
  };
  const people = scriptedPeopleChain(state);
  return {
    state,
    nonce: chain.nonce,
    people,
    readPeople: people.read,
    peopleApi: scriptedPeople({ fee: () => remoteFee, error: () => state.peopleError }),
    client: { getTypedApi: () => api } as unknown as PolkadotClient,
  };
}

type Exchange = {
  give: { type: string; value: Fungible[] | { type: string; value: { id: unknown } } };
  want: Fungible[];
  maximal: boolean;
};
const exchangesOf = (args: ExecuteArgs) =>
  args.message.value.filter((i) => i.type === "ExchangeAsset").map((i) => i.value as Exchange);
const isNativeLoc = (location: unknown) => (location as { parents: number }).parents === 1;

/** Scripted Asset Hub + People for the stable pool tier. The burner holds the stable and nothing
 *  else: a read of its native throws. Two pools at scripted rates, the stable's to the native and
 *  the native's to CASH. The program's fees charge exactly the measured figures in the stable and
 *  the rest of the allowance comes back to the burner; pallet-assets reaps an account a withdrawal
 *  leaves below min_balance, as on the PSM tier. */
function scriptedStableWorld(
  opts: {
    stable?: "USDC" | "USDT";
    remoteFee?: bigint;
    arrivalAfterReads?: number;
    /** The most stable the stable pool can price in one exchange. */
    stablePoolDepth?: bigint;
    /** The stable the stable pool holds, when shallower than STABLE_RESERVE. */
    stableReserve?: bigint;
    /** The most native the CASH pool can price in one exchange. */
    poolDepth?: bigint;
    /** The stable pool's rate at inclusion, in bps of the sizing rate, when it differs. */
    stableAtSubmitBps?: bigint;
    /** The CASH pool's rate at inclusion, in bps of the sizing rate, when it differs. */
    priceAtSubmitBps?: bigint;
    /** The pool's stable price for the submitted program's dispatch fee, when it differs from
     *  the stand-in's. */
    dispatchOnProgram?: bigint;
    /** What ChargeAssetTxPayment takes at the submit, when it differs from the price. */
    dispatchAtSubmit?: bigint;
    /** Asset Hub's dry run rejects the program at InitiateTransfer with this XCM error. */
    assetHubDryRunError?: string;
    peopleDryRunError?: string;
    trapOnAssetHub?: bigint;
    trapOnPeople?: bigint;
  } = {},
) {
  const token = opts.stable === "USDT" ? TOKENS.USDT : TOKENS.USDC;
  const remoteFee = opts.remoteFee ?? BUFFER;
  const chain = scriptedChain();
  const state = {
    /** The CASH pool's native price for CASH, in bps of the sizing-time rate. */
    priceBps: 10_000n,
    /** The stable pool's stable price for the native, in bps of the sizing-time rate. */
    stableBps: 10_000n,
    /** What the pool charges in the stable for the dispatch fee; raise it to move PAS. */
    dispatchStable: DISPATCH_STABLE,
    dispatchOnProgram: opts.dispatchOnProgram,
    dispatchAtSubmit: opts.dispatchAtSubmit,
    /** The stable pool's rate at inclusion, applied on every real submit while set. */
    stableAtSubmitBps: opts.stableAtSubmitBps,
    /** The CASH pool's rate at inclusion, applied on every real submit while set. */
    priceAtSubmitBps: opts.priceAtSubmitBps,
    stableAh: 0n,
    underlyingPeople: 0n,
    inFlight: 0n,
    arrivalIn: 0,
    assetReads: 0,
    peopleError: undefined as string | undefined,
    txs: [] as Array<{ call: string; args: ExecuteArgs; options: unknown; watch: WatchLog }>,
  };
  const isStable = (a: Fungible) => generalIndex(a.id) === BigInt(token.assetHubId);
  const nativeFor = (out: bigint) => (((out * QUOTED) / BUY) * state.priceBps) / 10_000n;
  const underlyingFor = (nativeIn: bigint) =>
    (((nativeIn * BUY) / QUOTED) * 10_000n) / state.priceBps;
  const stableFor = (nativeOut: bigint) =>
    (((nativeOut * STABLE_QUOTED) / QUOTED) * state.stableBps) / 10_000n;
  const nativeOutFor = (stableIn: bigint) =>
    (((stableIn * QUOTED) / STABLE_QUOTED) * 10_000n) / state.stableBps;
  // The program as the runtime runs it: the stable withdrawn and the allowance moved to the fees
  // register, the first exchange at the stable pool's rate, the second at the CASH pool's, the
  // CASH teleported and the unspent allowance deposited back. A withdrawal that would leave the
  // account under min_balance takes the rest with it into the holding, and the account is gone
  // until a deposit of min_balance revives it.
  const run = (args: ExecuteArgs, atDryRun: boolean) => {
    const withdrawn = instruction(args, "WithdrawAsset") as Fungible[];
    if (withdrawn.length !== 1 || !isStable(withdrawn[0]!)) {
      return { error: incomplete(0, "FailedToTransactAsset") };
    }
    const withdraw = withdrawn[0]!.fun.value;
    if (withdraw > state.stableAh) return { error: incomplete(0, "FailedToTransactAsset") };
    const left = state.stableAh - withdraw;
    const swept = left < MIN_BALANCE ? left : 0n;
    const payFees = (instruction(args, "PayFees") as { asset: Fungible }).asset;
    if (!isStable(payFees) || payFees.fun.value > withdraw) {
      return { error: incomplete(1, "NotHoldingFees") };
    }
    if (payFees.fun.value < FEES_STABLE) return { error: incomplete(4, "NotHoldingFees") };
    const [first, second] = exchangesOf(args);
    const give = (first!.give.value as Fungible[])[0]!.fun.value;
    if (give !== withdraw - payFees.fun.value) return { error: incomplete(2, "NoDeal") };
    if (!atDryRun && state.stableAtSubmitBps !== undefined) {
      state.stableBps = state.stableAtSubmitBps;
    }
    if (!atDryRun && state.priceAtSubmitBps !== undefined) state.priceBps = state.priceAtSubmitBps;
    const nativeOut = nativeOutFor(give);
    if (nativeOut < first!.want[0]!.fun.value) return { error: incomplete(2, "NoDeal") };
    const named = (second!.give.value as { type: string; value: { id: unknown } }).value.id;
    if (second!.give.type !== "Wild" || !isNativeLoc(named)) {
      return { error: incomplete(3, "NoDeal") };
    }
    const cashOut = underlyingFor(nativeOut);
    if (cashOut < second!.want[0]!.fun.value) return { error: incomplete(3, "NoDeal") };
    // A swept stable sits in the holding beside the CASH and sorts first. A transfer that counts
    // one asset teleports it, which Asset Hub refuses; one that names the CASH leaves it.
    const filter = (
      transferOf(args) as unknown as { assets: Array<{ value: { value: { type: string } } }> }
    ).assets[0]!.value.value;
    if (swept > 0n && filter.type !== "AllOf") {
      return { error: incomplete(4, "UntrustedTeleportLocation") };
    }
    // The refund, the swept stable with it, revives a reaped account only at min_balance.
    const refund = swept + payFees.fun.value - FEES_STABLE;
    if (swept > 0n && refund < MIN_BALANCE)
      return { error: incomplete(6, "FailedToTransactAsset") };
    return { teleported: cashOut, stableLeft: left + payFees.fun.value - FEES_STABLE };
  };
  const rejected = (error: unknown) => ({
    success: true,
    value: {
      execution_result: { success: false, value: { error } },
      emitted_events: [],
      forwarded_xcms: [],
    },
  });
  const dryRunCall = (args: ExecuteArgs) => {
    if (opts.assetHubDryRunError) return rejected(incomplete(4, opts.assetHubDryRunError));
    const outcome = run(args, true);
    if ("error" in outcome) return rejected(outcome.error);
    return {
      success: true,
      value: {
        execution_result: { success: true, value: {} },
        emitted_events: trapped(opts.trapOnAssetHub),
        forwarded_xcms: [[toPeople, [forwardedProgram(transferOf(args), outcome.teleported)]]],
      },
    };
  };
  /** The pool's stable price for the submitted program's dispatch. Follows the stand-in's unless
   *  a test sets it. */
  const dispatchOnProgram = () => state.dispatchOnProgram ?? state.dispatchStable;
  const execute = (args: ExecuteArgs) => ({
    decodedCall: { type: "PolkadotXcm", value: { type: "execute", value: args } },
    getEstimatedFees: async (_from: unknown, options: unknown) => {
      expect(options).toEqual({ asset: token.location });
      // The stand-in carries the bare fees as its allowance, the submitted program the cushioned
      // one. The fee grows with the call's length, so the two can price apart.
      const payFees = (instruction(args, "PayFees") as { asset: Fungible }).asset.fun.value;
      return payFees === FEES_STABLE ? DISPATCH : DISPATCH + 1n;
    },
    signSubmitAndWatch: (_signer: unknown, options: unknown) => {
      const watch: WatchLog = { open: false, finalityReported: false };
      state.txs.push({ call: "swap", args, options, watch });
      const txHash = `0x${state.txs.length.toString(16).padStart(64, "0")}`;
      return scriptedWatch(txHash, watch, () => {
        chain.raise();
        // ChargeAssetTxPayment takes the dispatch fee in the stable before anything runs.
        state.stableAh -= state.dispatchAtSubmit ?? dispatchOnProgram();
        const outcome = run(args, false);
        if ("error" in outcome) return { ok: false, dispatchError: outcome.error };
        state.stableAh = outcome.stableLeft;
        state.inFlight = outcome.teleported - remoteFee;
        state.arrivalIn = opts.arrivalAfterReads ?? 3;
        return { ok: true, events: [SWAPPED, SWAPPED] };
      });
    },
  });
  const api = {
    query: {
      AssetConversion: {
        Pools: poolTable([
          [NATIVE_LOC, UNDERLYING_LOC],
          [NATIVE_LOC, token.location],
        ]),
      },
      System: {
        Number: chain.Number,
        BlockHash: chain.BlockHash,
        Account: {
          getValue: async () => {
            throw new Error("native read on the stable pool tier");
          },
        },
      },
      Assets: {
        Asset: {
          getValue: async (assetId: number) => {
            expect(assetId).toBe(token.assetHubId);
            state.assetReads += 1;
            return { min_balance: MIN_BALANCE };
          },
        },
        Account: {
          getValue: async (assetId: number) => {
            if (assetId !== token.assetHubId) throw new Error(`asset ${assetId} read`);
            return state.stableAh === 0n ? undefined : { balance: state.stableAh };
          },
        },
      },
    },
    apis: {
      AccountNonceApi: chain.AccountNonceApi,
      AssetConversionApi: {
        // Exact-out on either pool: the native for CASH, or the stable for the native. The dispatch
        // fee is the one native amount priced in the stable, for the stand-in and for the program.
        quote_price_tokens_for_exact_tokens: async (give: unknown, _want: unknown, out: bigint) => {
          if (isNativeLoc(give)) return nativeFor(out);
          expect(give).toEqual(token.location);
          if (out === DISPATCH) return state.dispatchStable;
          if (out === DISPATCH + 1n) return dispatchOnProgram();
          return stableFor(out);
        },
        // Exact-in on either pool, undefined above the pool's depth.
        quote_price_exact_tokens_for_tokens: async (
          give: unknown,
          _want: unknown,
          amount: bigint,
        ) => {
          if (isNativeLoc(give)) {
            return opts.poolDepth !== undefined && amount > opts.poolDepth
              ? undefined
              : underlyingFor(amount);
          }
          return opts.stablePoolDepth !== undefined && amount > opts.stablePoolDepth
            ? undefined
            : nativeOutFor(amount);
        },
        get_reserves: async (native: unknown, stable: unknown) => {
          expect(isNativeLoc(native)).toBe(true);
          expect(stable).toEqual(token.location);
          const reserve = opts.stableReserve ?? STABLE_RESERVE;
          return [reserve * 1_000n, reserve];
        },
      },
      DryRunApi: {
        dry_run_call: async (_origin: unknown, call: { value: { value: ExecuteArgs } }) =>
          dryRunCall(call.value.value),
      },
      // The program's own fees, priced in the stable and nothing else.
      XcmPaymentApi: {
        query_xcm_weight: xcmPaymentApi.query_xcm_weight,
        query_weight_to_asset_fee: async (_weight: unknown, asset: unknown) => {
          expect(asset).toEqual({ type: "V5", value: token.location });
          return { success: true, value: LOCAL_STABLE };
        },
        query_delivery_fees: async (_dest: unknown, _message: unknown, asset: unknown) => {
          expect(asset).toEqual({ type: "V5", value: token.location });
          return {
            success: true,
            value: { value: [{ fun: { type: "Fungible", value: DELIVERY_QUOTED } }] },
          };
        },
      },
    },
    tx: { PolkadotXcm: { execute } },
  };
  const people = scriptedPeopleChain(state);
  return {
    state,
    nonce: chain.nonce,
    people,
    readPeople: people.read,
    peopleApi: scriptedPeople({
      fee: () => remoteFee,
      error: () => opts.peopleDryRunError ?? state.peopleError,
      trap: opts.trapOnPeople,
    }),
    client: { getTypedApi: () => api } as unknown as PolkadotClient,
  };
}

type Driveable = Pick<World, "client" | "peopleApi" | "readPeople" | "nonce"> & {
  state: { txs: Array<{ call: string; watch: WatchLog }> };
};

/** Drives `world` one tick at a time until done or `ticks` ticks. */
async function drive(
  world: Driveable,
  ticks: number,
  state: TickState = freshTickState(),
  route: ConversionRoute = POOL,
  quotedDeposit?: bigint,
  overrides: Partial<TickOnceInput> = {},
) {
  const steps: FundingStep[] = [];
  const transients: string[] = [];
  let now = 1_000;
  for (let tick = 0; tick < ticks; tick += 1) {
    now += 1_000;
    const outcome = await tickOnce(
      {
        api: (world.client as unknown as { getTypedApi: () => never }).getTypedApi(),
        peopleApi: world.peopleApi as never,
        route,
        transfer: "teleport",
        ...(route.tier === "pool"
          ? { pool: { native: NATIVE_LOC as never, underlying: UNDERLYING_LOC as never } }
          : {}),
        ...(route.tier === "pool" && route.external !== undefined
          ? {
              stablePool: {
                native: NATIVE_LOC as never,
                underlying: TOKENS[route.external].location as never,
              },
            }
          : {}),
        address: "5Burner",
        signer: {} as never,
        beneficiaryHex: BENEFICIARY_HEX,
        settleAmount: SETTLE,
        peopleParaId: PEOPLE_PARA,
        assetHubParaId: ASSET_HUB_PARA,
        remoteFeeBuffer: BUFFER,
        keepNativeForFees: KEEP,
        slippagePct: 2,
        ...(quotedDeposit === undefined ? {} : { quotedDeposit }),
        tickTimeoutMs: 1_000,
        inclusionTimeoutMs: 1_000,
        signOptions: SIGN_OPTIONS,
        readUnderlyingOnPeople: world.readPeople,
        now: () => now,
        onTransientError: (e) => transients.push(e instanceof Error ? e.message : String(e)),
        ...overrides,
      },
      state,
    );
    steps.push(outcome.step);
    if (outcome.step === "done") break;
  }
  return { steps, state, transients, txs: world.state.txs.map((t) => t.call) };
}

describe("tickOnce", () => {
  it("turns a deposit into CASH on People one tick at a time: funding program, arrival, done", async () => {
    const world = scriptedWorld({ arrivalAfterReads: 2 });
    // Nothing has arrived: the tick waits and the clock has not started.
    const idle = await drive(world, 1);
    expect(idle.steps).toEqual(["await-native"]);
    expect(idle.state.fundsSeenAt).toBeNull();

    world.state.nativeAh = MAX_IN + KEEP;
    const run = await drive(world, 6, idle.state);
    expect(run.steps).toEqual(["swap", "await-arrival", "done"]);
    expect(run.txs).toEqual(["swap"]);
    expect(run.state).toMatchObject({ attempts: 1, xcmSubmitted: true });
    // The clock started on the first tick that saw funds, and only then.
    expect(run.state.fundsSeenAt).toBe(2_000);
    expect(world.state.underlyingPeople).toBeGreaterThanOrEqual(SETTLE);
    // Nothing native is left behind: the burner ends at zero by construction.
    expect(world.state.nativeAh).toBe(0n);
    expect(run.transients).toEqual([]);
  });

  it("builds the funding program: exact fee allowances, the whole balance converted, measured weight declared", async () => {
    const world = scriptedWorld();
    world.state.nativeAh = FUND; // a generous sender
    await drive(world, 1);
    const [tx] = world.state.txs;
    const args = tx!.args;
    // The withdrawal is the balance minus the dispatch fee the account pays up front.
    expect((instruction(args, "WithdrawAsset") as Fungible[])[0]!.fun.value).toBe(FUND - DISPATCH);
    // The fee allowance is exactly the measured local plus delivery fee.
    const payFees = instruction(args, "PayFees") as { asset: Fungible };
    expect(payFees.asset.fun.value).toBe(PAYFEES);
    // Everything the fees leave is given, not just the quote for the target, and the floor is the
    // requirement itself.
    const exchange = exchangeOf(args);
    expect(exchange.give.value[0]!.fun.value).toBe(FUND - OVERHEAD);
    expect(exchange.give.value[0]!.fun.value).toBeGreaterThan(MAX_IN);
    // The surplus puts the slippage share of the quote above the target.
    const quoted = ((FUND - OVERHEAD) * BUY) / QUOTED;
    expect(exchange.want[0]!.fun.value).toBe((quoted * 9_800n) / 10_000n);
    expect(exchange.maximal).toBe(true);
    const transfer = instruction(args, "InitiateTransfer") as {
      destination: { interior: { value: { value: number } } };
      remote_fees: { value: { value: Fungible[] } };
      preserve_origin: boolean;
      remote_xcm: Array<{ type: string; value?: unknown }>;
    };
    expect(transfer.destination.interior.value.value).toBe(1004);
    expect(transfer.remote_fees.value.value[0]!.fun.value).toBe(EARMARK);
    expect(transfer.preserve_origin).toBe(false);
    expect(transfer.remote_xcm.map((i) => i.type)).toEqual([
      "SetHints",
      "RefundSurplus",
      "DepositAsset",
    ]);
    const deposit = transfer.remote_xcm[2]!.value as {
      beneficiary: { interior: { value: { value: { id: string } } } };
    };
    // papi encodes fixed-size binaries from their hex-string form
    expect(deposit.beneficiary.interior.value.value.id).toBe(`0x${"07".repeat(32)}`);
    // The declared ceiling is exactly the weighed weight.
    expect(args.max_weight).toEqual({ ref_time: 1_000_000n, proof_size: 1_000n });
    // Dispatched in native with the tick's anchor, no fee-asset override.
    expect(tx!.options).toEqual(SIGN_OPTIONS);
    expect(world.state.nativeAh).toBe(0n);
  });

  it("holds after its own submit while the debit is not yet visible, instead of converting again", async () => {
    const world = scriptedWorld({ staleDebitReads: 2 });
    world.state.nativeAh = MAX_IN + KEEP;
    const run = await drive(world, 3);
    // Ticks 2 and 3 still read the native as present: in flight, not "convert again".
    expect(run.steps).toEqual(["swap", "await-arrival", "await-arrival"]);
    expect(run.txs).toEqual(["swap"]);
  });

  it("falls back to buying the target when the pool cannot absorb the whole deposit", async () => {
    const world = scriptedWorld({ poolDepth: MAX_IN });
    world.state.nativeAh = FUND;
    const run = await drive(world, 1);
    expect(run.steps).toEqual(["swap"]);
    expect(exchangeOf(world.state.txs[0]!.args).give.value[0]!.fun.value).toBe(MAX_IN);
    expect(run.transients[0]).toContain("cannot absorb");
    // The surplus stays on the burner, reachable through its secret.
    expect(world.state.nativeAh).toBe(FUND - MAX_IN - OVERHEAD);
  });

  it("fails loudly on a shortfall, and a re-armed state can buy the deficit from a new deposit", async () => {
    // The destination fee rose between the dry run and the execution and eats past the buffer:
    // People lands short of the target.
    const world = scriptedWorld({
      remoteFee: BUFFER * 3n,
      remoteFeeAtDryRun: BUFFER,
      arrivalAfterReads: 1,
      quoteAfterXcm: true,
    });
    world.state.nativeAh = MAX_IN + KEEP;
    const state = freshTickState();
    await drive(world, 1, state); // the submit
    await expect(drive(world, 1, state)).rejects.toBeInstanceOf(FundingShortfallError);
    expect(world.state.underlyingPeople).toBeLessThan(SETTLE);

    // Latches released and more native sent: the deficit is bought and moved.
    Object.assign(state, freshTickState());
    world.state.nativeAh = MAX_IN + KEEP;
    const retry = await drive(world, 6, state);
    expect(retry.steps.at(-1)).toBe("done");
    expect(retry.txs).toEqual(["swap", "swap"]);
  });

  it("with the xcm latch still held, a new deposit is never converted", async () => {
    const world = scriptedWorld({
      remoteFee: BUFFER * 3n,
      remoteFeeAtDryRun: BUFFER,
      arrivalAfterReads: 1,
    });
    world.state.nativeAh = MAX_IN + KEEP;
    const state = freshTickState();
    await drive(world, 1, state);
    await expect(drive(world, 1, state)).rejects.toBeInstanceOf(FundingShortfallError);

    world.state.nativeAh = MAX_IN + KEEP;
    await expect(drive(world, 1, state)).rejects.toBeInstanceOf(FundingShortfallError);
    expect(world.state.txs.map((t) => t.call)).toEqual(["swap"]);
  });

  it("finds the CASH the program left in People's trap, short of the amount sent by what the chain charged, and ends the run as trapped", async () => {
    const world = scriptedWorld({ trapOnLanding: true });
    world.state.nativeAh = MAX_IN + KEEP;
    const state = freshTickState();
    await drive(world, 1, state); // the submit
    // What went out, as the exchange reported it at inclusion, and the earmark it carried.
    expect(state.sentToPeople).toBe(world.state.trapped! + CHARGED_BEFORE_TRAP);
    expect(state.peopleFeeCash).toBe(50_000n);
    const error = await drive(world, 1, state).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(FundingTrappedError);
    expect(error).toMatchObject({ amount: world.state.trapped, claimerHex: BENEFICIARY_HEX });
    expect((error as FundingTrappedError).key).toBe(
      await trapKey(BENEFICIARY_HEX, world.state.trapped!),
    );
    // Nothing converts again while the trap stands.
    expect(world.state.txs.map((t) => t.call)).toEqual(["swap"]);
  });

  it("takes the deposit as gone when a fork takes its block before a program went out, and as back when it returns", async () => {
    // Seen, but the program is refused before it goes out.
    const world = scriptedWorld({ assetHubDryRunError: "FeesNotMet" });
    world.state.nativeAh = ASK + KEEP;
    const state = freshTickState();
    await expect(drive(world, 1, state)).rejects.toThrow(/not submitted/);
    expect(state.fundsSeenAt).toBe(2_000);

    // A fork takes the block the deposit was in: the burner is empty, and nothing went out.
    world.state.nativeAh = 0n;
    const gone = await drive(world, 1, state, POOL, undefined, { now: () => 5_000 });
    expect(gone.steps).toEqual(["await-native"]);
    expect(state).toMatchObject({ fundsSeenAt: null, depositLeftAt: 5_000 });

    // Still gone later: the time it first left stands.
    await drive(world, 1, state, POOL, undefined, { now: () => 9_000 });
    expect(state.depositLeftAt).toBe(5_000);

    // Back in a best block: seen again, and no longer gone.
    world.state.nativeAh = ASK + KEEP;
    await expect(drive(world, 1, state)).rejects.toThrow(/not submitted/);
    expect(state).toMatchObject({ fundsSeenAt: 2_000, depositLeftAt: null });
    expect(world.state.txs).toEqual([]);
  });

  it("stamps when each read started by what it found, and nothing for a read that fails", async () => {
    const world = scriptedWorld({ assetHubDryRunError: "FeesNotMet" });
    world.state.nativeAh = ASK + KEEP;
    const state = freshTickState();
    await expect(drive(world, 1, state, POOL, undefined, { now: () => 1_000 })).rejects.toThrow(
      /not submitted/,
    );
    expect(state).toMatchObject({ emptyReadAt: null, heldReadAt: 1_000 });
    world.state.nativeAh = 0n;
    await drive(world, 1, state, POOL, undefined, { now: () => 5_000 });
    expect(state).toMatchObject({ emptyReadAt: 5_000, heldReadAt: 1_000, depositLeftAt: 5_000 });

    // A read that fails stamps nothing.
    const failing = {
      now: () => 9_000,
      readUnderlyingOnPeople: () => Promise.reject(new Error("rpc down")),
    };
    await expect(drive(world, 1, state, POOL, undefined, failing)).rejects.toThrow(/rpc down/);
    expect(state).toMatchObject({ emptyReadAt: 5_000, heldReadAt: 1_000 });

    // Money of any amount, short of the deposit too.
    world.state.nativeAh = 1n;
    await drive(world, 1, state, POOL, undefined, { now: () => 13_000 });
    expect(state).toMatchObject({ emptyReadAt: 5_000, heldReadAt: 13_000 });
  });

  it("keeps waiting for a deposit that left when a tick reads it back and then fails, so a second fork still counts", async () => {
    const world = scriptedWorld({ assetHubDryRunError: "FeesNotMet" });
    world.state.nativeAh = ASK + KEEP;
    const state = freshTickState();
    await expect(drive(world, 1, state)).rejects.toThrow(/not submitted/);
    world.state.nativeAh = 0n;
    await drive(world, 1, state, POOL, undefined, { now: () => 5_000 });
    expect(state.depositLeftAt).toBe(5_000);

    // Back in a block; the tick reads it, then the pool quote fails.
    world.state.nativeAh = ASK + KEEP;
    const base = (
      world.client as unknown as { getTypedApi: () => Record<string, never> }
    ).getTypedApi() as unknown as { apis: { AssetConversionApi: object } };
    const flaky = {
      ...base,
      apis: {
        ...base.apis,
        AssetConversionApi: {
          ...base.apis.AssetConversionApi,
          quote_price_tokens_for_exact_tokens: () => Promise.reject(new Error("quote timed out")),
        },
      },
    };
    const failing = { now: () => 9_000, api: flaky as never };
    await expect(drive(world, 1, state, POOL, undefined, failing)).rejects.toThrow(
      /quote timed out/,
    );
    expect(state.depositLeftAt).toBe(5_000);

    // A second fork drops that block: still the deposit that left, read empty again.
    world.state.nativeAh = 0n;
    await drive(world, 1, state, POOL, undefined, { now: () => 13_000 });
    expect(state).toMatchObject({ depositLeftAt: 5_000, emptyReadAt: 13_000 });
  });

  it("ends the wait for a deposit that left once any money is on the burner again, short of the gate included", async () => {
    const world = scriptedWorld({ assetHubDryRunError: "FeesNotMet" });
    world.state.nativeAh = ASK + KEEP;
    const state = freshTickState();
    await expect(drive(world, 1, state)).rejects.toThrow(/not submitted/);
    world.state.nativeAh = 0n;
    await drive(world, 1, state, POOL, undefined, { now: () => 5_000 });
    expect(state.depositLeftAt).toBe(5_000);

    // The buyer sends again, less than the gate: not the deposit, but no longer the one that left.
    world.state.nativeAh = KEEP + 1n;
    const short = await drive(world, 1, state, POOL, undefined, { now: () => 9_000 });
    expect(short.steps).toEqual(["await-native"]);
    expect(state).toMatchObject({ fundsSeenAt: null, depositLeftAt: null });
  });

  it("does not take a deposit left short as gone: only an empty burner is a deposit that left", async () => {
    const world = scriptedWorld({ rejectSubmits: 1 });
    world.state.nativeAh = ASK + KEEP;
    const state = freshTickState();
    await expect(drive(world, 1, state)).rejects.toThrow(/dispatch rejected/);
    // The rejection took its fee and the pool moved: what is left is short of the program.
    world.state.priceBps = 10_300n;
    const short = await drive(world, 2, state);
    expect(short.steps).toEqual(["await-native", "await-native"]);
    expect(state).toMatchObject({ fundsSeenAt: 2_000, depositLeftAt: null });
  });

  it("names the failed instruction on a rejection, keeps the deposit native, and retries with fresh estimates", async () => {
    // The runtime refuses the send. The program rolls back whole and the account is only the
    // dispatch fee lighter, so a deposit asked with headroom still clears the gate next tick.
    const world = scriptedWorld({ rejectSubmits: 1 });
    world.state.nativeAh = ASK + KEEP;
    const state = freshTickState();
    await expect(drive(world, 1, state)).rejects.toThrow(
      /funding program dispatch rejected: InitiateTransfer failed with FeesNotMet/,
    );
    expect(world.state.nativeAh).toBe(ASK + KEEP - DISPATCH);
    // The answer is known, so no submit is owed one.
    expect(state).toMatchObject({ attempts: 1, xcmSubmitted: false, nonceAtSubmit: null });

    const retry = await drive(world, 1, state);
    expect(retry.steps).toEqual(["swap"]);
    expect(state).toMatchObject({ attempts: 2, xcmSubmitted: true });
    // Nothing is padded: the retry is priced afresh from the remaining balance, and the burner
    // still ends at zero.
    const second = world.state.txs[1]!.args;
    const balance = ASK + KEEP - DISPATCH;
    expect((instruction(second, "PayFees") as { asset: Fungible }).asset.fun.value).toBe(PAYFEES);
    expect((instruction(second, "WithdrawAsset") as Fungible[])[0]!.fun.value).toBe(
      balance - DISPATCH,
    );
    expect(world.state.nativeAh).toBe(0n);
  });

  it("a program rejected at inclusion leaves the deposit native minus the dispatch fee, and retries next tick", async () => {
    // The pool moves past the floor after every quote, inside the program's own block. The floor
    // refuses the short fill and the whole program rolls back.
    const world = scriptedWorld({ priceAtSubmitBps: 10_600n });
    world.state.nativeAh = ASK + KEEP;
    const state = freshTickState();
    const facts: ConversionFact[] = [];
    await expect(
      drive(world, 1, state, POOL, undefined, { onConversion: (fact) => facts.push(fact) }),
    ).rejects.toThrow(/funding program dispatch rejected: ExchangeAsset failed with NoDeal/);
    expect(facts).toEqual([{ type: "prepared" }]);
    expect(world.state.nativeAh).toBe(ASK + KEEP - DISPATCH);
    expect(state).toMatchObject({ attempts: 1, xcmSubmitted: false });

    // Back at the sizing price, the next tick converts.
    world.state.priceAtSubmitBps = undefined;
    world.state.priceBps = 10_000n;
    const retry = await drive(world, 1, state);
    expect(retry.steps).toEqual(["swap"]);
    expect(state.xcmSubmitted).toBe(true);
    expect(world.state.nativeAh).toBe(0n);
  });

  it("converts a burner the chain will not close, and leaves the existential deposit on it", async () => {
    const world = scriptedWorld({ arrivalAfterReads: 1 });
    world.state.nativeAh = MAX_IN + KEEP + EXISTENTIAL_DEPOSIT;
    world.state.consumers = 1;
    const run = await drive(world, 3);
    expect(run.steps).toEqual(["swap", "done"]);
    expect(run.txs).toEqual(["swap"]);
    expect(withdrawOf(world.state.txs[0]!.args)).toBe(MAX_IN + KEEP - DISPATCH);
    expect(world.state.nativeAh).toBe(EXISTENTIAL_DEPOSIT);
    expect(world.state.underlyingPeople).toBeGreaterThanOrEqual(SETTLE);
    expect(run.transients).toEqual([]);
  });

  it("leaves the existential deposit once the chain refused the withdrawal, whatever the burner shows", async () => {
    // The reference is taken after the tick's read and its dry run, and is gone again by the next
    // read: every read shows a burner the program may empty, and the chain will not close it.
    const world = scriptedWorld({ arrivalAfterReads: 1 });
    world.state.nativeAh = ASK + KEEP;
    world.state.consumersAtSubmit = 1;
    const state = freshTickState();
    await expect(drive(world, 1, state)).rejects.toThrow(
      /funding program dispatch rejected: WithdrawAsset failed with FailedToTransactAsset/,
    );
    expect(withdrawOf(world.state.txs[0]!.args)).toBe(ASK + KEEP - DISPATCH);
    expect(state.rejections).toBe(1);

    const retry = await drive(world, 2, state);
    expect(retry.steps).toEqual(["swap", "done"]);
    expect(withdrawOf(world.state.txs[1]!.args)).toBe(
      ASK + KEEP - DISPATCH - EXISTENTIAL_DEPOSIT - DISPATCH,
    );
    expect(world.state.nativeAh).toBe(EXISTENTIAL_DEPOSIT);
  });

  it("converts a small burner the chain will not close at the ask, a refused attempt included", async () => {
    // Small enough that the headroom is under the existential deposit: after the refused attempt's
    // fee, only what the ask carries on top still clears the gate.
    const small = { settleAmount: 20_000n, remoteFeeBuffer: 1_000n };
    const quoted = ((small.settleAmount + small.remoteFeeBuffer) * QUOTED) / BUY;
    expect(withHeadroom(quoted, DEFAULT_SLIPPAGE_PCT) - quoted).toBeLessThan(EXISTENTIAL_DEPOSIT);
    const world = scriptedWorld({ arrivalAfterReads: 1, remoteFee: 500n });
    const api = (world.client as unknown as { getTypedApi: () => never }).getTypedApi();
    world.state.nativeAh = await sizeNativeBudget({
      client: world.client,
      underlyingAssetId: 50_000_413,
      ...small,
      keepNativeForFees: KEEP,
      keepAliveNative: await keepAliveNative(api, DISPATCH),
    });
    world.state.consumersAtSubmit = 1;
    const state = freshTickState();
    await expect(drive(world, 1, state, POOL, undefined, small)).rejects.toThrow(
      /WithdrawAsset failed with FailedToTransactAsset/,
    );

    const retry = await drive(world, 2, state, POOL, undefined, small);
    expect(retry.steps).toEqual(["swap", "done"]);
    expect(world.state.nativeAh).toBe(EXISTENTIAL_DEPOSIT);
    expect(world.state.underlyingPeople).toBeGreaterThanOrEqual(small.settleAmount);
  });
});

describe("tickOnce on the PSM tier", () => {
  it("mints the USDT through the PSM and teleports the CASH one tick at a time: batch, arrival, done", async () => {
    const world = scriptedPsmWorld({ arrivalAfterReads: 2 });
    const idle = await drive(world, 1, freshTickState(), ROUTE);
    expect(idle.steps).toEqual(["await-native"]);
    expect(idle.state.fundsSeenAt).toBeNull();

    world.state.usdtAh = PSM_DEPOSIT;
    const run = await drive(world, 6, idle.state, ROUTE);
    expect(run.steps).toEqual(["swap", "await-arrival", "done"]);
    expect(run.txs).toEqual(["swap"]);
    expect(run.state).toMatchObject({ attempts: 1, xcmSubmitted: true, psmRefusals: 0 });
    // The destination fee took the buffer exactly, so the target landed. The burner keeps USDt's
    // min_balance, which kept its account alive through the batch, the unspent tenth of the fee
    // allowance the program deposited back, and the margin the dispatch fee did not need.
    expect(world.state.underlyingPeople).toBe(PSM_LANDED);
    expect(PSM_LANDED).toBeGreaterThanOrEqual(SETTLE);
    expect(world.state.usdtAh).toBe(MIN_BALANCE + ALLOWANCE - FEES_USDT + DISPATCH_MARGIN_USDT);

    const [tx] = world.state.txs;
    // The mint takes everything the dispatch fee with its margin and the held-back USDT leave, at
    // the route's fee verbatim, so it covers the target.
    expect(tx!.mint.external_amount).toBe(
      PSM_DEPOSIT - DISPATCH_USDT - DISPATCH_MARGIN_USDT - HELD_BACK,
    );
    expect(psmMintOut(tx!.mint.external_amount, ROUTE.feeRate)).toBeGreaterThanOrEqual(BUY);
    expect(tx!.mint.max_fee).toBe(ROUTE.feeRate);
    // The program withdraws what the mint paid out and the fee allowance in USDT, pays the fees
    // from that allowance, exchanges nothing, and ends by refunding the surplus.
    const withdrawn = instruction(tx!.args, "WithdrawAsset") as Fungible[];
    // Everything the mint paid out.
    expect(withdrawn.find(isCash)!.fun.value).toBe(PSM_LANDED + BUFFER);
    expect(withdrawn.find(isUsdt)!.fun.value).toBe(ALLOWANCE);
    const payFees = (instruction(tx!.args, "PayFees") as { asset: Fungible }).asset;
    expect(isUsdt(payFees)).toBe(true);
    expect(payFees.fun.value).toBe(ALLOWANCE);
    expect(instruction(tx!.args, "ExchangeAsset")).toBeUndefined();
    expect(tx!.args.message.value.slice(-2).map((i) => i.type)).toEqual([
      "RefundSurplus",
      "DepositAsset",
    ]);
    expect(transferOf(tx!.args).remote_fees.value.value[0]!.fun.value).toBe(EARMARK);
    expect(tx!.args.max_weight).toEqual({ ref_time: 1_000_000n, proof_size: 1_000n });
    // The dispatch fee is charged in USDT, with the tick's anchor.
    expect(tx!.options).toEqual({ asset: TOKENS.USDT.location, ...SIGN_OPTIONS });
  });

  it("clears a deposit sized at the quote after PAS moves against it, and re-prices without one", async () => {
    // The fees in the deposit are priced through the USDT/PAS pool, so re-pricing them at the tick
    // raises the bar under a deposit that was exactly right when it was quoted. The buyer sends
    // what the quote asked for; PAS then gains a tenth before it arrives.
    const moved = DISPATCH_USDT + DISPATCH_USDT / 20n;
    const world = scriptedPsmWorld();
    world.state.usdtAh = PSM_DEPOSIT;
    world.state.dispatchUsdt = moved;
    const run = await drive(world, 4, freshTickState(), ROUTE, PSM_DEPOSIT);
    expect(run.steps[0]).toBe("swap");
    expect(run.steps.at(-1)).toBe("done");
    // The cushion paid the rise, so the target still landed.
    expect(world.state.underlyingPeople).toBeGreaterThanOrEqual(SETTLE);

    // Without the frozen figure the same deposit waits for a reversal that may never come, which
    // is what carrying it through the hand-off exists to prevent.
    const bare = scriptedPsmWorld();
    bare.state.usdtAh = PSM_DEPOSIT;
    bare.state.dispatchUsdt = moved;
    expect((await drive(bare, 1, freshTickState(), ROUTE)).steps).toEqual(["await-native"]);
  });

  it("sizes the deposit for the mint PLUS the dispatch fee, the fee allowance and min_balance: one short waits", async () => {
    // Without the held-back USDT the mint would reap the burner's account and the program would
    // fail at its first instruction on every tick; without min_balance in it the withdrawal would.
    const world = scriptedPsmWorld();
    world.state.usdtAh = sizePsmMint(BUY, ROUTE).externalIn + DISPATCH_USDT;
    expect((await drive(world, 1, freshTickState(), ROUTE)).steps).toEqual(["await-native"]);
    world.state.usdtAh = sizePsmMint(BUY, ROUTE).externalIn + DISPATCH_USDT + ALLOWANCE;
    expect((await drive(world, 1, freshTickState(), ROUTE)).steps).toEqual(["await-native"]);
    world.state.usdtAh = PSM_DEPOSIT - 1n;
    expect((await drive(world, 1, freshTickState(), ROUTE)).steps).toEqual(["await-native"]);
    expect(world.state.txs).toEqual([]);
    world.state.usdtAh = PSM_DEPOSIT;
    expect((await drive(world, 1, freshTickState(), ROUTE)).steps).toEqual(["swap"]);
  });

  it("converts everything the burner holds; the surplus lands as extra CASH", async () => {
    const world = scriptedPsmWorld({ arrivalAfterReads: 1 });
    world.state.usdtAh = PSM_DEPOSIT + 1_000_000n;
    const run = await drive(world, 4, freshTickState(), ROUTE);
    expect(run.steps).toEqual(["swap", "done"]);
    expect(world.state.txs[0]!.mint.external_amount).toBe(
      PSM_DEPOSIT + 1_000_000n - DISPATCH_USDT - DISPATCH_MARGIN_USDT - HELD_BACK,
    );
    expect(world.state.usdtAh).toBe(MIN_BALANCE + ALLOWANCE - FEES_USDT + DISPATCH_MARGIN_USDT);
    expect(world.state.underlyingPeople).toBeGreaterThan(SETTLE);
    expect(run.transients).toEqual([]);
  });

  it("retries a mint the PSM refuses at the dry run, and holds on the third refusal with nothing spent", async () => {
    const world = scriptedPsmWorld({ refuse: "ExceedsMaxPsmDebt" });
    world.state.usdtAh = PSM_DEPOSIT;
    const state = freshTickState();
    for (let refusals = 1; refusals < MAX_PSM_REFUSALS; refusals += 1) {
      await expect(drive(world, 1, state, ROUTE)).rejects.toThrow(
        /not submitted: Asset Hub rejects the program: Psm.ExceedsMaxPsmDebt/,
      );
      expect(state.psmRefusals).toBe(refusals);
    }
    await expect(drive(world, 1, state, ROUTE)).rejects.toThrow(
      /funding held: the PSM refused the mint 3 times, last: Psm.ExceedsMaxPsmDebt/,
    );
    await expect(drive(world, 1, state, ROUTE)).rejects.toBeInstanceOf(FundingHeldError);
    // Nothing went out and the deposit stays on the burner, in USDT.
    expect(state).toMatchObject({ attempts: 0, xcmSubmitted: false });
    expect(world.state.txs).toEqual([]);
    expect(world.state.usdtAh).toBe(PSM_DEPOSIT);
  });

  it("holds at once on a refusal no retry can clear, without spending the budget", async () => {
    // The mint carries the rate and the amount the quote froze, so a refusal of those is the same
    // refusal every tick. Retrying it only delays the hold by three ticks and tells the buyer
    // nothing; worse, an unrecognised one span until the worker's deadline and failed as a
    // timeout, naming the clock rather than the cause.
    for (const refuse of [
      "FeeTooHigh",
      "BelowMinimumSwap",
      "AmountTooSmallAfterConversion",
    ] as const) {
      const world = scriptedPsmWorld({ refuse });
      world.state.usdtAh = PSM_DEPOSIT;
      const state = freshTickState();
      await expect(drive(world, 1, state, ROUTE)).rejects.toThrow(
        new RegExp(`funding held: the PSM will not mint this swap as quoted: Psm.${refuse}`),
      );
      await expect(drive(world, 1, state, ROUTE)).rejects.toBeInstanceOf(FundingHeldError);
      // Held on the first, not the third: the retry budget is untouched and nothing went out.
      expect(state).toMatchObject({ psmRefusals: 0, attempts: 0, xcmSubmitted: false });
      expect(world.state.txs).toEqual([]);
      expect(world.state.usdtAh).toBe(PSM_DEPOSIT);
    }
  });

  it("counts the PSM's refusals only: a dropped connection or another rejection burns no retry", async () => {
    const world = scriptedPsmWorld({ refuse: "MintingStopped" });
    world.state.usdtAh = PSM_DEPOSIT;
    const state = freshTickState();
    await expect(drive(world, 1, state, ROUTE)).rejects.toThrow(/Psm.MintingStopped/);
    expect(state.psmRefusals).toBe(1);
    // The connection drops: a transport error, retried without limit.
    world.state.transportDown = true;
    await expect(drive(world, 1, state, ROUTE)).rejects.toThrow(/connection dropped/);
    world.state.transportDown = false;
    expect(state.psmRefusals).toBe(1);
    // People fails the forwarded program: a rejection, but not the PSM's.
    world.state.refuse = null;
    world.state.peopleError = "TooExpensive";
    await expect(drive(world, 1, state, ROUTE)).rejects.toThrow(
      /not submitted: the forwarded program fails on People with TooExpensive/,
    );
    expect(state.psmRefusals).toBe(1);
    world.state.peopleError = undefined;
    // Two more refusals of the PSM's own reach the hold.
    world.state.refuse = "AllSwapsStopped";
    await expect(drive(world, 1, state, ROUTE)).rejects.toThrow(/Psm.AllSwapsStopped/);
    expect(state.psmRefusals).toBe(2);
    await expect(drive(world, 1, state, ROUTE)).rejects.toBeInstanceOf(FundingHeldError);
    expect(world.state.txs).toEqual([]);
  });

  it("a refusal at inclusion costs the dispatch fee in USDT and counts; the run goes on once the PSM takes the mint", async () => {
    const world = scriptedPsmWorld({
      refuse: "MintingStopped",
      refuseAtInclusion: true,
      arrivalAfterReads: 1,
    });
    world.state.usdtAh = PSM_DEPOSIT;
    const state = freshTickState();
    await expect(drive(world, 1, state, ROUTE)).rejects.toThrow(
      /psm batch dispatch rejected: Psm.MintingStopped/,
    );
    expect(state).toMatchObject({
      attempts: 1,
      psmRefusals: 1,
      xcmSubmitted: false,
      nonceAtSubmit: null,
    });
    // The batch rolled back whole: the deposit is still USDT, the dispatch fee lighter.
    expect(world.state.usdtAh).toBe(PSM_DEPOSIT - DISPATCH_USDT);

    // The PSM reopens and the fee is made up: the next tick mints, priced afresh.
    world.state.refuse = null;
    world.state.usdtAh += DISPATCH_USDT;
    const retry = await drive(world, 4, state, ROUTE);
    expect(retry.steps).toEqual(["swap", "done"]);
    expect(state).toMatchObject({ attempts: 2, psmRefusals: 1, xcmSubmitted: true });
    expect(world.state.underlyingPeople).toBe(PSM_LANDED);
    expect(world.state.usdtAh).toBe(MIN_BALANCE + ALLOWANCE - FEES_USDT + DISPATCH_MARGIN_USDT);
  });
});

describe("tickOnce on the stable pool tier", () => {
  it("exchanges the USDC twice and teleports the CASH one tick at a time: program, arrival, done", async () => {
    const world = scriptedStableWorld({ arrivalAfterReads: 2 });
    const idle = await drive(world, 1, freshTickState(), STABLE_ROUTE);
    expect(idle.steps).toEqual(["await-native"]);
    expect(idle.state.fundsSeenAt).toBeNull();

    world.state.stableAh = STABLE_DEPOSIT;
    const run = await drive(world, 6, idle.state, STABLE_ROUTE);
    expect(run.steps).toEqual(["swap", "await-arrival", "done"]);
    expect(run.txs).toEqual(["swap"]);
    expect(run.state).toMatchObject({ attempts: 1, xcmSubmitted: true });
    expect(world.state.underlyingPeople).toBeGreaterThanOrEqual(SETTLE);
    // The burner keeps the stable's min_balance, which kept its account alive, the unspent tenth
    // of the fee allowance the program deposited back, and the margin the dispatch fee did not need.
    expect(world.state.stableAh).toBe(
      MIN_BALANCE + ALLOWANCE_STABLE - FEES_STABLE + DISPATCH_MARGIN_STABLE,
    );
    expect(run.transients).toEqual([]);

    const [tx] = world.state.txs;
    const args = tx!.args;
    // Everything the dispatch fee with its margin and the held-back stable leave is exchanged:
    // the plain quote.
    const spend = STABLE_DEPOSIT - DISPATCH_STABLE - DISPATCH_MARGIN_STABLE - HELD_BACK_STABLE;
    expect(spend).toBe(STABLE_QUOTED);
    const withdrawn = instruction(args, "WithdrawAsset") as Fungible[];
    expect(withdrawn).toHaveLength(1);
    expect(withdrawn[0]!.fun.value).toBe(spend + ALLOWANCE_STABLE);
    const payFees = (instruction(args, "PayFees") as { asset: Fungible }).asset;
    expect(generalIndex(payFees.id)).toBe(BigInt(TOKENS.USDC.assetHubId));
    expect(payFees.fun.value).toBe(ALLOWANCE_STABLE);
    const [first, second] = exchangesOf(args);
    expect((first!.give.value as Fungible[])[0]!.fun.value).toBe(spend);
    // The first floor is the quote less the headroom `drive` passes, the second the requirement.
    expect(first!.want[0]!.fun.value).toBe((((spend * QUOTED) / STABLE_QUOTED) * 9_800n) / 10_000n);
    expect(second!.give.type).toBe("Wild");
    expect(second!.want[0]!.fun.value).toBe(BUY);
    expect(args.message.value.map((i) => i.type)).toEqual([
      "WithdrawAsset",
      "PayFees",
      "ExchangeAsset",
      "ExchangeAsset",
      "InitiateTransfer",
      "RefundSurplus",
      "DepositAsset",
    ]);
    expect(transferOf(args).remote_fees.value.value[0]!.fun.value).toBe(EARMARK);
    expect(args.max_weight).toEqual({ ref_time: 1_000_000n, proof_size: 1_000n });
    // The dispatch fee is charged in the stable, with the tick's anchor.
    expect(tx!.options).toEqual({ asset: TOKENS.USDC.location, ...SIGN_OPTIONS });
  });

  it("prices the delivery fee for the burner's whole balance going into the stable pool", async () => {
    // A pool of one USDC, so the allowance shows which amount the estimate was given: the whole
    // balance, not the spend or the quote.
    const reserve = 1_000_000n;
    const deposit = STABLE_DEPOSIT + 1_000_000n;
    const world = scriptedStableWorld({ arrivalAfterReads: 1, stableReserve: reserve });
    world.state.stableAh = deposit;
    const run = await drive(world, 4, freshTickState(), STABLE_ROUTE);
    expect(run.steps).toEqual(["swap", "done"]);
    const allowance = withFeeMargin(
      LOCAL_STABLE + pricedAfterSpend(DELIVERY_QUOTED, reserve, deposit),
    );
    // Priced on the spend instead, the allowance would come out lower.
    const spend = deposit - DISPATCH_STABLE - DISPATCH_MARGIN_STABLE - MIN_BALANCE - allowance;
    expect(allowance).toBeGreaterThan(
      withFeeMargin(LOCAL_STABLE + pricedAfterSpend(DELIVERY_QUOTED, reserve, spend)),
    );
    const payFees = (instruction(world.state.txs[0]!.args, "PayFees") as { asset: Fungible }).asset;
    expect(payFees.fun.value).toBe(allowance);
  });

  it("gates on the two-hop quote, then the fees: short of the bare swap waits without the fee reads", async () => {
    const world = scriptedStableWorld();
    world.state.stableAh = STABLE_QUOTED - 1n;
    expect((await drive(world, 1, freshTickState(), STABLE_ROUTE)).steps).toEqual(["await-native"]);
    expect(world.state.assetReads).toBe(0);
    world.state.stableAh = STABLE_DEPOSIT - 1n;
    expect((await drive(world, 1, freshTickState(), STABLE_ROUTE)).steps).toEqual(["await-native"]);
    expect(world.state.assetReads).toBeGreaterThan(0);
    expect(world.state.txs).toEqual([]);
    world.state.stableAh = STABLE_DEPOSIT;
    expect((await drive(world, 1, freshTickState(), STABLE_ROUTE)).steps).toEqual(["swap"]);
  });

  it("clears a deposit sized at the quote after PAS moves against it, and re-prices without the frozen figure", async () => {
    const moved = DISPATCH_STABLE + DISPATCH_STABLE / 20n;
    const world = scriptedStableWorld();
    world.state.stableAh = STABLE_DEPOSIT;
    world.state.dispatchStable = moved;
    const run = await drive(world, 4, freshTickState(), STABLE_ROUTE, STABLE_DEPOSIT);
    expect(run.steps[0]).toBe("swap");
    expect(run.steps.at(-1)).toBe("done");
    expect(world.state.underlyingPeople).toBeGreaterThanOrEqual(SETTLE);

    const bare = scriptedStableWorld();
    bare.state.stableAh = STABLE_DEPOSIT;
    bare.state.dispatchStable = moved;
    expect((await drive(bare, 1, freshTickState(), STABLE_ROUTE)).steps).toEqual(["await-native"]);
  });

  it("converts everything the burner holds; the surplus lands as extra CASH", async () => {
    const world = scriptedStableWorld({ arrivalAfterReads: 1 });
    world.state.stableAh = STABLE_DEPOSIT + 1_000_000n;
    const run = await drive(world, 4, freshTickState(), STABLE_ROUTE);
    expect(run.steps).toEqual(["swap", "done"]);
    const [first] = exchangesOf(world.state.txs[0]!.args);
    expect((first!.give.value as Fungible[])[0]!.fun.value).toBe(
      STABLE_DEPOSIT + 1_000_000n - DISPATCH_STABLE - DISPATCH_MARGIN_STABLE - HELD_BACK_STABLE,
    );
    expect(world.state.stableAh).toBe(
      MIN_BALANCE + ALLOWANCE_STABLE - FEES_STABLE + DISPATCH_MARGIN_STABLE,
    );
    expect(world.state.underlyingPeople).toBeGreaterThan(SETTLE);
  });

  it("falls back to buying the target when either pool cannot absorb the whole deposit", async () => {
    const target = (STABLE_QUOTED * 10_200n) / 10_000n;
    for (const shallow of [{ stablePoolDepth: target }, { poolDepth: MAX_IN }]) {
      const world = scriptedStableWorld(shallow);
      const deposit = STABLE_DEPOSIT + 5_000_000n;
      world.state.stableAh = deposit;
      const run = await drive(world, 1, freshTickState(), STABLE_ROUTE);
      expect(run.steps).toEqual(["swap"]);
      const [first] = exchangesOf(world.state.txs[0]!.args);
      expect((first!.give.value as Fungible[])[0]!.fun.value).toBe(target);
      expect(run.transients[0]).toContain("cannot absorb");
      // The surplus stays on the burner, reachable through its secret.
      expect(world.state.stableAh).toBe(deposit - DISPATCH_STABLE - target - FEES_STABLE);
    }
  });

  it("waits without submitting when the CASH pool moves past the floor between the gate and the submit", async () => {
    // The gate admits the deposit, then the pool moves; the spend quote comes back under the
    // floor, so the tick throws before submitting and nothing is spent.
    const world = scriptedStableWorld();
    world.state.stableAh = STABLE_DEPOSIT;
    const state = freshTickState();
    const api = (world.client as unknown as { getTypedApi: () => never }).getTypedApi() as {
      apis: {
        AssetConversionApi: {
          quote_price_tokens_for_exact_tokens: (...a: never[]) => Promise<bigint>;
        };
      };
    };
    const quoteAtFlatPrice = api.apis.AssetConversionApi.quote_price_tokens_for_exact_tokens;
    api.apis.AssetConversionApi.quote_price_tokens_for_exact_tokens = async (...args: never[]) => {
      const quoted = await quoteAtFlatPrice(...args);
      world.state.priceBps = 10_600n; // moves past the headroom right after the gate was judged
      return quoted;
    };
    await expect(drive(world, 1, state, STABLE_ROUTE)).rejects.toBeInstanceOf(FundingPriceError);
    expect(world.state.txs).toEqual([]);
    expect(world.state.stableAh).toBe(STABLE_DEPOSIT);
    expect(state).toMatchObject({ attempts: 0, xcmSubmitted: false });

    api.apis.AssetConversionApi.quote_price_tokens_for_exact_tokens = quoteAtFlatPrice;
    world.state.priceBps = 10_000n;
    const retry = await drive(world, 1, state, STABLE_ROUTE);
    expect(retry.steps).toEqual(["swap"]);
  });

  it("a program rejected at inclusion leaves the stable minus the dispatch fee, and retries next tick", async () => {
    // The stable grows dearer past the first floor inside the program's own block.
    const world = scriptedStableWorld({ stableAtSubmitBps: 10_600n, arrivalAfterReads: 1 });
    world.state.stableAh = STABLE_DEPOSIT;
    const state = freshTickState();
    await expect(drive(world, 1, state, STABLE_ROUTE, STABLE_DEPOSIT)).rejects.toThrow(
      /stable program dispatch rejected: ExchangeAsset #1 failed with NoDeal/,
    );
    expect(world.state.stableAh).toBe(STABLE_DEPOSIT - DISPATCH_STABLE);
    expect(state).toMatchObject({ attempts: 1, xcmSubmitted: false });

    // Back at the sizing rate with the fee made up, the next tick converts.
    world.state.stableAtSubmitBps = undefined;
    world.state.stableBps = 10_000n;
    world.state.stableAh += DISPATCH_STABLE;
    const retry = await drive(world, 4, state, STABLE_ROUTE, STABLE_DEPOSIT);
    expect(retry.steps).toEqual(["swap", "done"]);
    expect(state).toMatchObject({ attempts: 2, xcmSubmitted: true });
  });

  it("prices the dispatch on the program it submits, and builds it again when the stand-in priced short", async () => {
    // The stand-in is shorter than the program and prices the dispatch 25 units short. The submit
    // prices the program itself and keeps that much back, with its margin: the deposit carries a
    // surplus, so the whole margin fits.
    const priced = DISPATCH_STABLE + 25n;
    const deposit = STABLE_DEPOSIT + 1_000n;
    const world = scriptedStableWorld({ dispatchOnProgram: priced, arrivalAfterReads: 1 });
    world.state.stableAh = deposit;
    const run = await drive(world, 4, freshTickState(), STABLE_ROUTE);
    expect(run.steps).toEqual(["swap", "done"]);
    const [tx] = world.state.txs;
    const withdrawn = (instruction(tx!.args, "WithdrawAsset") as Fungible[])[0]!.fun.value;
    expect(withdrawn).toBe(deposit - withFeeMargin(priced) - MIN_BALANCE);
    // The charge matched the price: the burner keeps its min_balance, the unspent allowance and
    // the fee's margin.
    expect(world.state.stableAh).toBe(
      MIN_BALANCE + ALLOWANCE_STABLE - FEES_STABLE + withFeeMargin(priced) - priced,
    );
    expect(world.state.underlyingPeople).toBeGreaterThanOrEqual(SETTLE);
  });

  it("a charge above what was kept sweeps the remainder into the holding: the transfer names the CASH, and the refund revives the account", async () => {
    const unspent = ALLOWANCE_STABLE - FEES_STABLE;
    const kept = withFeeMargin(DISPATCH_STABLE);
    const world = scriptedStableWorld({
      dispatchAtSubmit: kept + unspent - 2n,
      arrivalAfterReads: 1,
    });
    world.state.stableAh = STABLE_DEPOSIT;
    const run = await drive(world, 4, freshTickState(), STABLE_ROUTE);
    expect(run.steps).toEqual(["swap", "done"]);
    const transfer = transferOf(world.state.txs[0]!.args) as unknown as {
      assets: Array<{ value: { value: unknown } }>;
    };
    expect(transfer.assets[0]!.value.value).toEqual({
      type: "AllOf",
      value: { id: UNDERLYING_LOC, fun: { type: "Fungible", value: undefined } },
    });
    // Under min_balance after the charge: the withdrawal swept the rest into the holding, the
    // transfer left it there, and the refund brought it back with the unspent allowance.
    expect(world.state.stableAh).toBe(MIN_BALANCE + 2n);
    expect(world.state.underlyingPeople).toBeGreaterThanOrEqual(SETTLE);

    // Past what the refund can revive, the program fails at its last instruction and rolls back
    // whole. The charge is gone.
    const charge = kept + unspent + 1n;
    const over = scriptedStableWorld({ dispatchAtSubmit: charge });
    over.state.stableAh = STABLE_DEPOSIT;
    await expect(drive(over, 1, freshTickState(), STABLE_ROUTE)).rejects.toThrow(
      /stable program dispatch rejected: DepositAsset failed with FailedToTransactAsset/,
    );
    expect(over.state.stableAh).toBe(STABLE_DEPOSIT - charge);
  });

  it("holds after the same paid rejection three times in a row; a different answer starts the count over", async () => {
    // The stable grows dearer past the first floor inside every program's own block.
    const world = scriptedStableWorld({ stableAtSubmitBps: 10_600n });
    world.state.stableAh = STABLE_DEPOSIT + 3n * DISPATCH_STABLE;
    const state = freshTickState();
    const noDeal = /stable program dispatch rejected: ExchangeAsset #1 failed with NoDeal/;
    for (const n of [1, 2]) {
      await expect(drive(world, 1, state, STABLE_ROUTE, STABLE_DEPOSIT)).rejects.toThrow(noDeal);
      expect(state).toMatchObject({
        rejections: n,
        lastRejection: "ExchangeAsset #1 failed with NoDeal",
      });
      world.state.stableBps = 10_000n;
    }
    await expect(drive(world, 1, state, STABLE_ROUTE, STABLE_DEPOSIT)).rejects.toBeInstanceOf(
      FundingHeldError,
    );
    expect(state.rejections).toBe(MAX_PROGRAM_REJECTIONS);
    expect(world.state.txs).toHaveLength(3);
    expect(world.state.stableAh).toBe(STABLE_DEPOSIT);

    // Two of one answer, then another: the count starts over, and a landed program clears it.
    const mixed = scriptedStableWorld({ stableAtSubmitBps: 10_600n, arrivalAfterReads: 1 });
    const charge = withFeeMargin(DISPATCH_STABLE) + ALLOWANCE_STABLE - FEES_STABLE + 1n;
    mixed.state.stableAh = STABLE_DEPOSIT + 3n * DISPATCH_STABLE + charge;
    const fresh = freshTickState();
    for (let n = 0; n < 2; n += 1) {
      await expect(drive(mixed, 1, fresh, STABLE_ROUTE, STABLE_DEPOSIT)).rejects.toThrow(noDeal);
      mixed.state.stableBps = 10_000n;
    }
    mixed.state.stableAtSubmitBps = undefined;
    mixed.state.dispatchAtSubmit = charge;
    await expect(drive(mixed, 1, fresh, STABLE_ROUTE, STABLE_DEPOSIT)).rejects.toThrow(
      /DepositAsset failed with FailedToTransactAsset/,
    );
    expect(fresh).toMatchObject({
      rejections: 1,
      lastRejection: "DepositAsset failed with FailedToTransactAsset",
    });
    mixed.state.dispatchAtSubmit = undefined;
    const run = await drive(mixed, 4, fresh, STABLE_ROUTE, STABLE_DEPOSIT);
    expect(run.steps).toEqual(["swap", "done"]);
    expect(fresh).toMatchObject({ rejections: 0, lastRejection: null });
  });

  it("does not submit a program either chain refuses or that would trap or land short, with nothing spent", async () => {
    const refusals: Array<[Parameters<typeof scriptedStableWorld>[0], RegExp]> = [
      [
        { assetHubDryRunError: "FeesNotMet" },
        /not submitted: Asset Hub rejects the program: InitiateTransfer failed with FeesNotMet/,
      ],
      [
        { peopleDryRunError: "TooExpensive" },
        /not submitted: the forwarded program fails on People with TooExpensive/,
      ],
      [{ trapOnAssetHub: 7n }, /would trap 7 on Asset Hub/],
      [{ trapOnPeople: 9n }, /would trap 9 on People/],
      [{ remoteFee: BUFFER * 3n }, /would reach the beneficiary on People/],
    ];
    for (const [opts, reason] of refusals) {
      const world = scriptedStableWorld(opts);
      world.state.stableAh = STABLE_DEPOSIT;
      const state = freshTickState();
      await expect(drive(world, 1, state, STABLE_ROUTE)).rejects.toThrow(reason);
      expect(world.state.txs).toEqual([]);
      expect(world.state.stableAh).toBe(STABLE_DEPOSIT);
      expect(state).toMatchObject({ attempts: 0, xcmSubmitted: false });
    }
  });

  it("runs the same leg from USDT, reading and paying under USDT's own id", async () => {
    const world = scriptedStableWorld({ stable: "USDT", arrivalAfterReads: 1 });
    world.state.stableAh = STABLE_DEPOSIT;
    const run = await drive(world, 4, freshTickState(), { tier: "pool", external: "USDT" });
    expect(run.steps).toEqual(["swap", "done"]);
    expect(world.state.txs[0]!.options).toEqual({ asset: TOKENS.USDT.location, ...SIGN_OPTIONS });
    expect(world.state.underlyingPeople).toBeGreaterThanOrEqual(SETTLE);
  });
});

// The dotUSD tier: the same target from a dotUSD deposit, the underlying itself, every fee in it.
const DOTUSD_ROUTE: ConversionRoute = { tier: "dotusd" };
const DISPATCH_DOTUSD = 4_000n;
/** The margin kept out of the send for the dispatch fee, left on the burner by a charge at the
 *  price. */
const DISPATCH_MARGIN_DOTUSD = withFeeMargin(DISPATCH_DOTUSD) - DISPATCH_DOTUSD;
const LOCAL_DOTUSD = 90n;
const DELIVERY_DOTUSD = 10n;
const FEES_DOTUSD = LOCAL_DOTUSD + DELIVERY_DOTUSD;
const ALLOWANCE_DOTUSD = withFeeMargin(FEES_DOTUSD);
/** dotUSD's min_balance on Paseo Asset Hub Next. */
const MIN_BALANCE_DOTUSD = 1n;
const HELD_BACK_DOTUSD = MIN_BALANCE_DOTUSD + ALLOWANCE_DOTUSD;
/** What the buyer is asked for: the target itself, the min_balance and one cushion over every
 *  fee. No quote: nothing is exchanged. */
const DOTUSD_DEPOSIT =
  BUY + MIN_BALANCE_DOTUSD + withFeeMargin(DISPATCH_DOTUSD + LOCAL_DOTUSD + DELIVERY_DOTUSD);

/** Scripted Asset Hub + People for the dotUSD tier: a dotUSD holding, its fee reads, the
 *  program as the runtime runs it. There is no pool quote to answer: an exchange asked for fails
 *  the test. */
function scriptedDotUsdWorld(
  opts: { arrivalAfterReads?: number; peopleDryRunError?: string; remoteFee?: bigint } = {},
) {
  const remoteFee = opts.remoteFee ?? BUFFER;
  const token = TOKENS.DOTUSD;
  const chain = scriptedChain();
  const state = {
    dispatchUnderlying: DISPATCH_DOTUSD,
    underlyingAh: 0n,
    underlyingPeople: 0n,
    inFlight: 0n,
    arrivalIn: 0,
    assetReads: 0,
    txs: [] as Array<{ call: string; args: ExecuteArgs; options: unknown; watch: WatchLog }>,
  };
  const isUnderlying = (a: Fungible) => generalIndex(a.id) === BigInt(token.assetHubId);
  const run = (args: ExecuteArgs) => {
    if (args.message.value.some((i) => i.type === "ExchangeAsset")) {
      return { error: incomplete(2, "NoDeal") };
    }
    const withdrawn = instruction(args, "WithdrawAsset") as Fungible[];
    if (withdrawn.length !== 1 || !isUnderlying(withdrawn[0]!)) {
      return { error: incomplete(0, "FailedToTransactAsset") };
    }
    const withdraw = withdrawn[0]!.fun.value;
    if (withdraw > state.underlyingAh - MIN_BALANCE_DOTUSD) {
      return { error: incomplete(0, "FailedToTransactAsset") };
    }
    const payFees = (instruction(args, "PayFees") as { asset: Fungible }).asset;
    if (!isUnderlying(payFees) || payFees.fun.value < FEES_DOTUSD) {
      return { error: incomplete(2, "NotHoldingFees") };
    }
    return {
      teleported: withdraw - payFees.fun.value,
      left: state.underlyingAh - withdraw + payFees.fun.value - FEES_DOTUSD,
    };
  };
  const rejected = (error: unknown) => ({
    success: true,
    value: {
      execution_result: { success: false, value: { error } },
      emitted_events: [],
      forwarded_xcms: [],
    },
  });
  const execute = (args: ExecuteArgs) => ({
    decodedCall: { type: "PolkadotXcm", value: { type: "execute", value: args } },
    getEstimatedFees: async (_from: unknown, options: unknown) => {
      expect(options).toEqual({ asset: token.location });
      return DISPATCH;
    },
    signSubmitAndWatch: (_signer: unknown, options: unknown) => {
      const watch: WatchLog = { open: false, finalityReported: false };
      state.txs.push({ call: "swap", args, options, watch });
      const txHash = `0x${state.txs.length.toString(16).padStart(64, "0")}`;
      return scriptedWatch(txHash, watch, () => {
        chain.raise();
        state.underlyingAh -= state.dispatchUnderlying;
        const outcome = run(args);
        if ("error" in outcome) return { ok: false, dispatchError: outcome.error };
        state.underlyingAh = outcome.left;
        state.inFlight = outcome.teleported - remoteFee;
        state.arrivalIn = opts.arrivalAfterReads ?? 3;
        return { ok: true };
      });
    },
  });
  const api = {
    query: {
      System: {
        Number: chain.Number,
        BlockHash: chain.BlockHash,
        Account: {
          getValue: async () => {
            throw new Error("native read on the dotUSD tier");
          },
        },
      },
      Assets: {
        Asset: {
          getValue: async (assetId: number) => {
            expect(assetId).toBe(token.assetHubId);
            state.assetReads += 1;
            return { min_balance: MIN_BALANCE_DOTUSD };
          },
        },
        Account: {
          getValue: async (assetId: number) => {
            if (assetId !== token.assetHubId) throw new Error(`asset ${assetId} read`);
            return state.underlyingAh === 0n ? undefined : { balance: state.underlyingAh };
          },
        },
      },
    },
    apis: {
      AccountNonceApi: chain.AccountNonceApi,
      AssetConversionApi: {
        // The one price the tier asks for: the dispatch fee in dotUSD.
        quote_price_tokens_for_exact_tokens: async (give: unknown, _want: unknown, out: bigint) => {
          expect(give).toEqual(token.location);
          expect(out).toBe(DISPATCH);
          return state.dispatchUnderlying;
        },
      },
      DryRunApi: {
        dry_run_call: async (_origin: unknown, call: { value: { value: ExecuteArgs } }) => {
          const outcome = run(call.value.value);
          if ("error" in outcome) return rejected(outcome.error);
          return {
            success: true,
            value: {
              execution_result: { success: true, value: {} },
              emitted_events: [],
              forwarded_xcms: [
                [toPeople, [forwardedProgram(transferOf(call.value.value), outcome.teleported)]],
              ],
            },
          };
        },
      },
      XcmPaymentApi: {
        query_xcm_weight: xcmPaymentApi.query_xcm_weight,
        query_weight_to_asset_fee: async (_weight: unknown, asset: unknown) => {
          expect(asset).toEqual({ type: "V5", value: token.location });
          return { success: true, value: LOCAL_DOTUSD };
        },
        query_delivery_fees: async (_dest: unknown, _message: unknown, asset: unknown) => {
          expect(asset).toEqual({ type: "V5", value: token.location });
          return {
            success: true,
            value: { value: [{ fun: { type: "Fungible", value: DELIVERY_DOTUSD } }] },
          };
        },
      },
    },
    tx: { PolkadotXcm: { execute } },
  };
  const people = scriptedPeopleChain(state);
  return {
    state,
    nonce: chain.nonce,
    people,
    readPeople: people.read,
    peopleApi: scriptedPeople({ fee: () => remoteFee, error: () => opts.peopleDryRunError }),
    client: { getTypedApi: () => api } as unknown as PolkadotClient,
  };
}

describe("tickOnce on the dotUSD tier", () => {
  it("teleports the dotUSD with no exchange one tick at a time: program, arrival, done", async () => {
    const world = scriptedDotUsdWorld({ arrivalAfterReads: 2 });
    const idle = await drive(world, 1, freshTickState(), DOTUSD_ROUTE);
    expect(idle.steps).toEqual(["await-native"]);
    expect(idle.state.fundsSeenAt).toBeNull();

    world.state.underlyingAh = DOTUSD_DEPOSIT;
    const run = await drive(world, 6, idle.state, DOTUSD_ROUTE);
    expect(run.steps).toEqual(["swap", "await-arrival", "done"]);
    expect(run.state).toMatchObject({ attempts: 1, xcmSubmitted: true });
    expect(world.state.underlyingPeople).toBeGreaterThanOrEqual(SETTLE);
    // The burner keeps the min_balance, the unspent tenth of the fee allowance and the margin the
    // dispatch fee did not need.
    expect(world.state.underlyingAh).toBe(
      MIN_BALANCE_DOTUSD + ALLOWANCE_DOTUSD - FEES_DOTUSD + DISPATCH_MARGIN_DOTUSD,
    );

    const [tx] = world.state.txs;
    const args = tx!.args;
    expect(args.message.value.map((i) => i.type)).toEqual([
      "WithdrawAsset",
      "PayFees",
      "InitiateTransfer",
      "RefundSurplus",
      "DepositAsset",
    ]);
    // Everything the dispatch fee with its margin and the held-back part leave is sent: the target.
    const send = DOTUSD_DEPOSIT - DISPATCH_DOTUSD - DISPATCH_MARGIN_DOTUSD - HELD_BACK_DOTUSD;
    expect(send).toBe(BUY);
    expect((instruction(args, "WithdrawAsset") as Fungible[])[0]!.fun.value).toBe(
      send + ALLOWANCE_DOTUSD,
    );
    expect((instruction(args, "PayFees") as { asset: Fungible }).asset.fun.value).toBe(
      ALLOWANCE_DOTUSD,
    );
    expect(transferOf(args).remote_fees.value.value[0]!.fun.value).toBe(EARMARK);
    expect(args.max_weight).toEqual({ ref_time: 1_000_000n, proof_size: 1_000n });
    expect(tx!.options).toEqual({ asset: TOKENS.DOTUSD.location, ...SIGN_OPTIONS });
  });

  it("gates on the target, then the fees: short of the bare target waits without the fee reads", async () => {
    const world = scriptedDotUsdWorld();
    world.state.underlyingAh = BUY - 1n;
    expect((await drive(world, 1, freshTickState(), DOTUSD_ROUTE)).steps).toEqual(["await-native"]);
    expect(world.state.assetReads).toBe(0);
    world.state.underlyingAh = DOTUSD_DEPOSIT - 1n;
    expect((await drive(world, 1, freshTickState(), DOTUSD_ROUTE)).steps).toEqual(["await-native"]);
    expect(world.state.assetReads).toBeGreaterThan(0);
    expect(world.state.txs).toEqual([]);
    world.state.underlyingAh = DOTUSD_DEPOSIT;
    expect((await drive(world, 1, freshTickState(), DOTUSD_ROUTE)).steps).toEqual(["swap"]);
  });

  it("clears a deposit sized at the quote after PAS moves against the dispatch fee, and re-prices without the frozen figure", async () => {
    const moved = DISPATCH_DOTUSD + DISPATCH_DOTUSD / 20n;
    const world = scriptedDotUsdWorld({ arrivalAfterReads: 1 });
    world.state.underlyingAh = DOTUSD_DEPOSIT;
    world.state.dispatchUnderlying = moved;
    const run = await drive(world, 4, freshTickState(), DOTUSD_ROUTE, DOTUSD_DEPOSIT);
    expect(run.steps).toEqual(["swap", "done"]);
    expect(world.state.underlyingPeople).toBeGreaterThanOrEqual(SETTLE);

    const bare = scriptedDotUsdWorld();
    bare.state.underlyingAh = DOTUSD_DEPOSIT;
    bare.state.dispatchUnderlying = moved;
    expect((await drive(bare, 1, freshTickState(), DOTUSD_ROUTE)).steps).toEqual(["await-native"]);
  });

  it("sends everything the burner holds; the surplus lands as extra CASH", async () => {
    const world = scriptedDotUsdWorld({ arrivalAfterReads: 1 });
    world.state.underlyingAh = DOTUSD_DEPOSIT + 1_000_000n;
    const run = await drive(world, 4, freshTickState(), DOTUSD_ROUTE);
    expect(run.steps).toEqual(["swap", "done"]);
    expect(world.state.underlyingPeople).toBeGreaterThan(SETTLE + 1_000_000n - BUFFER);
  });

  it("does not submit a program People refuses or that would land short, with nothing spent", async () => {
    const refusals: Array<[Parameters<typeof scriptedDotUsdWorld>[0], RegExp]> = [
      [
        { peopleDryRunError: "TooExpensive" },
        /not submitted: the forwarded program fails on People with TooExpensive/,
      ],
      [{ remoteFee: BUFFER * 3n }, /would reach the beneficiary on People/],
    ];
    for (const [opts, reason] of refusals) {
      const world = scriptedDotUsdWorld(opts);
      world.state.underlyingAh = DOTUSD_DEPOSIT;
      const state = freshTickState();
      await expect(drive(world, 1, state, DOTUSD_ROUTE)).rejects.toThrow(reason);
      expect(world.state.txs).toEqual([]);
      expect(world.state.underlyingAh).toBe(DOTUSD_DEPOSIT);
      expect(state).toMatchObject({ attempts: 0, xcmSubmitted: false });
    }
  });
});

describe("the submit, and the arrival on People", () => {
  /** The pool world set to convert on its first tick. */
  function funded(opts: Parameters<typeof scriptedWorld>[0] = {}) {
    const world = scriptedWorld({ arrivalAfterReads: 1, ...opts });
    world.state.nativeAh = MAX_IN + KEEP;
    return world;
  }
  /** Drives one tick whose submit never hears back, bounded short, and expects the bound. */
  async function lostTick(world: Driveable, state: TickState) {
    await expect(
      drive(world, 1, state, POOL, undefined, { inclusionTimeoutMs: 20 }),
    ).rejects.toThrow(/funding program submit not in a block after 0.02s/);
    expect(world.state.txs.at(-1)!.watch).toEqual({ open: false, finalityReported: false });
  }

  it("resolves every tier's submit at inclusion as prepared then converted, and lets the watch go before finality", async () => {
    const psm = scriptedPsmWorld({ arrivalAfterReads: 1 });
    psm.state.usdtAh = PSM_DEPOSIT;
    const stable = scriptedStableWorld({ arrivalAfterReads: 1 });
    stable.state.stableAh = STABLE_DEPOSIT;
    const dotUsd = scriptedDotUsdWorld({ arrivalAfterReads: 1 });
    dotUsd.state.underlyingAh = DOTUSD_DEPOSIT;
    const tiers: Array<[Driveable, ConversionRoute]> = [
      [funded(), POOL],
      [psm, ROUTE],
      [stable, STABLE_ROUTE],
      [dotUsd, DOTUSD_ROUTE],
    ];
    for (const [world, route] of tiers) {
      const facts: ConversionFact[] = [];
      const run = await drive(world, 3, freshTickState(), route, undefined, {
        onConversion: (fact) => facts.push(fact),
      });
      expect(run.steps).toEqual(["swap", "done"]);
      expect(facts).toEqual([
        { type: "prepared" },
        { type: "converted", txHash: `0x${"1".padStart(64, "0")}`, block: INCLUSION_BLOCK },
      ]);
      expect(run.state).toMatchObject({
        xcmSubmitted: true,
        nonceAtSubmit: null,
        inclusionBlock: null,
      });
      expect(world.state.txs.map((tx) => tx.watch)).toEqual([
        { open: false, finalityReported: false },
      ]);
      expect(world.nonce.latest).toBe(1);
    }
  });

  it("is done at People's best block before either chain finalizes, and keeps the pre-send record until Asset Hub does", async () => {
    const world = funded({ arrivalAfterReads: 1 });
    world.chain.finalityHeld = true;
    world.people.finalityHeld = true;
    const state = freshTickState();
    const run = await drive(world, 2, state);
    expect(run.steps).toEqual(["swap", "done"]);
    // The finalized People block was never asked, and does not show the CASH yet.
    expect(world.people.reads).not.toContain("finalized");
    expect(await world.readPeople("5Burner", "finalized")).toBe(0n);
    expect(state).toMatchObject({
      xcmSubmitted: true,
      nonceAtSubmit: 0,
      inclusionBlock: INCLUSION_BLOCK,
    });

    // Done again once the chain is final, with the record let go.
    world.chain.finalize();
    expect((await drive(world, 1, state)).steps).toEqual(["done"]);
    expect(state).toMatchObject({ xcmSubmitted: true, nonceAtSubmit: null, inclusionBlock: null });
  });

  it("sends again under the same nonce when the chain discards the block after done, and is done again on the new arrival", async () => {
    const world = funded({ arrivalAfterReads: 1, quoteAfterXcm: true });
    world.chain.finalityHeld = true;
    world.people.finalityHeld = true;
    const state = freshTickState();
    const sentAt: Array<number | null> = [];
    const onBeforeSubmit = () => {
      sentAt.push(state.nonceAtSubmit);
    };
    const first = await drive(world, 2, state, POOL, undefined, { onBeforeSubmit });
    expect(first.steps).toEqual(["swap", "done"]);

    // The block is gone from both chains: the deposit is back, the CASH is not.
    world.discard();
    expect(world.state.nativeAh).toBe(MAX_IN + KEEP);
    expect(await world.readPeople("5Burner", "best")).toBe(0n);
    const again = await drive(world, 3, state, POOL, undefined, { onBeforeSubmit });
    expect(again.steps).toEqual(["swap", "done"]);
    expect(again.txs).toEqual(["swap", "swap"]);
    expect(sentAt).toEqual([0, 0]);
    expect(world.nonce.latest).toBe(1);
    expect(state).toMatchObject({ attempts: 2, nonceAtSubmit: null, inclusionBlock: null });
  });

  it("takes a deposit at the best block, before Asset Hub finalizes it, and dry-runs as the burner there", async () => {
    const world = funded();
    world.chain.finalityHeld = true;
    world.state.unfinalCredit = world.state.nativeAh;
    const run = await drive(world, 2);
    expect(run.steps).toEqual(["swap", "done"]);
    expect(run.state.fundsSeenAt).toBe(2_000);
    // The fee estimate's dry run and the one before the submit both read the best block.
    expect(world.state.dryRunsAt).toEqual(["best", "best"]);
  });

  it("sends nothing while a fork took the deposit's block with the conversion, and converts it again once the transfer is back", async () => {
    const world = funded({ quoteAfterXcm: true });
    world.chain.finalityHeld = true;
    world.people.finalityHeld = true;
    const deposit = world.state.nativeAh;
    world.state.unfinalCredit = deposit;
    const state = freshTickState();
    expect((await drive(world, 2, state)).steps).toEqual(["swap", "done"]);

    // The fork that took the conversion's block took the deposit's too. The empty burner reads
    // as the program having run, so the run holds and sends nothing, through finality rounds
    // that pass the block it watched while nothing arrives on People.
    world.discard();
    world.state.nativeAh = 0n;
    world.state.unfinalCredit = 0n;
    const gone = await drive(world, 3, state);
    expect(gone.steps).toEqual(["await-arrival", "await-arrival", "await-arrival"]);
    expect(gone.txs).toEqual(["swap"]);

    // The transfer is back in a best block, not yet final: the program never took it, and it
    // goes out again.
    world.state.nativeAh = deposit;
    world.state.unfinalCredit = deposit;
    const again = await drive(world, 3, state);
    expect(again.steps).toEqual(["swap", "done"]);
    expect(again.txs).toEqual(["swap", "swap"]);
  });

  it("takes the deposit as gone once the program's block was replaced and the burner stays empty with nothing on People, and as back when it returns", async () => {
    const world = funded({ quoteAfterXcm: true });
    world.chain.finalityHeld = true;
    world.people.finalityHeld = true;
    const deposit = world.state.nativeAh;
    world.state.unfinalCredit = deposit;
    const state = freshTickState();
    expect((await drive(world, 2, state)).steps).toEqual(["swap", "done"]);

    // The fork took the deposit with the program. Found replaced, the run first waits for the
    // program's CASH on People, as a program put back into a later block would show it.
    world.discard();
    world.state.nativeAh = 0n;
    world.state.unfinalCredit = 0n;
    const at = (now: number) => ({ now: () => now });
    const found = await drive(world, 1, state, POOL, undefined, at(100_000));
    expect(found.steps).toEqual(["await-arrival"]);
    expect(state).toMatchObject({ replacedAt: 100_000, depositLeftAt: null });
    expect(state.fundsSeenAt).not.toBeNull();

    // Still nothing on People and the burner still empty a minute on: the deposit is gone, and
    // the program never ran.
    const gone = await drive(world, 1, state, POOL, undefined, at(100_000 + DEPOSIT_GONE_AFTER_MS));
    expect(gone.steps).toEqual(["await-native"]);
    expect(state).toMatchObject({
      fundsSeenAt: null,
      depositLeftAt: 100_000 + DEPOSIT_GONE_AFTER_MS,
      replacedAt: null,
      xcmSubmitted: false,
      nonceAtSubmit: null,
      inclusionBlock: null,
    });
    expect(gone.txs).toEqual(["swap"]);

    // The transfer is back: seen again, no longer gone, and converted.
    world.state.nativeAh = deposit;
    world.state.unfinalCredit = deposit;
    const back = await drive(world, 3, state);
    expect(back.steps).toEqual(["swap", "done"]);
    expect(back.txs).toEqual(["swap", "swap"]);
    expect(state.depositLeftAt).toBeNull();
  });

  it("leaves a replaced program to the host once a claim is registered, however long People shows nothing", async () => {
    const world = funded({ quoteAfterXcm: true });
    world.chain.finalityHeld = true;
    world.people.finalityHeld = true;
    world.state.unfinalCredit = world.state.nativeAh;
    const state = freshTickState();
    expect((await drive(world, 2, state)).steps).toEqual(["swap", "done"]);

    world.discard();
    world.state.nativeAh = 0n;
    world.state.unfinalCredit = 0n;
    const claimed = (now: number) => ({ now: () => now, claimRegistered: true });
    await drive(world, 1, state, POOL, undefined, claimed(100_000));
    await drive(world, 1, state, POOL, undefined, claimed(100_000 + DEPOSIT_GONE_AFTER_MS));
    expect(state).toMatchObject({ depositLeftAt: null, replacedAt: null });
    expect(state.fundsSeenAt).not.toBeNull();
  });

  it("does not take a conversion as run on an arrival a fork took with it, and converts the deposit once it is back", async () => {
    const world = funded({ loseAnswer: "included", quoteAfterXcm: true, arrivalAfterReads: 1 });
    world.chain.finalityHeld = true;
    world.people.finalityHeld = true;
    const deposit = world.state.nativeAh;
    world.state.unfinalCredit = deposit;
    const state = freshTickState();
    await lostTick(world, state);
    // The conversion reaped the burner, and its CASH shows at People's best block.
    world.nonce.latest = 0;
    world.nonce.finalized = 0;
    world.state.loseAnswer = null;
    expect((await drive(world, 1, state)).steps).toEqual(["done"]);
    expect(state.arrived).toBe(true);

    // A fork takes the deposit, the conversion and the arrival, and finality passes the block the
    // run watched: the arrival seen at the best block is no proof, so nothing stands as done.
    world.discard();
    world.state.nativeAh = 0n;
    world.state.unfinalCredit = 0n;
    expect((await drive(world, 1, state)).steps).toEqual(["await-arrival"]);

    // The transfer is back, not yet final, and goes out again.
    world.state.nativeAh = deposit;
    world.state.unfinalCredit = deposit;
    const again = await drive(world, 3, state);
    expect(again.steps).toEqual(["swap", "done"]);
    expect(again.txs).toEqual(["swap", "swap"]);
  });

  it("finds the trap a conversion left on People after its answer was lost, though the empty burner proves nothing", async () => {
    const world = funded({ loseAnswer: "included", trapOnLanding: true, quoteAfterXcm: true });
    const state = freshTickState();
    await lostTick(world, state);
    // The conversion reaped the burner, so its nonce starts over and Asset Hub shows nothing of it.
    world.nonce.latest = 0;
    world.nonce.finalized = 0;
    world.state.loseAnswer = null;
    const error = await drive(world, 3, state).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(FundingTrappedError);
    expect(world.state.txs.map((t) => t.call)).toEqual(["swap"]);
  });

  it("ends the run on a short arrival only once People's finalized block shows it", async () => {
    const world = funded({
      remoteFee: BUFFER * 3n,
      remoteFeeAtDryRun: BUFFER,
      arrivalAfterReads: 1,
    });
    world.people.finalityHeld = true;
    const state = freshTickState();
    const held = await drive(world, 3, state);
    expect(held.steps).toEqual(["swap", "await-arrival", "await-arrival"]);
    expect(world.state.underlyingPeople).toBeLessThan(SETTLE);
    expect(world.state.underlyingPeople).toBeGreaterThan(0n);

    world.people.finalize();
    await expect(drive(world, 1, state)).rejects.toBeInstanceOf(FundingShortfallError);
    expect(held.txs).toEqual(["swap"]);
  });

  it("sends, reports and records nothing of a submit the run no longer allows", async () => {
    const world = funded();
    const state = freshTickState();
    const facts: string[] = [];
    await expect(
      drive(world, 1, state, POOL, undefined, {
        maySubmit: () => false,
        onConversion: (fact) => facts.push(fact.type),
      }),
    ).rejects.toThrow(/funding program not sent: the run was stopped during the tick/);
    expect(world.state.txs).toHaveLength(0);
    expect(facts).toEqual([]);
    expect(state).toMatchObject({ attempts: 0, nonceAtSubmit: null });
  });

  it("records the nonce and the People balance before the submit leaves, and keeps them with the block it landed in", async () => {
    const world = funded();
    world.state.underlyingPeople = 3n;
    const state = freshTickState();
    const seen: TickState[] = [];
    await drive(world, 1, state, POOL, undefined, {
      onBeforeSubmit: () => {
        seen.push({ ...state });
      },
    });
    // The program's figures are on record too: what the dry run lands plus the earmark it
    // carries, the most a trap of it could hold.
    expect(seen).toEqual([
      {
        ...freshTickState(),
        attempts: 1,
        fundsSeenAt: 2_000,
        heldReadAt: 2_000,
        nonceAtSubmit: 0,
        peopleAtXcm: 3n,
        sentToPeople: expect.any(BigInt),
        peopleFeeCash: expect.any(BigInt),
      },
    ]);
    expect(seen[0]!.sentToPeople!).toBeGreaterThan(seen[0]!.peopleFeeCash!);
    expect(state).toMatchObject({
      xcmSubmitted: true,
      peopleAtXcm: 3n,
      nonceAtSubmit: 0,
      inclusionBlock: INCLUSION_BLOCK,
    });
  });

  it("rejects an invalid transaction as before, leaving the submit owed an answer", async () => {
    const world = funded({ invalidTx: true });
    const state = freshTickState();
    await expect(drive(world, 1, state)).rejects.toBeInstanceOf(InvalidTxError);
    expect(world.nonce.latest).toBe(0);
    expect(world.state.txs[0]!.watch.open).toBe(false);
    expect(state).toMatchObject({ attempts: 1, xcmSubmitted: false, nonceAtSubmit: 0 });
  });

  it("sends again under the same nonce when a lost submit never landed", async () => {
    const world = funded({ loseAnswer: "dropped" });
    const state = freshTickState();
    const sentAt: Array<number | null> = [];
    const onBeforeSubmit = () => {
      sentAt.push(state.nonceAtSubmit);
    };
    await expect(
      drive(world, 1, state, POOL, undefined, { inclusionTimeoutMs: 20, onBeforeSubmit }),
    ).rejects.toThrow(/funding program submit not in a block after 0.02s/);
    expect(world.state.txs[0]!.watch).toEqual({ open: false, finalityReported: false });
    expect(state).toMatchObject({ attempts: 1, xcmSubmitted: false, nonceAtSubmit: 0 });

    world.state.loseAnswer = null;
    const retry = await drive(world, 3, state, POOL, undefined, { onBeforeSubmit });
    expect(retry.steps).toEqual(["swap", "done"]);
    expect(retry.txs).toEqual(["swap", "swap"]);
    // Both went out under nonce 0, so at most one of them could ever be included.
    expect(sentAt).toEqual([0, 0]);
    expect(world.nonce.latest).toBe(1);
    expect(state).toMatchObject({ attempts: 2, xcmSubmitted: true });
  });

  it("takes a lost submit as landed when the nonce moved and the deposit is gone, and waits for the CASH", async () => {
    // The CASH is not final on People yet when the tick looks: the spent deposit is the tell.
    const world = funded({ loseAnswer: "included", quoteAfterXcm: true, arrivalAfterReads: 2 });
    const state = freshTickState();
    // Two paid rejections came before the submit whose answer was lost.
    state.rejections = 2;
    state.lastRejection = "ExchangeAsset #1 failed with NoDeal";
    await lostTick(world, state);
    expect(world.nonce.latest).toBe(1);
    expect(world.state.nativeAh).toBe(0n);

    world.state.loseAnswer = null;
    const run = await drive(world, 3, state);
    expect(run.steps).toEqual(["await-arrival", "done"]);
    expect(run.txs).toEqual(["swap"]);
    // Settled as landed, it clears the rejection count like a submit that heard its answer.
    expect(state).toMatchObject({
      attempts: 1,
      xcmSubmitted: true,
      nonceAtSubmit: null,
      rejections: 0,
      lastRejection: null,
    });
  });

  it("retries a lost submit that failed at dispatch: the nonce moved and the deposit is still there", async () => {
    const world = funded({ loseAnswer: "included", rejectSubmits: 1 });
    world.state.nativeAh = ASK + KEEP;
    const state = freshTickState();
    await lostTick(world, state);
    expect(world.nonce.latest).toBe(1);
    expect(world.state.nativeAh).toBe(ASK + KEEP - DISPATCH);

    world.state.loseAnswer = null;
    const run = await drive(world, 3, state);
    expect(run.steps).toEqual(["swap", "done"]);
    expect(run.txs).toEqual(["swap", "swap"]);
    expect(world.nonce.latest).toBe(2);
    expect(state).toMatchObject({ attempts: 2, xcmSubmitted: true });
  });

  it("does not send while a lost submit lands under the tick, and settles it as landed next tick", async () => {
    const world = funded({ loseAnswer: "dropped", quoteAfterXcm: true });
    const state = freshTickState();
    await lostTick(world, state);
    world.state.loseAnswer = null;

    // The dropped program lands between the tick's look at the nonce and its send.
    const api = (world.client as unknown as { getTypedApi: () => never }).getTypedApi() as {
      apis: { AccountNonceApi: { account_nonce: (...a: never[]) => Promise<number> } };
    };
    const readNonce = api.apis.AccountNonceApi.account_nonce;
    let reads = 0;
    api.apis.AccountNonceApi.account_nonce = async (...args: never[]) => {
      if (++reads === 2) world.state.lost!();
      return readNonce(...args);
    };
    await expect(drive(world, 1, state)).rejects.toThrow(
      /funding program not sent: the nonce moved during the tick/,
    );
    expect(world.state.txs).toHaveLength(1);
    expect(state).toMatchObject({ attempts: 1, xcmSubmitted: false, nonceAtSubmit: 0 });

    api.apis.AccountNonceApi.account_nonce = readNonce;
    const run = await drive(world, 2, state);
    expect(run.steps).toEqual(["done"]);
    expect(run.txs).toEqual(["swap"]);
    expect(state).toMatchObject({ attempts: 1, xcmSubmitted: true });
  });

  /** The pool world one tick in: the program is in a best block the chain has not finalized. */
  async function includedUnfinalized(opts: Parameters<typeof scriptedWorld>[0] = {}) {
    const world = funded({ arrivalAfterReads: 4, ...opts });
    world.chain.finalityHeld = true;
    const state = freshTickState();
    expect((await drive(world, 1, state)).steps).toEqual(["swap"]);
    expect(state).toMatchObject({
      xcmSubmitted: true,
      nonceAtSubmit: 0,
      inclusionBlock: INCLUSION_BLOCK,
    });
    return { world, state };
  }

  it("sends the program again under the same nonce once the chain is final past a block that dropped it", async () => {
    const world = funded({ replacedInclusions: 1 });
    const state = freshTickState();
    const sentAt: Array<number | null> = [];
    const onBeforeSubmit = () => {
      sentAt.push(state.nonceAtSubmit);
    };
    const first = await drive(world, 1, state, POOL, undefined, { onBeforeSubmit });
    expect(first.steps).toEqual(["swap"]);
    expect(state).toMatchObject({
      xcmSubmitted: true,
      nonceAtSubmit: 0,
      inclusionBlock: INCLUSION_BLOCK,
    });
    // The chain kept nothing of it: the deposit is there and the nonce never moved.
    expect(world.state.nativeAh).toBe(MAX_IN + KEEP);
    expect(world.nonce).toEqual({ latest: 0, finalized: 0 });

    // Final past the block the program was seen in, holding another hash there: it was dropped.
    world.chain.finalizedBlock = INCLUSION_BLOCK + 1;
    const again = await drive(world, 3, state, POOL, undefined, { onBeforeSubmit });
    expect(again.steps).toEqual(["swap", "done"]);
    expect(again.txs).toEqual(["swap", "swap"]);
    expect(sentAt).toEqual([0, 0]);
    expect(world.nonce).toEqual({ latest: 1, finalized: 1 });
    expect(state).toMatchObject({
      attempts: 2,
      xcmSubmitted: true,
      nonceAtSubmit: null,
      inclusionBlock: null,
    });
  });

  it("waits without sending again while the finalized chain is short of the block the program was seen in", async () => {
    const { world, state } = await includedUnfinalized();
    world.chain.reads.length = 0;
    const waiting = await drive(world, 3, state);
    expect(waiting.steps).toEqual(["await-arrival", "await-arrival", "await-arrival"]);
    expect(waiting.txs).toEqual(["swap"]);
    expect(world.nonce).toEqual({ latest: 1, finalized: 0 });
    expect(state).toMatchObject({
      xcmSubmitted: true,
      nonceAtSubmit: 0,
      inclusionBlock: INCLUSION_BLOCK,
      inclusionHash: INCLUSION_HASH,
    });
    // The height alone while the chain is short of the block.
    expect(world.chain.reads).toEqual(Array<string>(3).fill("number@finalized"));
  });

  it("does not judge the block while the finalized height is the block's own, whose hash only the next block records", async () => {
    const { world, state } = await includedUnfinalized();
    world.chain.finalizedBlock = INCLUSION_BLOCK;
    world.chain.reads.length = 0;
    expect((await drive(world, 1, state)).steps).toEqual(["await-arrival"]);
    expect(state).toMatchObject({
      xcmSubmitted: true,
      nonceAtSubmit: 0,
      inclusionBlock: INCLUSION_BLOCK,
    });
    expect(world.chain.reads).toEqual(["number@finalized"]);
  });

  it("lets the pre-send record go once the finalized chain holds the block's hash, and reads finality no more", async () => {
    const { world, state } = await includedUnfinalized();
    expect((await drive(world, 1, state)).steps).toEqual(["await-arrival"]);
    world.chain.finalize();
    world.chain.reads.length = 0;
    expect((await drive(world, 1, state)).steps).toEqual(["await-arrival"]);
    expect(state).toMatchObject({
      xcmSubmitted: true,
      nonceAtSubmit: null,
      inclusionBlock: null,
      inclusionHash: null,
    });
    expect(world.chain.reads).toEqual(["number@finalized", "hash@finalized"]);
    const rest = await drive(world, 3, state);
    expect(rest.steps).toEqual(["await-arrival", "done"]);
    expect(rest.txs).toEqual(["swap"]);
    expect(world.chain.reads).toEqual(["number@finalized", "hash@finalized"]);
  });

  it("takes the conversion as final from the block's hash although the nonce reset, as a reaped burner's does", async () => {
    const { world, state } = await includedUnfinalized();
    // The conversion emptied the burner and the chain reaped it: its nonce starts over.
    world.nonce.latest = 0;
    world.chain.finalize();
    expect(world.nonce).toEqual({ latest: 0, finalized: 0 });
    expect((await drive(world, 1, state)).steps).toEqual(["await-arrival"]);
    expect(state).toMatchObject({ xcmSubmitted: true, nonceAtSubmit: null, inclusionBlock: null });
    const rest = await drive(world, 4, state);
    expect(rest.steps.at(-1)).toBe("done");
    expect(rest.txs).toEqual(["swap"]);
    expect(state).toMatchObject({ attempts: 1, xcmSubmitted: true });
  });

  it("stays done after the host takes the CASH off People while the program's block stands, and once it is final", async () => {
    const world = funded({ arrivalAfterReads: 1 });
    world.chain.finalityHeld = true;
    world.people.finalityHeld = true;
    const state = freshTickState();
    expect((await drive(world, 2, state)).steps).toEqual(["swap", "done"]);
    expect(state.arrived).toBe(true);

    // Claimed: People holds nothing of it any more.
    world.state.underlyingPeople = 0n;
    world.people.unfinal = 0n;
    expect((await drive(world, 1, state)).steps).toEqual(["done"]);
    expect(state).toMatchObject({ xcmSubmitted: true, nonceAtSubmit: 0 });

    world.chain.finalize();
    expect((await drive(world, 1, state)).steps).toEqual(["done"]);
    expect(state).toMatchObject({ xcmSubmitted: true, nonceAtSubmit: null, arrived: true });
    const later = await drive(world, 1, state);
    expect(later.steps).toEqual(["done"]);
    expect(later.txs).toEqual(["swap"]);
  });

  it("takes no shortfall from the dust a claim leaves on People, final there before Asset Hub is", async () => {
    const world = funded({ arrivalAfterReads: 1 });
    world.chain.finalityHeld = true;
    const state = freshTickState();
    expect((await drive(world, 2, state)).steps).toEqual(["swap", "done"]);

    // Claimed in whole claim units: what is left is under one, and People's finalized block
    // shows it while the program's block is not final yet.
    world.state.underlyingPeople = 4_321n;
    world.people.unfinal = 0n;
    expect(await world.readPeople("5Burner", "finalized")).toBe(4_321n);
    expect((await drive(world, 1, state)).steps).toEqual(["done"]);
    expect(state).toMatchObject({ xcmSubmitted: true, nonceAtSubmit: 0, arrived: true });

    world.chain.finalize();
    expect((await drive(world, 1, state)).steps).toEqual(["done"]);
    expect(state).toMatchObject({ nonceAtSubmit: null, arrived: true });
  });

  it("starts the arrival over for a program sent again after its block was dropped", async () => {
    const world = funded({ arrivalAfterReads: 2, quoteAfterXcm: true });
    world.chain.finalityHeld = true;
    world.people.finalityHeld = true;
    const state = freshTickState();
    expect((await drive(world, 3, state)).steps).toEqual(["swap", "await-arrival", "done"]);

    world.discard();
    const again = await drive(world, 3, state);
    expect(again.steps).toEqual(["swap", "await-arrival", "done"]);
    expect(again.txs).toEqual(["swap", "swap"]);
  });

  it("settles a lost answer as landed from the balances although the nonce reset, as a reaped burner's does", async () => {
    const world = funded({ loseAnswer: "included", quoteAfterXcm: true, arrivalAfterReads: 4 });
    world.chain.finalityHeld = true;
    const state = freshTickState();
    await lostTick(world, state);
    // The program landed and reaped the burner: its nonce starts over.
    world.nonce.latest = 0;
    world.state.loseAnswer = null;
    expect((await drive(world, 1, state)).steps).toEqual(["await-arrival"]);
    expect(state).toMatchObject({
      attempts: 1,
      xcmSubmitted: true,
      nonceAtSubmit: 0,
      inclusionBlock: INCLUSION_BLOCK,
      inclusionHash: null,
    });
    expect(world.state.txs).toHaveLength(1);
  });

  it("takes a dropped program the chain re-included as landed, and does not send it twice", async () => {
    const { world, state } = await includedUnfinalized({
      replacedInclusions: 1,
      quoteAfterXcm: true,
    });
    // Final past the block it was seen in without it, and back in a later best block when the
    // tick looks.
    world.chain.finalizedBlock = INCLUSION_BLOCK + 1;
    world.state.lost!();
    expect(world.nonce).toEqual({ latest: 1, finalized: 0 });
    world.chain.reads.length = 0;
    const run = await drive(world, 1, state);
    expect(run.steps).toEqual(["await-arrival"]);
    expect(run.txs).toEqual(["swap"]);
    // The latch released on the finalized view, then taken again on the latest one.
    expect(world.chain.reads).toEqual([
      "number@finalized",
      "hash@finalized",
      "nonce@best",
      "number@best",
    ]);
    expect(state).toMatchObject({
      attempts: 1,
      xcmSubmitted: true,
      nonceAtSubmit: 0,
      inclusionBlock: INCLUSION_BLOCK,
    });

    world.chain.finalize();
    const rest = await drive(world, 4, state);
    expect(rest.steps).toEqual(["await-arrival", "await-arrival", "done"]);
    expect(rest.txs).toEqual(["swap"]);
  });

  it("does not send while a dropped program is re-included under the tick, and settles it as landed next tick", async () => {
    const { world, state } = await includedUnfinalized({
      replacedInclusions: 1,
      quoteAfterXcm: true,
    });
    world.chain.finalizedBlock = INCLUSION_BLOCK + 1;
    // The program is back in a best block between the tick's look at the nonce and its send: the
    // tick's second nonce read is the send's own.
    const api = (world.client as unknown as { getTypedApi: () => never }).getTypedApi() as {
      apis: { AccountNonceApi: { account_nonce: (...a: never[]) => Promise<number> } };
    };
    const readNonce = api.apis.AccountNonceApi.account_nonce;
    let reads = 0;
    api.apis.AccountNonceApi.account_nonce = async (...args: never[]) => {
      if (++reads === 2) world.state.lost!();
      return readNonce(...args);
    };
    await expect(drive(world, 1, state)).rejects.toThrow(
      /funding program not sent: the nonce moved during the tick/,
    );
    expect(world.state.txs).toHaveLength(1);
    expect(state).toMatchObject({
      attempts: 1,
      xcmSubmitted: false,
      nonceAtSubmit: 0,
      inclusionBlock: null,
    });

    api.apis.AccountNonceApi.account_nonce = readNonce;
    const run = await drive(world, 1, state);
    expect(run.steps).toEqual(["await-arrival"]);
    expect(run.txs).toEqual(["swap"]);
    expect(state).toMatchObject({
      attempts: 1,
      xcmSubmitted: true,
      nonceAtSubmit: 0,
      inclusionBlock: INCLUSION_BLOCK,
    });
  });

  it("gives a lost submit settled as landed the latest block to check finality against, and the same treatment", async () => {
    const world = funded({ loseAnswer: "included", quoteAfterXcm: true, arrivalAfterReads: 4 });
    world.chain.finalityHeld = true;
    const state = freshTickState();
    await lostTick(world, state);
    expect(world.nonce).toEqual({ latest: 1, finalized: 0 });

    world.state.loseAnswer = null;
    world.chain.reads.length = 0;
    expect((await drive(world, 1, state)).steps).toEqual(["await-arrival"]);
    expect(state).toMatchObject({
      attempts: 1,
      xcmSubmitted: true,
      nonceAtSubmit: 0,
      inclusionBlock: INCLUSION_BLOCK,
    });
    expect(world.chain.reads).toEqual(["nonce@best", "number@best"]);

    expect((await drive(world, 1, state)).steps).toEqual(["await-arrival"]);
    expect(state).toMatchObject({
      xcmSubmitted: true,
      nonceAtSubmit: 0,
      inclusionBlock: INCLUSION_BLOCK,
    });
    world.chain.finalize();
    expect((await drive(world, 1, state)).steps).toEqual(["await-arrival"]);
    expect(state).toMatchObject({ xcmSubmitted: true, nonceAtSubmit: null, inclusionBlock: null });
    const rest = await drive(world, 2, state);
    expect(rest.steps).toEqual(["done"]);
    expect(rest.txs).toEqual(["swap"]);
  });

  it("takes a lost submit settled as landed as final from the reaped burner only once People's finalized block shows its CASH", async () => {
    const world = funded({ loseAnswer: "included", quoteAfterXcm: true, arrivalAfterReads: 6 });
    world.chain.finalityHeld = true;
    world.people.finalityHeld = true;
    const state = freshTickState();
    await lostTick(world, state);
    // The program landed and reaped the burner: its nonce starts over and nothing is left on it.
    world.nonce.latest = 0;
    world.state.nativeAh = 0n;
    world.state.loseAnswer = null;
    expect((await drive(world, 1, state)).steps).toEqual(["await-arrival"]);
    expect(state).toMatchObject({ nonceAtSubmit: 0, inclusionHash: null });

    // Asset Hub is final past the block, and the empty burner proves nothing on its own: the run
    // holds, sending nothing, through the arrival at People's best block.
    world.chain.finalize();
    const arrival = await drive(world, 4, state);
    expect(arrival.steps.at(-1)).toBe("done");
    expect(arrival.txs).toEqual(["swap"]);
    expect(state.nonceAtSubmit).toBe(0);

    // Once People's finalized block holds the CASH, the conversion is final.
    world.people.finalize();
    expect((await drive(world, 1, state)).steps).toEqual(["done"]);
    expect(state).toMatchObject({ xcmSubmitted: true, nonceAtSubmit: null, inclusionBlock: null });
  });

  it("takes a lost submit settled as landed as final from the burner's moved nonce when the program left the account standing, as on the stable tiers", async () => {
    const world = funded({ loseAnswer: "included", quoteAfterXcm: true, arrivalAfterReads: 4 });
    world.chain.finalityHeld = true;
    const state = freshTickState();
    await lostTick(world, state);
    // The program landed and left the burner standing: its nonce moved, a little native stayed.
    world.nonce.latest = 1;
    world.state.nativeAh = KEEP;
    world.state.loseAnswer = null;
    expect((await drive(world, 1, state)).steps).toEqual(["await-arrival"]);
    expect(state).toMatchObject({ nonceAtSubmit: 0, inclusionHash: null });

    world.chain.finalize();
    world.chain.reads.length = 0;
    expect((await drive(world, 1, state)).steps).toEqual(["await-arrival"]);
    expect(world.chain.reads).toEqual(["number@finalized", "nonce@finalized"]);
    expect(state).toMatchObject({ xcmSubmitted: true, nonceAtSubmit: null, inclusionBlock: null });
    const rest = await drive(world, 2, state);
    expect(rest.steps).toEqual(["await-arrival", "done"]);
    expect(rest.txs).toEqual(["swap"]);
  });

  it("sends again under the same nonce when the block a lost submit was settled in is discarded before the arrival", async () => {
    const world = funded({ loseAnswer: "included", quoteAfterXcm: true, arrivalAfterReads: 3 });
    world.chain.finalityHeld = true;
    const state = freshTickState();
    const sentAt: Array<number | null> = [];
    const onBeforeSubmit = () => {
      sentAt.push(state.nonceAtSubmit);
    };
    await lostTick(world, state);
    world.state.loseAnswer = null;
    expect((await drive(world, 1, state)).steps).toEqual(["await-arrival"]);
    expect(state).toMatchObject({ nonceAtSubmit: 0, inclusionHash: null });

    // The block is gone and the chain is final past it: the deposit is back, nothing arrives.
    world.discard();
    expect(world.state.nativeAh).toBe(MAX_IN + KEEP);
    const again = await drive(world, 5, state, POOL, undefined, { onBeforeSubmit });
    expect(again.steps).toEqual(["swap", "await-arrival", "await-arrival", "done"]);
    expect(again.txs).toEqual(["swap", "swap"]);
    expect(sentAt).toEqual([0]);
    expect(state).toMatchObject({ attempts: 2, nonceAtSubmit: null, inclusionBlock: null });
  });

  it("sends again under the same nonce when the block a lost submit was settled in is discarded after done", async () => {
    const world = funded({ loseAnswer: "included", quoteAfterXcm: true, arrivalAfterReads: 2 });
    world.chain.finalityHeld = true;
    world.people.finalityHeld = true;
    const state = freshTickState();
    const sentAt: Array<number | null> = [];
    const onBeforeSubmit = () => {
      sentAt.push(state.nonceAtSubmit);
    };
    await lostTick(world, state);
    world.state.loseAnswer = null;
    expect((await drive(world, 2, state)).steps).toEqual(["await-arrival", "done"]);
    expect(state).toMatchObject({ nonceAtSubmit: 0, inclusionHash: null, arrived: true });

    // The block is gone from both chains: the deposit is back, the CASH is not.
    world.discard();
    expect(await world.readPeople("5Burner", "best")).toBe(0n);
    const again = await drive(world, 4, state, POOL, undefined, { onBeforeSubmit });
    expect(again.steps).toEqual(["swap", "await-arrival", "done"]);
    expect(again.txs).toEqual(["swap", "swap"]);
    expect(sentAt).toEqual([0]);
    expect(state).toMatchObject({ attempts: 2, nonceAtSubmit: null, inclusionBlock: null });
  });

  it("with a claim registered, takes what the claim left of a program sent again as the arrival, never a shortfall", async () => {
    const world = funded({ arrivalAfterReads: 1, quoteAfterXcm: true });
    world.chain.finalityHeld = true;
    world.people.finalityHeld = true;
    const state = freshTickState();
    expect((await drive(world, 2, state)).steps).toEqual(["swap", "done"]);

    // Claimed, then the block discarded: the program goes out again under the claim.
    world.discard();
    const again = await drive(world, 1, state, POOL, undefined, { claimRegistered: true });
    expect(again.steps).toEqual(["swap"]);
    expect(state).toMatchObject({ arrived: false, peopleAtXcm: 0n });

    // The new arrival lands and the host claims it before the next tick: dust is all it left,
    // at the finalized block too.
    world.state.underlyingPeople = (world.state.underlyingPeople + world.state.inFlight) % 10_000n;
    world.state.inFlight = 0n;
    world.state.arrivalIn = 0;
    world.people.unfinal = 0n;
    expect(world.state.underlyingPeople).toBeGreaterThan(0n);
    await expect(drive(world, 1, { ...state }, POOL)).rejects.toBeInstanceOf(FundingShortfallError);
    const run = await drive(world, 1, state, POOL, undefined, { claimRegistered: true });
    expect(run.steps).toEqual(["done"]);
    expect(run.txs).toEqual(["swap", "swap"]);
    expect(state.arrived).toBe(true);
  });

  it("waits for a dearer program after the chain discards the block, taking neither the intact deposit as landed nor the old arrival as done", async () => {
    const world = funded({ arrivalAfterReads: 1, quoteAfterXcm: true });
    world.chain.finalityHeld = true;
    world.people.finalityHeld = true;
    const state = freshTickState();
    expect((await drive(world, 2, state)).steps).toEqual(["swap", "done"]);

    // The block is gone, and the pool moved past the headroom: the deposit is back and short.
    world.discard();
    world.state.priceBps = 10_300n;
    const held = await drive(world, 3, state, POOL, undefined, { claimRegistered: true });
    expect(held.steps).toEqual(["await-native", "await-native", "await-native"]);
    expect(held.txs).toEqual(["swap"]);
    expect(state).toMatchObject({ xcmSubmitted: false, arrived: false, nonceAtSubmit: 0 });

    // The price comes back: the program goes out again under the same nonce.
    world.state.priceBps = 10_000n;
    const again = await drive(world, 3, state, POOL, undefined, { claimRegistered: true });
    expect(again.steps).toEqual(["swap", "done"]);
    expect(again.txs).toEqual(["swap", "swap"]);
  });

  it("is not done on a program the chain re-included after discarding its block until People shows the arrival again", async () => {
    const world = funded({ arrivalAfterReads: 1, quoteAfterXcm: true });
    world.chain.finalityHeld = true;
    world.people.finalityHeld = true;
    const state = freshTickState();
    expect((await drive(world, 2, state)).steps).toEqual(["swap", "done"]);

    // The block is gone, and the node put the program back into a later block before the tick
    // looked: the deposit is gone again, the arrival is on its way.
    const landing = world.state.lastLanding!;
    world.discard();
    world.chain.finalityHeld = true;
    world.state.nativeAh -= landing.debit;
    world.nonce.latest = 1;
    world.state.inFlight = landing.arrived;
    world.state.arrivalIn = 2;
    const run = await drive(world, 3, state);
    expect(run.steps).toEqual(["await-arrival", "done"]);
    expect(run.txs).toEqual(["swap"]);
    expect(state).toMatchObject({ xcmSubmitted: true, arrived: true, inclusionHash: null });
  });

  it("takes a block whose hash entry the chain has pruned as landed again, and final from the reaped burner", async () => {
    const world = funded({ arrivalAfterReads: 1, quoteAfterXcm: true });
    world.chain.finalityHeld = true;
    world.people.finalityHeld = true;
    const state = freshTickState();
    expect((await drive(world, 2, state)).steps).toEqual(["swap", "done"]);

    // Claimed, and hours later: the chain keeps no hash for the block any more, the burner is
    // reaped, and the finalized chain is long past.
    world.state.underlyingPeople = 4_321n;
    world.people.unfinal = 0n;
    world.state.nativeAh = 0n;
    world.nonce.latest = 0;
    world.chain.finalize();
    world.nonce.finalized = 0;
    world.chain.finalizedBlock = INCLUSION_BLOCK + 5_000;
    world.chain.finalHash = `0x${"0".repeat(64)}`;
    const first = await drive(world, 1, state, POOL, undefined, { claimRegistered: true });
    expect(first.steps).toEqual(["done"]);
    expect(state).toMatchObject({ xcmSubmitted: true, nonceAtSubmit: 0, inclusionHash: null });
    const second = await drive(world, 1, state, POOL, undefined, { claimRegistered: true });
    expect(second.steps).toEqual(["done"]);
    expect(second.txs).toEqual(["swap"]);
    expect(state).toMatchObject({ nonceAtSubmit: null, inclusionBlock: null, arrived: true });
  });
});

describe("isConverted", () => {
  const cases: Array<[string, ConversionRoute, boolean, Array<typeof SWAPPED>, boolean]> = [
    ["the PSM's mint", ROUTE, true, [SWAPPED, MINTED], true],
    ["a PSM batch with the fee swap only", ROUTE, true, [SWAPPED], false],
    ["a failed PSM batch", ROUTE, false, [MINTED], false],
    ["the pool's exchange", POOL, true, [SWAPPED], true],
    ["a pool program without an exchange", POOL, true, [MINTED], false],
    ["a failed pool program", POOL, false, [SWAPPED], false],
    ["the stable pool's exchanges", STABLE_ROUTE, true, [SWAPPED, SWAPPED], true],
    ["a stable pool program without an exchange", STABLE_ROUTE, true, [], false],
    ["a failed stable pool program", STABLE_ROUTE, false, [SWAPPED], false],
    ["the dotUSD send", DOTUSD_ROUTE, true, [], true],
    ["a failed dotUSD send", DOTUSD_ROUTE, false, [], false],
  ];
  it.each(cases)("%s", (_name, route, ok, events, converted) => {
    expect(isConverted(route, { ok, events })).toBe(converted);
  });
});

describe("sentAmountOf", () => {
  // The mint's event as the chain emits it: the external consumed, the CASH received, its fee.
  const minted = (amount: bigint) => ({
    type: "Psm",
    value: {
      type: "Minted",
      value: { external_consumed: amount, internal_received: amount, internal_fee: 0n },
    },
  });
  it("is the exchange into CASH, not a fee's swap before the program or its refund after it", () => {
    const feeSwap = swappedTo(NATIVE_LOC, 300n);
    const refund = swappedTo(TOKENS.USDT.location, 40n);
    expect(sentAmountOf(POOL, [swapped(5_001_000n)])).toBe(5_001_000n);
    expect(
      sentAmountOf(STABLE_ROUTE, [
        feeSwap,
        swappedTo(NATIVE_LOC, 900n),
        swapped(5_002_000n),
        refund,
      ]),
    ).toBe(5_002_000n);
    expect(sentAmountOf(STABLE_ROUTE, [feeSwap, refund])).toBeNull();
  });
  it("says nothing on the PSM tier, whose batch withdraws the figure it was built with, nor on the dotUSD tier", () => {
    // The mint can pay out more than the batch withdraws when the fee fell since the quote: the
    // dry run's figure is the exact one, and the event must not replace it.
    expect(sentAmountOf(ROUTE, [swappedTo(NATIVE_LOC, 300n), minted(5_003_000n)])).toBeNull();
    expect(sentAmountOf(DOTUSD_ROUTE, [swapped(1n)])).toBeNull();
    expect(sentAmountOf(POOL, [SWAPPED])).toBeNull();
  });
});

describe("stableDepositNeeded", () => {
  it("is the two-hop quote, the held-back min_balance, and one cushion over every fee", () => {
    const fees = {
      localExternal: LOCAL_STABLE,
      deliveryExternal: DELIVERY_STABLE,
      minBalanceExternal: MIN_BALANCE,
      dispatchExternal: DISPATCH_STABLE,
    };
    expect(stableDepositNeeded(STABLE_QUOTED, fees)).toBe(STABLE_DEPOSIT);
  });
});

describe("psmDepositNeeded", () => {
  it("is the mint for the target, the held-back external, and one cushion over every fee", () => {
    const fees = {
      localExternal: 4_000n,
      deliveryExternal: 250n,
      feeAllowanceExternal: 4_675n,
      minBalanceExternal: MIN_BALANCE,
      heldBackExternal: MIN_BALANCE + 4_675n,
      dispatchNative: DISPATCH,
      dispatchExternal: DISPATCH_USDT,
      maxWeight: { ref_time: 1n, proof_size: 1n },
    };
    const needed = psmDepositNeeded(BUY, ROUTE, fees);
    expect(needed).toBe(
      sizePsmMint(BUY, ROUTE).externalIn +
        MIN_BALANCE +
        withFeeMargin(DISPATCH_USDT + 4_000n + 250n),
    );
    // The mint is never short of the target, the dispatch fee's margin kept out of it too.
    expect(
      psmMintOut(needed - withFeeMargin(DISPATCH_USDT) - fees.heldBackExternal, ROUTE.feeRate),
    ).toBeGreaterThanOrEqual(BUY);
  });
});

describe("leftToConvert", () => {
  const PRICED = 1_207n;
  const HELD = 70_000n;
  // What the deposit holds over the target, the held-back part and the priced fee, and what then
  // stays out of the conversion for the fee.
  it.each<[string, bigint, bigint]>([
    ["keeps the whole margin when the rest covers the target", 500n, withFeeMargin(PRICED)],
    ["keeps what a tight deposit holds over the target", 50n, PRICED + 50n],
    ["never keeps less than the priced fee", -50n, PRICED],
  ])("%s", (_name, spare, kept) => {
    const deposit = BUY + HELD + PRICED + spare;
    expect(deposit - HELD - leftToConvert(deposit, PRICED, HELD, BUY)).toBe(kept);
  });
});

describe("the dry run before the submit", () => {
  /** Drives one tick and expects it to stop before the submit with `reason`, nothing spent. */
  async function refuses(world: World, reason: RegExp, balance = ASK + KEEP) {
    world.state.nativeAh = balance;
    const state = freshTickState();
    const facts: ConversionFact[] = [];
    await expect(
      drive(world, 1, state, POOL, undefined, { onConversion: (fact) => facts.push(fact) }),
    ).rejects.toThrow(reason);
    expect(facts).toEqual([]);
    expect(world.state.txs).toEqual([]);
    expect(world.state.nativeAh).toBe(balance); // no dispatch fee paid
    expect(state).toMatchObject({ attempts: 0, xcmSubmitted: false });
  }

  it("does not submit a program Asset Hub would reject, and names the failing instruction", async () => {
    await refuses(
      scriptedWorld({ assetHubDryRunError: "FeesNotMet" }),
      /not submitted: Asset Hub rejects the program: InitiateTransfer failed with FeesNotMet/,
    );
  });

  it("does not submit a program People would fail", async () => {
    await refuses(
      scriptedWorld({ peopleDryRunError: "TooExpensive" }),
      /not submitted: the forwarded program fails on People with TooExpensive/,
    );
  });

  it("does not submit when the destination fee would eat past the target", async () => {
    // The deposit carries 2% headroom and the dry run shows People taking three times the buffer:
    // what would land is short of the settle amount, so nothing goes out and no shortfall is ever
    // created.
    await refuses(
      scriptedWorld({ remoteFee: BUFFER * 3n }),
      /not submitted: only \d+ of 5000000 underlying would reach the beneficiary on People/,
      MAX_IN + KEEP,
    );
  });

  it("does not submit a program that would trap assets on either chain", async () => {
    await refuses(
      scriptedWorld({ trapOnAssetHub: 7n }),
      /not submitted: the program would trap 7 on Asset Hub/,
    );
    await refuses(
      scriptedWorld({ trapOnPeople: 9n }),
      /not submitted: the program would trap 9 on People/,
    );
  });

  it("runs the final program as the burner and hands People what Asset Hub forwards", async () => {
    const world = scriptedWorld();
    world.state.nativeAh = ASK + KEEP;
    const seen: { origin?: unknown; call?: unknown; peopleOrigin?: unknown; program?: unknown } =
      {};
    const api = (world.client as unknown as { getTypedApi: () => never }).getTypedApi() as {
      apis: { DryRunApi: { dry_run_call: (...a: never[]) => Promise<unknown> } };
    };
    const dryRun = api.apis.DryRunApi.dry_run_call;
    api.apis.DryRunApi.dry_run_call = async (...args: never[]) => {
      // The fee estimate probes first; the last dry run before the submit is the final program.
      seen.origin = args[0];
      seen.call = args[1];
      return dryRun(...args);
    };
    const peopleDryRun = world.peopleApi.apis.DryRunApi.dry_run_xcm;
    world.peopleApi.apis.DryRunApi.dry_run_xcm = async (origin, program) => {
      seen.peopleOrigin = origin;
      seen.program = program;
      return peopleDryRun(origin, program);
    };
    const run = await drive(world, 1);
    expect(run.steps).toEqual(["swap"]);
    expect(seen.origin).toEqual({ type: "system", value: { type: "Signed", value: "5Burner" } });
    // The dry-run call is the submitted call.
    expect((seen.call as { value: { value: unknown } }).value.value).toBe(world.state.txs[0]!.args);
    expect(seen.peopleOrigin).toEqual({
      type: "V5",
      value: {
        parents: 1,
        interior: { type: "X1", value: { type: "Parachain", value: ASSET_HUB_PARA } },
      },
    });
    expect((seen.program as { value: Instruction[] }).value[0]!.type).toBe(
      "ReceiveTeleportedAsset",
    );
  });
});

describe("quoteNativeInMax", () => {
  it("adds the headroom to the plain quote, and surfaces insufficient liquidity", async () => {
    const world = scriptedWorld();
    const api = (world.client as unknown as { getTypedApi: () => never }).getTypedApi();
    const pool = { native: NATIVE_LOC as never, underlying: UNDERLYING_LOC as never };
    expect(await quoteNativeIn(api, pool, BUY)).toBe(QUOTED);
    expect(await quoteNativeInMax(api, pool, BUY, 2)).toBe(MAX_IN);

    const dry = {
      apis: {
        AssetConversionApi: { quote_price_tokens_for_exact_tokens: async () => undefined },
      },
    } as never;
    await expect(quoteNativeInMax(dry, pool, BUY, 2)).rejects.toThrow(/insufficient liquidity/);
  });
});

describe("directSlippagePct", () => {
  it.each<[string, ConversionRoute, number]>([
    ["native pool", POOL, 1],
    ["stable pool", STABLE_ROUTE, 0.5],
  ])("%s route", (_name, route, pct) => {
    expect(directSlippagePct(route)).toBe(pct);
  });
});

describe("discoverPool", () => {
  const apiWith = (keys: unknown[]) =>
    ({ query: { AssetConversion: { Pools: poolTable(keys) } } }) as never;
  /** The underlying's GeneralIndex under a location that is not the underlying's. */
  const lookalike = {
    parents: 1,
    interior: {
      type: "X3",
      value: [{ type: "Parachain", value: 2000 }, ...UNDERLYING_LOC.interior.value],
    },
  };

  it("reads the pool under its exact key and returns those locations", async () => {
    const pool = await discoverPool(
      apiWith([
        [NATIVE_LOC, lookalike],
        [NATIVE_LOC, UNDERLYING_LOC],
      ]),
      50_000_413,
    );
    expect(pool).toEqual({ native: NATIVE_LOC, underlying: UNDERLYING_LOC });
  });

  it("throws when the pool does not exist, whatever else carries its GeneralIndex", async () => {
    await expect(discoverPool(apiWith([[NATIVE_LOC, lookalike]]), 50_000_413)).rejects.toThrow(
      /no native AssetConversion pool found for underlying asset 50000413/,
    );
  });
});

describe("sizeNativeBudget", () => {
  it("asks for the quote for settle+buffer plus the default headroom, plus fee native", async () => {
    const world = scriptedWorld();
    const budget = await sizeNativeBudget({
      client: world.client,
      underlyingAssetId: 50_000_413,
      settleAmount: SETTLE,
      remoteFeeBuffer: BUFFER,
      keepNativeForFees: KEEP,
    });
    expect(budget).toBe(ASK + KEEP);
    expect(ASK).toBe((QUOTED * 10_100n) / 10_000n); // 1% of headroom
  });

  it("quotes the same ask whatever the burner already holds", async () => {
    // No credit is netted; the quote is the full ask.
    const world = scriptedWorld();
    world.state.nativeAh = FUND;
    world.state.underlyingPeople = BUY;
    expect(
      await sizeNativeBudget({
        client: world.client,
        underlyingAssetId: 50_000_413,
        settleAmount: SETTLE,
        remoteFeeBuffer: BUFFER,
        keepNativeForFees: KEEP,
      }),
    ).toBe(ASK + KEEP);
  });

  it("adds what a burner the chain keeps open needs on top of the headroom", async () => {
    const world = scriptedWorld();
    const api = (world.client as unknown as { getTypedApi: () => never }).getTypedApi();
    const budget = await sizeNativeBudget({
      client: world.client,
      underlyingAssetId: 50_000_413,
      settleAmount: SETTLE,
      remoteFeeBuffer: BUFFER,
      keepNativeForFees: KEEP,
      keepAliveNative: await keepAliveNative(api, DISPATCH),
    });
    expect(budget).toBe(ASK + KEEP + EXISTENTIAL_DEPOSIT + DISPATCH);
  });
});

describe("the headroom survives a price move", () => {
  // The incident: a deposit sized to the exact gate was stranded by any upward move, because
  // the gate re-applied the headroom the ask already carried. Now the ask carries it once and
  // the gate checks the plain quote, so the deposit clears as long as the move stays inside it.
  async function deposit(world: World) {
    const budget = await sizeNativeBudget({
      client: world.client,
      underlyingAssetId: 50_000_413,
      settleAmount: SETTLE,
      remoteFeeBuffer: BUFFER,
      keepNativeForFees: KEEP,
    });
    world.state.nativeAh = budget; // exactly what was asked, as the faucet and rails deliver
  }

  it("converts a deposit sized before the pool moved 0.8% against it, and still lands the target", async () => {
    const world = scriptedWorld({ arrivalAfterReads: 1 });
    await deposit(world);
    world.state.priceBps = 10_080n;
    const run = await drive(world, 4);
    expect(run.steps).toEqual(["swap", "done"]);
    // The floor is the requirement itself, not a slice of the expected fill.
    expect(exchangeOf(world.state.txs[0]!.args).want[0]!.fun.value).toBe(BUY);
    // At least the target reached People; the unused headroom became extra CASH.
    expect(world.state.underlyingPeople).toBeGreaterThanOrEqual(SETTLE);
  });

  it("still waits when the pool moved past the headroom: the deposit no longer buys the target", async () => {
    const world = scriptedWorld();
    await deposit(world);
    world.state.priceBps = 10_150n;
    const run = await drive(world, 1);
    expect(run.steps).toEqual(["await-native"]);
    expect(world.state.txs).toEqual([]);
  });

  it("waits without submitting when the pool moves past the floor between the gate and the submit", async () => {
    // The pool moves past the headroom right after the gate was judged. The spend quote comes back
    // under the floor, so the tick throws before submitting and no dispatch fee is spent. The next
    // tick re-reads the price and converts once it is back.
    const world = scriptedWorld();
    await deposit(world);
    const state = freshTickState();
    const api = (world.client as unknown as { getTypedApi: () => never }).getTypedApi() as {
      apis: {
        AssetConversionApi: {
          quote_price_tokens_for_exact_tokens: (...a: never[]) => Promise<bigint>;
        };
      };
    };
    const quoteAtFlatPrice = api.apis.AssetConversionApi.quote_price_tokens_for_exact_tokens;
    api.apis.AssetConversionApi.quote_price_tokens_for_exact_tokens = async (...args: never[]) => {
      const quoted = await quoteAtFlatPrice(...args);
      world.state.priceBps = 10_600n; // moves past the headroom right after the gate was judged
      return quoted;
    };
    await expect(drive(world, 1, state)).rejects.toBeInstanceOf(FundingPriceError);
    expect(world.state.txs).toEqual([]);
    expect(world.state.nativeAh).toBe(ASK + KEEP); // nothing spent
    expect(state).toMatchObject({ attempts: 0, xcmSubmitted: false });

    api.apis.AssetConversionApi.quote_price_tokens_for_exact_tokens = quoteAtFlatPrice;
    world.state.priceBps = 10_000n;
    const retry = await drive(world, 1, state);
    expect(retry.steps).toEqual(["swap"]);
    expect(state.xcmSubmitted).toBe(true);
  });
});

describe("a burner held to the pool's quote", () => {
  // A withdrawal's key sent home whole: its target is one claim unit, which bounds nothing, so the
  // exchange is held to a share of the quote for what it converts instead.
  const TOKEN_TARGET = 10_000n;
  const heldTo = (quoteFloorPct: number) =>
    ({ settleAmount: TOKEN_TARGET, quoteFloorPct }) satisfies Partial<TickOnceInput>;

  it("is the target, or the share of the quote when that is more", () => {
    expect(exchangeFloor(BUY, 10_000_000n, 2)).toBe(9_800_000n);
    expect(exchangeFloor(BUY, 5_000_000n, 2)).toBe(BUY);
    // Nothing that is not a share below the whole: the target alone.
    for (const pct of [Number.NaN, -1, 100]) expect(exchangeFloor(BUY, 10_000_000n, pct)).toBe(BUY);
  });

  it("converts everything, with the floor that share below the quote for the spend", async () => {
    const world = scriptedWorld();
    world.state.nativeAh = FUND;
    const run = await drive(world, 1, freshTickState(), POOL, undefined, heldTo(2));
    expect(run.steps).toEqual(["swap"]);
    const exchange = exchangeOf(world.state.txs[0]!.args);
    const spend = FUND - OVERHEAD;
    expect(exchange.give.value[0]!.fun.value).toBe(spend);
    const quoted = (spend * BUY) / QUOTED;
    expect(exchange.want[0]!.fun.value).toBe((quoted * 9_800n) / 10_000n);
  });

  it("lets a move past that share fail at inclusion, and counts it toward the hold", async () => {
    const held = scriptedWorld({ priceAtSubmitBps: 10_300n });
    held.state.nativeAh = FUND;
    const state = freshTickState();
    await expect(drive(held, 1, state, POOL, undefined, heldTo(2))).rejects.toThrow(/NoDeal/);
    // Rolled back whole: only the dispatch fee left the burner.
    expect(held.state.nativeAh).toBe(FUND - DISPATCH);
    expect(state.rejections).toBe(1);
  });

  it("never holds a surplus whose floor the slippage share alone raised", async () => {
    const world = scriptedWorld({ priceAtSubmitBps: 10_300n });
    world.state.nativeAh = FUND;
    const state = freshTickState();
    for (let n = 0; n < MAX_PROGRAM_REJECTIONS + 1; n += 1) {
      const tick = drive(world, 1, state);
      await expect(tick).rejects.toThrow(/ExchangeAsset failed with NoDeal/);
      await expect(tick).rejects.not.toBeInstanceOf(FundingHeldError);
      world.state.priceBps = 10_000n;
    }
    expect(state.rejections).toBe(0);

    // The pool holds still: the next tick converts everything.
    world.state.priceAtSubmitBps = undefined;
    expect((await drive(world, 1, state)).steps).toEqual(["swap"]);
  });

  it("spares a surplus the stable tier's second exchange only", async () => {
    const second = scriptedStableWorld({ priceAtSubmitBps: 10_300n });
    second.state.stableAh = 2n * STABLE_DEPOSIT;
    const state = freshTickState();
    for (let n = 0; n < MAX_PROGRAM_REJECTIONS + 1; n += 1) {
      await expect(drive(second, 1, state, STABLE_ROUTE, STABLE_DEPOSIT)).rejects.toThrow(
        /ExchangeAsset #2 failed with NoDeal/,
      );
      second.state.priceBps = 10_000n;
    }
    expect(state.rejections).toBe(0);

    const first = scriptedStableWorld({ stableAtSubmitBps: 10_600n });
    first.state.stableAh = 2n * STABLE_DEPOSIT;
    for (let n = 1; n < MAX_PROGRAM_REJECTIONS; n += 1) {
      await expect(drive(first, 1, state, STABLE_ROUTE, STABLE_DEPOSIT)).rejects.toThrow(
        /ExchangeAsset #1 failed with NoDeal/,
      );
      expect(state.rejections).toBe(n);
      first.state.stableBps = 10_000n;
    }
    await expect(drive(first, 1, state, STABLE_ROUTE, STABLE_DEPOSIT)).rejects.toBeInstanceOf(
      FundingHeldError,
    );
  });
});

describe("estimateDestinationFeeCash", () => {
  const pool = { native: NATIVE_LOC as never, underlying: UNDERLYING_LOC as never };
  // The underlying as People keys it: the pool's local X2 behind Asset Hub's parachain junction.
  const onPeople = {
    parents: 1,
    interior: {
      type: "X3",
      value: [{ type: "Parachain", value: 1500 }, ...UNDERLYING_LOC.interior.value],
    },
  };
  const deposited = (who: string, amount: bigint) => ({
    type: "Assets",
    value: { type: "Deposited", value: { asset_id: onPeople, who, amount } },
  });
  const peopleApiDryRunning = (calls: { origin?: unknown; program?: unknown }, events: unknown[]) =>
    ({
      apis: {
        DryRunApi: {
          dry_run_xcm: async (origin: unknown, program: unknown) => {
            calls.origin = origin;
            calls.program = program;
            return {
              success: true,
              value: {
                execution_result: { type: "Complete", value: { used: {} } },
                emitted_events: events,
              },
            };
          },
        },
      },
    }) as never;

  it("dry-runs the forwarded program on People as Asset Hub and reads the fee the beneficiary loses, a tenth on top", async () => {
    const calls: { origin?: unknown; program?: unknown } = {};
    // Two teleports of BUY reach People; 43 goes to the fee receiver, the rest to the beneficiary.
    // 43 is what People charges today at every amount; the estimate carries 48.
    const events = [
      deposited(AccountId(42).dec(BENEFICIARY), 2n * BUY - 43n),
      deposited(AccountId(42).dec(new Uint8Array(32).fill(9)), 43n),
    ];
    const fee = await estimateDestinationFeeCash({
      peopleApi: peopleApiDryRunning(calls, events),
      pool,
      assetHubParaId: 1500,
      beneficiaryHex: BENEFICIARY_HEX,
      amount: BUY,
      transfer: "teleport",
    });
    expect(fee).toBe(48n);
    expect(calls.origin).toEqual({
      type: "V5",
      value: { parents: 1, interior: { type: "X1", value: { type: "Parachain", value: 1500 } } },
    });
    const program = calls.program as { value: Array<{ type: string; value?: unknown }> };
    expect(program.value.map((i) => i.type)).toEqual([
      "ReceiveTeleportedAsset",
      "PayFees",
      "ReceiveTeleportedAsset",
      "ClearOrigin",
      "SetHints",
      "RefundSurplus",
      "DepositAsset",
      "SetTopic",
    ]);
    expect((program.value[0]!.value as Array<{ id: unknown }>)[0]!.id).toEqual(onPeople);
  });

  it("keeps an underlying already keyed from the relay as it is", async () => {
    const calls: { origin?: unknown; program?: unknown } = {};
    const relayKeyed = {
      parents: 1,
      interior: { type: "X1", value: { type: "Parachain", value: 2000 } },
    };
    await estimateDestinationFeeCash({
      peopleApi: peopleApiDryRunning(calls, [deposited(AccountId(42).dec(BENEFICIARY), 2n * BUY)]),
      pool: { native: NATIVE_LOC as never, underlying: relayKeyed as never },
      assetHubParaId: 1500,
      beneficiaryHex: BENEFICIARY_HEX,
      amount: BUY,
      transfer: "teleport",
    });
    const program = calls.program as { value: Array<{ type: string; value?: unknown }> };
    expect((program.value[0]!.value as Array<{ id: unknown }>)[0]!.id).toEqual(relayKeyed);
  });

  it("throws when the program does not complete on People or nothing reaches the beneficiary", async () => {
    const failing = {
      apis: {
        DryRunApi: {
          dry_run_xcm: async () => ({
            success: true,
            value: {
              execution_result: {
                type: "Incomplete",
                value: { used: {}, error: { index: 1, error: { type: "TooExpensive" } } },
              },
              emitted_events: [],
            },
          }),
        },
      },
    } as never;
    const common = {
      pool,
      assetHubParaId: 1500,
      beneficiaryHex: BENEFICIARY_HEX,
      amount: BUY,
      transfer: "teleport" as const,
    };
    await expect(estimateDestinationFeeCash({ peopleApi: failing, ...common })).rejects.toThrow(
      /fails on People with TooExpensive/,
    );
    const strangerOnly = peopleApiDryRunning({}, [
      deposited(AccountId(42).dec(new Uint8Array(32).fill(9)), 43n),
    ]);
    await expect(
      estimateDestinationFeeCash({ peopleApi: strangerOnly, ...common }),
    ).rejects.toThrow(/nothing reached the beneficiary/);
  });
});

describe("destinationEarmark", () => {
  it("is the sized over-buy, or 1% of the target when that is more, and never zero", () => {
    expect(destinationEarmark(BUY, BUFFER)).toBe(BUFFER); // 1% of 5.1 is 0.051 < 0.1
    expect(destinationEarmark(50_000_000n, BUFFER)).toBe(500_000n); // 1% of 50 is 0.5 > 0.1
    expect(destinationEarmark(0n, 0n)).toBe(1n);
  });
});

describe("describeDispatchError", () => {
  const execArgs = {
    message: {
      value: [
        { type: "WithdrawAsset" },
        { type: "PayFees" },
        { type: "ExchangeAsset" },
        { type: "InitiateTransfer" },
      ],
    },
  };
  const incomplete = (index: number, error: string) => ({
    type: "Module",
    value: {
      type: "PolkadotXcm",
      value: {
        type: "LocalExecutionIncompleteWithError",
        value: { index, error: { type: error } },
      },
    },
  });

  it("names the instruction an incomplete execution stopped at", () => {
    expect(describeDispatchError(incomplete(2, "NoDeal"), execArgs)).toBe(
      "ExchangeAsset failed with NoDeal",
    );
    expect(describeDispatchError(incomplete(0, "FailedToTransactAsset"), execArgs)).toBe(
      "WithdrawAsset failed with FailedToTransactAsset",
    );
    // an index the submitted message does not have, or no message to look it up in
    expect(describeDispatchError(incomplete(9, "Barrier"), execArgs)).toBe(
      "instruction #9 failed with Barrier",
    );
    expect(describeDispatchError(incomplete(1, "TooExpensive"))).toBe(
      "instruction #1 failed with TooExpensive",
    );
  });

  it("numbers an instruction the message carries twice, so the second exchange reads apart", () => {
    const twoHops = {
      message: {
        value: [
          { type: "WithdrawAsset" },
          { type: "PayFees" },
          { type: "ExchangeAsset" },
          { type: "ExchangeAsset" },
          { type: "InitiateTransfer" },
        ],
      },
    };
    expect(describeDispatchError(incomplete(2, "NoDeal"), twoHops)).toBe(
      "ExchangeAsset #1 failed with NoDeal",
    );
    expect(describeDispatchError(incomplete(3, "NoDeal"), twoHops)).toBe(
      "ExchangeAsset #2 failed with NoDeal",
    );
    expect(describeDispatchError(incomplete(4, "FeesNotMet"), twoHops)).toBe(
      "InitiateTransfer failed with FeesNotMet",
    );
  });

  it("falls back to the pallet and variant, the bare kind, or a placeholder", () => {
    expect(
      describeDispatchError({
        type: "Module",
        value: { type: "PolkadotXcm", value: { type: "Filtered" } },
      }),
    ).toBe("PolkadotXcm.Filtered");
    expect(describeDispatchError({ type: "BadOrigin" })).toBe("BadOrigin");
    expect(describeDispatchError(undefined)).toBe("dispatch error unavailable");
    expect(describeDispatchError({ value: 3 })).toBe("unrecognised dispatch error");
  });
});

describe("createManualRail", () => {
  it("quotes the target in the token's units, rounded up to two decimals, and hands out the ephemeral itself", async () => {
    const rail = createManualRail({ now: () => 1_000, depositExpiryMs: 500 });
    const quote = await rail.getQuote({
      sourceId: "dot-assethub",
      target: { amount: 5_001_001n, decimals: 6 }, // 5.001001 at 6-dec -> 50_010_010_000 at 10-dec
    });
    expect(quote.source.amount).toBe(50_100_000_000n);
    expect(quote.source.formatted).toBe("5.01");

    const channel = await rail.requestDepositAddress({
      quote,
      destAddress: "5EphemeralOnAssetHub",
    });
    expect(channel.deposit).toMatchObject({ amount: 50_100_000_000n, formatted: "5.01" });
    expect(channel.deposit.address).toBe("5EphemeralOnAssetHub");
    expect(channel.deposit.expiresAt).toBe(1_500);
    expect((await rail.getStatus("manual")).status).toBe("waiting");
    expect(rail.sources()[0]?.sourceId).toBe("dot-assethub");
  });

  it("built for a stable, quotes and names the deposit in it, under the token's own source", async () => {
    const rail = createManualRail({ token: TOKENS.USDT });
    const quote = await rail.getQuote({
      sourceId: "usdt-assethub",
      target: { amount: 5_000_000n, decimals: 6 },
    });
    expect(quote.source).toEqual({
      amount: 5_000_000n,
      formatted: "5.00",
      assetSymbol: "USDT",
      decimals: 6,
    });
    expect(rail.sources()[0]?.asset).toBe("USDT");
    expect(rail.sources()[0]?.sourceId).toBe("usdt-assethub");
    expect(createManualRail({ token: TOKENS.USDC }).sources()[0]?.sourceId).toBe("usdc-assethub");
  });
});
