// The parts of the 1Click API (NEAR Intents) the NEAR leg uses: tokens, quote, status, deposit submit, and the signed intents
// that move an Intents balance. Field names follow the OpenAPI spec 0.1.10 (https://1click.chaindefuser.com/docs/v0/openapi.yaml)
// and what the live API returns.

export const ONE_CLICK_URL = "https://1click.chaindefuser.com";

export type SwapType = "EXACT_INPUT" | "EXACT_OUTPUT" | "FLEX_INPUT";
export type RefundType = "ORIGIN_CHAIN" | "INTENTS";
// ORIGIN_CHAIN: the user sends to an address on the origin chain. INTENTS: the deposit address is an Intents account, funded by a
// transfer intent signed by the account that holds the balance.
export type DepositType = "ORIGIN_CHAIN" | "INTENTS";
export type SwapStatus = "PENDING_DEPOSIT" | "KNOWN_DEPOSIT_TX" | "INCOMPLETE_DEPOSIT" | "PROCESSING" | "SUCCESS" | "REFUNDED" | "FAILED";

// Only these end a swap. INCOMPLETE_DEPOSIT still becomes REFUNDED (or SUCCESS when topped up) at the requested deadline, and an
// address nobody paid stays PENDING_DEPOSIT for good: 1Click has no EXPIRED status.
export const FINAL_STATUSES: ReadonlySet<SwapStatus> = new Set(["SUCCESS", "REFUNDED", "FAILED"]);

// A live quote's deposit address closes this long after the requested deadline, in every live quote observed; it is not
// documented.
export const ADDRESS_OPEN_MS = 72 * 3_600_000;

export type TokenInfo = {
  assetId: string;
  decimals: number;
  blockchain: string;
  symbol: string;
  price?: number;
  priceUpdatedAt?: string;
  contractAddress?: string;
};

export type QuoteRequest = {
  dry: boolean;
  swapType: SwapType;
  // Basis points; on EXACT_OUTPUT it pads the input, on FLEX_INPUT it bounds both sides.
  slippageTolerance: number;
  originAsset: string;
  depositType: DepositType;
  destinationAsset: string;
  // Base units, as an integer string.
  amount: string;
  refundTo: string;
  refundType: RefundType;
  recipient: string;
  recipientType: "DESTINATION_CHAIN";
  // When refunds of a short deposit start. Required; the server keeps the address open 72 hours past it.
  deadline: string;
  referral?: string;
  quoteWaitingTimeMs?: number;
};

export type Quote = {
  // Absent on dry quotes, as are `deadline` and `timeWhenInactive`.
  depositAddress?: string;
  depositMemo?: string;
  amountIn: string;
  amountInFormatted: string;
  amountInUsd?: string;
  minAmountIn: string;
  amountOut: string;
  amountOutFormatted: string;
  amountOutUsd?: string;
  minAmountOut: string;
  deadline?: string;
  timeWhenInactive?: string;
  // Seconds from the deposit's confirmation on the origin chain.
  timeEstimate: number;
  // Origin units, taken from a refund to the origin chain; 0 for a refund into an Intents account.
  refundFee?: string;
  // Destination units, already taken out of amountOut.
  withdrawFee?: string;
};

export type QuoteResponse = {
  correlationId: string;
  timestamp: string;
  // Keep it: it is 1Click's signature over the quote, the evidence in a dispute.
  signature: string;
  // The request with the server's defaults filled in; this is what the deposit address executes.
  quoteRequest: QuoteRequest & Record<string, unknown>;
  quote: Quote;
};

export type TxRef = { hash: string; explorerUrl: string };

export type SwapDetails = {
  intentHashes: string[];
  nearTxHashes: string[];
  amountIn?: string;
  amountInFormatted?: string;
  amountOut?: string;
  amountOutFormatted?: string;
  slippage?: number;
  originChainTxHashes: TxRef[];
  destinationChainTxHashes: TxRef[];
  refundedAmount?: string;
  refundedAmountFormatted?: string;
  refundReason?: string;
  refundFee?: string;
  depositedAmount?: string;
  depositedAmountFormatted?: string;
  withdrawFee?: string;
};

export type StatusResponse = {
  correlationId: string;
  quoteResponse: QuoteResponse;
  status: SwapStatus;
  updatedAt: string;
  swapDetails: SwapDetails;
};

// A signed intent as intents.near takes it. `payload` is the JSON text that was signed, unchanged; `signature` is `secp256k1:` and
// base58 of r || s || v.
export type SignedIntent = { standard: "erc191"; payload: string; signature: string };

export type GeneratedIntent = { intent: { standard: "erc191"; payload: string }; correlationId: string };

export type SubmittedIntent = { intentHash: string; correlationId: string };

export class OneClickError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly correlationId?: string,
  ) {
    super(message);
  }
}

export type ClientOptions = {
  baseUrl?: string;
  // Partner key from the NEAR Intents Partner Portal: lower fees, and the terms forbid exposing it, so it belongs on a backend.
  // Sent as `X-API-Key`, the scheme the spec recommends.
  apiKey?: string;
  timeoutMs?: number;
};

export class OneClickClient {
  readonly baseUrl: string;

  constructor(private readonly options: ClientOptions = {}) {
    this.baseUrl = options.baseUrl ?? ONE_CLICK_URL;
  }

  tokens(): Promise<TokenInfo[]> {
    return this.call("GET", "/v0/tokens");
  }

  // Live quotes come back as 201, not the 200 the spec lists.
  quote(request: QuoteRequest): Promise<QuoteResponse> {
    return this.call("POST", "/v0/quote", request);
  }

  status(depositAddress: string, depositMemo?: string): Promise<StatusResponse> {
    const query = new URLSearchParams({ depositAddress });
    if (depositMemo) query.set("depositMemo", depositMemo);
    return this.call("GET", `/v0/status?${query}`);
  }

  // Optional hint that a deposit was sent; it moves PENDING_DEPOSIT to KNOWN_DEPOSIT_TX before the indexer sees the transfer.
  submitDeposit(txHash: string, depositAddress: string): Promise<StatusResponse> {
    return this.call("POST", "/v0/deposit/submit", { txHash, depositAddress });
  }

  // For a quote with `depositType: INTENTS`: the intent that pays its deposit address from `signerId`'s Intents balance, for that
  // account's key to sign unchanged. The spec lists partner authentication; the live API also answers without a key.
  generateIntent(depositAddress: string, signerId: string): Promise<GeneratedIntent> {
    return this.call("POST", "/v0/generate-intent", { type: "swap_transfer", standard: "erc191", signerId, depositAddress });
  }

  // 1Click simulates the signed intent on intents.near first and refuses it ("Signed intent simulation failed") when the signature
  // or the balance does not hold.
  submitIntent(signedData: SignedIntent): Promise<SubmittedIntent> {
    return this.call("POST", "/v0/submit-intent", { type: "swap_transfer", signedData });
  }

  private async call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = { accept: "application/json" };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (this.options.apiKey) headers["x-api-key"] = this.options.apiKey;
    const response = await fetch(new URL(path, this.baseUrl), {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(this.options.timeoutMs ?? 15_000),
    });
    const text = await response.text();
    const json = parseJson(text);
    if (!response.ok) {
      const error = (json ?? {}) as { message?: unknown; correlationId?: unknown };
      const message = typeof error.message === "string" ? error.message : `HTTP ${response.status}`;
      throw new OneClickError(response.status, message, typeof error.correlationId === "string" ? error.correlationId : undefined);
    }
    if (json === undefined) throw new OneClickError(response.status, "response is not JSON");
    return json as T;
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
