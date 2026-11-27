import "../quietPolkadot";
import { formatUnits, parseUnits } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { connect, sendTokens } from "../../../services/src/user";
import { ETHEREUM_RPC } from "../config";
import { readDeployment } from "../deployment";
import { readWallet, topUp } from "./wallet";

// Backup for MetaMask: the demo wallet sends TEST to its deposit address.
async function main(): Promise<void> {
  const text = process.argv[2];
  if (!text || !/^\d+(\.\d+)?$/.test(text)) throw new Error("usage: demo:send <amount in TEST>, for example demo:send 100");
  const amount = parseUnits(text, 18);
  const wallet = readWallet();
  await topUp(readDeployment().token, wallet.ownerAddress, amount);

  const connection = await connect(ETHEREUM_RPC, privateKeyToAccount(wallet.privateKey) as never);
  const tx = await sendTokens(connection, wallet.tokenAddress, wallet.depositAddress, amount);
  console.log(`sent ${formatUnits(amount, 18)} TEST to ${wallet.depositAddress} (tx ${tx}); the demo's timeline follows it`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
