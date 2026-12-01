Short version: Snowbridge takes 16+ min to get money from Ethereum to Polkadot. We pay the user in seconds out of a pool, and the pool gets repaid when the bridge delivers.

Step by step:
1. Every user gets their own deposit address on Ethereum (forwarder). It's a small contract tied to their Asset Hub account, and it can only forward to that account (or refund the owner).
2. The user sends USDC to the forwarder from any wallet or exchange.
3. Our trigger service sees the deposit and pushes it into Snowbridge, paying the bridge fees in ETH. The message carries the tokens plus an instruction to settle with our pool on Asset Hub.
4. Our payout service waits until the deposit has 2 (configurable) Ethereum blocks on top of it, then pays the user from the pool on Asset Hub, minus a small fee.
5. Snowbridge waits for Ethereum finality (~13 min), then relays the message to Asset Hub. Our relayer only delivers our own messages, so we never pay to bridge for strangers.
6. On Asset Hub the tokens arrive and the pool settles: whoever paid the user gets the money back. If nobody paid upfront (amount over the cap, pool empty), the user is paid at this point instead.

Fees: 0.1% to whoever fronts the money (capped at 1% in the contract), plus a fixed bridge fee to us.

The risk: if Ethereum reorgs between step 4 and 5, the deposit can disappear after we already paid. That's the pool's loss, so it's capped per deposit and in total.
Mitigation: step 4 waits more than 2 blocks.

The demo runs all of this on local chains in one Docker container, where a deposit settles in ~2 min.
