import "../quietPolkadot";
import { connect } from "../../../assethub/src/chain";
import { ASSET_HUB_WS } from "../config";
import { readDeployment } from "../deployment";
import { ONE } from "../harness";
import { sendDirectGatewayMessage } from "../directMessage";

// A stranger calls the Gateway directly; the demo timeline shows the relayer skipping the message's nonce.
async function main(): Promise<void> {
  const dep = readDeployment();
  const api = await connect(ASSET_HUB_WS);
  try {
    const { user, tx, accepted } = await sendDirectGatewayMessage(dep, api, `demo-stranger-${Date.now()}`, 5n * ONE);
    console.log(`stranger ${user.owner.address} sent a Gateway message directly: nonce ${accepted.nonce}, tx ${tx}; our relayer should skip it`);
  } finally {
    await api.disconnect();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
