import { encodeAbiParameters, parseAbi, type Hex } from "viem";
import { accountLocation } from "../../assethub/src/location";
import { signedOriginNetwork } from "../../assethub/src/network";
import { depositAll, encodeVersionedXcm } from "../../assethub/src/xcm";
import { connect as connectEthereum, deriveUser, type User } from "../../services/src/user";
import { publicClient, tokenAbi } from "./chains";
import { ETHEREUM_RPC } from "./config";
import type { E2eDeployment } from "./deployment";
import { acceptedIn, type Accepted } from "./gateway";
import { fundAccount } from "./harness";
import type { Api } from "./substrate";

const gatewayAbi = parseAbi(["function v2_sendMessage(bytes xcm, bytes[] assets, bytes claimer, uint128 executionFee, uint128 relayerFee) payable"]);

export type DirectMessage = { user: User; tx: Hex; blockNumber: bigint; accepted: Accepted };

// An account of its own calls the Gateway directly with `amount` TEST, so the message's origin is that account and not our router.
export async function sendDirectGatewayMessage(dep: E2eDeployment, api: Api, seed: string, amount: bigint): Promise<DirectMessage> {
  const user = deriveUser(seed);
  await fundAccount(dep.token, user.owner.address, amount);
  const connection = await connectEthereum(ETHEREUM_RPC, user.owner);
  const approved = await connection.walletClient.writeContract({ address: dep.token, abi: tokenAbi, functionName: "approve", args: [dep.gateway, amount] } as never);
  await publicClient.waitForTransactionReceipt({ hash: approved });

  const xcm = encodeVersionedXcm(api, [depositAll(user.assetHubAccount)]);
  const claimer = api.createType("StagingXcmV5Location", accountLocation(user.assetHubAccount, await signedOriginNetwork(api))).toHex();
  const asset = encodeAbiParameters([{ type: "uint8" }, { type: "address" }, { type: "uint128" }], [0, dep.token, amount]);
  const executionFee = BigInt(dep.executionFeeWei);
  const tx = await connection.walletClient.writeContract({ address: dep.gateway, abi: gatewayAbi, functionName: "v2_sendMessage", args: [xcm, [asset], claimer, executionFee, 0n], value: executionFee });
  const receipt = await publicClient.waitForTransactionReceipt({ hash: tx });
  return { user, tx, blockNumber: receipt.blockNumber, accepted: acceptedIn(receipt, dep.gateway) };
}
