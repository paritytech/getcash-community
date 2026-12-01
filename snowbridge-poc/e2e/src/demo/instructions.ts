import { chain } from "../chains";
import { ASSET_HUB_WS, ETHEREUM_RPC } from "../config";
import { MAX_OUTSTANDING, erc20 } from "../harness";
import { DEMO_USER_NAME, WALLET_ETH, WALLET_FILE, WALLET_TEST } from "./config";
import type { DemoWallet } from "./wallet";

const appsLink = (rpc: string, page: string) => `https://polkadot.js.org/apps/?rpc=${rpc}#/${page}`;

// The Docker entrypoint names the copy on the host in GC_DEMO_WALLET; the path in the container means nothing to the presenter.
export function presenterInstructions(wallet: DemoWallet): string {
  const walletFile = process.env.GC_DEMO_WALLET ?? WALLET_FILE;
  const cap = wallet.perDepositCapTest;
  return `
== the demo is ready
  wallet file     ${walletFile} (mode 0600; holds the owner's private key, a local dev key)
  account         ${wallet.ownerAddress} (kept across runs)
  ${DEMO_USER_NAME} on Asset Hub  ${wallet.daveSs58}
  deposit address ${wallet.depositAddress}

  MetaMask
    1. Add a network: RPC URL ${ETHEREUM_RPC}, chain ID ${chain.id} (MetaMask files it under Sepolia as an extra RPC), currency ETH.
    2. Import an account with the private key from the wallet file ("privateKey"); it holds ${erc20(WALLET_TEST)} TEST and ${erc20(WALLET_ETH)} ETH.
       Already imported in an earlier run: Settings > Advanced > Clear activity tab data, or MetaMask keeps the old chain's nonce and the send stays pending.
    3. Import the token ${wallet.tokenAddress} (TEST, 18 decimals).
    4. Send TEST to the deposit address ${wallet.depositAddress}:
         up to ${cap} TEST, the per-deposit fronting cap: ${DEMO_USER_NAME} is paid within seconds, the message settles about two minutes later;
         more than ${cap} TEST (for example ${Number(cap) * 2}): not fronted, ${DEMO_USER_NAME} is paid on delivery.
       At most ${erc20(MAX_OUTSTANDING)} TEST is fronted and not yet settled at a time; a deposit beyond that is paid on delivery. Transfers made
       before one trigger count as one deposit.
       The local miner includes only transactions with a priority fee of at least 0.001 gwei: if one stays pending, use Speed up or set the fee by hand.

  polkadot.js Apps (Asset Hub ${ASSET_HUB_WS})
    accounts   ${appsLink(ASSET_HUB_WS, "accounts")}   (${DEMO_USER_NAME} is listed by name)
    events     ${appsLink(ASSET_HUB_WS, "explorer")}   (the events of each block, where the pool's payout to ${DEMO_USER_NAME} appears)

  Without MetaMask, one at a time, from snowbridge-poc (in Docker: docker exec <container> ...)
    pnpm --dir e2e run demo:send <amount>    send TEST from the demo wallet to the deposit address
    pnpm --dir e2e run demo:stranger         a stranger's own Gateway message, which our relayer must skip

== timeline (Ctrl-C ends the demo)`;
}
