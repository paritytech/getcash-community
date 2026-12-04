import {
  createPublicClient,
  encodeFunctionData,
  erc20Abi,
  http,
  keccak256,
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { resolveChain } from "../../common/chain";
import type { TokenInfo } from "../api";

// The local ERC-20 that stands in for a 1Click destination asset, with its own decimals (the local stack's TEST token has 18,
// USDC has 6), so amounts are rescaled on the way out.
export type LocalToken = { token: Address; decimals: number };

export type Sent = { hash: Hex; amount: bigint };
export type Landing = "pending" | "mined" | "reverted";

// Sending and landing are separate, so a payout that waits for a block stays PROCESSING instead of being given up while it can
// still land: on a slow or stalled chain it would otherwise be reported FAILED and paid anyway.
export type Payout = {
  send(destination: TokenInfo, recipient: Address, amount: bigint): Promise<Sent>;
  check(hash: Hex): Promise<Landing>;
};

// The local stack's miner includes only transactions that tip at least 0.001 gwei; twice that leaves room.
const MIN_TIP = 2_000_000n;

// NEAR's treasuries pay out with a plain ERC-20 transfer from an EOA
// (https://docs.near-intents.org/security-compliance/treasury-addresses), and so does this: no call into the recipient, which
// therefore needs no code yet. Sends go one at a time, so concurrent swaps never race for the treasury's nonce. The fee cap
// is twice the base fee plus the tip, so a rising base fee does not leave the transfer stuck in the pool.
export class EvmPayout implements Payout {
  private queue: Promise<unknown> = Promise.resolve();

  private constructor(
    private readonly publicClient: PublicClient,
    private readonly chainId: number,
    private readonly treasury: PrivateKeyAccount,
    private readonly routes: Record<string, LocalToken>,
  ) {}

  static async create(rpcUrl: string, treasuryKey: Hex, routes: Record<string, LocalToken>): Promise<EvmPayout> {
    const chain = await resolveChain(rpcUrl);
    return new EvmPayout(createPublicClient({ chain, transport: http(rpcUrl), pollingInterval: 250 }), chain.id, privateKeyToAccount(treasuryKey), routes);
  }

  get address(): Address {
    return this.treasury.address;
  }

  send(destination: TokenInfo, recipient: Address, amount: bigint): Promise<Sent> {
    const next = this.queue.then(() => this.transfer(destination, recipient, amount));
    this.queue = next.catch(() => undefined);
    return next;
  }

  async check(hash: Hex): Promise<Landing> {
    try {
      const receipt = await this.publicClient.getTransactionReceipt({ hash });
      return receipt.status === "success" ? "mined" : "reverted";
    } catch (error) {
      if (error instanceof TransactionReceiptNotFoundError) return "pending";
      throw error;
    }
  }

  private async transfer(destination: TokenInfo, recipient: Address, amount: bigint): Promise<Sent> {
    const route = this.routes[destination.assetId];
    if (!route) throw new Error(`no local token stands in for ${destination.assetId}`);
    const local = rescale(amount, destination.decimals, route.decimals);
    const data = encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [recipient, local] });
    const sender = this.treasury.address;
    const [block, suggested, nonce, gas] = await Promise.all([
      this.publicClient.getBlock(),
      this.publicClient.estimateMaxPriorityFeePerGas().catch(() => 0n),
      this.publicClient.getTransactionCount({ address: sender, blockTag: "pending" }),
      // Reverts, and so sends nothing, when the treasury cannot pay.
      this.publicClient.estimateGas({ account: sender, to: route.token, data }),
    ]);
    const tip = suggested > MIN_TIP ? suggested : MIN_TIP;
    // Signed first, so the hash is known before the node answers. A send whose answer is lost (a timeout, then "already known"
    // on the retry) may still have gone out; if the node knows the transaction, it is the payout, not a failure.
    const signed = await this.treasury.signTransaction({
      type: "eip1559",
      chainId: this.chainId,
      nonce,
      gas,
      to: route.token,
      data,
      maxPriorityFeePerGas: tip,
      maxFeePerGas: (block.baseFeePerGas ?? 0n) * 2n + tip,
    });
    const hash = keccak256(signed);
    try {
      await this.publicClient.sendRawTransaction({ serializedTransaction: signed });
    } catch (error) {
      if (!(await this.known(hash))) throw error;
    }
    return { hash, amount: local };
  }

  private async known(hash: Hex): Promise<boolean> {
    try {
      await this.publicClient.getTransaction({ hash });
      return true;
    } catch (error) {
      if (error instanceof TransactionNotFoundError) return false;
      throw error;
    }
  }
}

export function rescale(amount: bigint, fromDecimals: number, toDecimals: number): bigint {
  if (toDecimals >= fromDecimals) return amount * 10n ** BigInt(toDecimals - fromDecimals);
  return amount / 10n ** BigInt(fromDecimals - toDecimals);
}
