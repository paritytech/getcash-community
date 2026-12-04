import type { Logger } from "../../src/common/log";
import { ETHEREUM_USDC } from "../../src/near/assets";
import { EvmPayout } from "../../src/near/sim/payout";
import { mintTo, type Stack, type Wallet } from "./stack";

export const silent: Logger = { info: () => {}, warn: () => {}, error: () => {} };

// A 1Click treasury on the local chain: a new wallet holding `fund` of the stack's token, which stands in for USDC on Ethereum
// (6 decimals, as on mainnet), and the simulator's payout from it.
export async function localTreasury(stack: Stack, fund: bigint): Promise<{ treasury: Wallet; payout: EvmPayout }> {
  const treasury = await stack.newWallet();
  if (fund > 0n) await mintTo(stack, stack.token, treasury.account.address, fund);
  const payout = await EvmPayout.create(stack.rpcUrl, treasury.key, { [ETHEREUM_USDC]: { token: stack.token, decimals: 6 } });
  return { treasury, payout };
}
