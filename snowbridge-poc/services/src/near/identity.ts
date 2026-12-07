import { keccak256, toBytes } from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";

// Same scheme as `deriveUser`, under its own label so the refund key never doubles as the forwarder's owner key.
const REFUND_DOMAIN = "getcash-poc/near-refund/";

export type RefundAccount = {
  key: PrivateKeyAccount;
  // The lowercase address is already an account inside NEAR Intents (an implicit account, no registration). A refund with
  // `refundType: INTENTS` lands there with no fee and no gas on a foreign chain; moving it on takes an ERC-191 signature by
  // this key, which never leaves the device. Not built in this POC.
  intentsAccount: string;
};

export function deriveRefundAccount(seed: string): RefundAccount {
  const key = privateKeyToAccount(keccak256(toBytes(REFUND_DOMAIN + seed)));
  return { key, intentsAccount: key.address.toLowerCase() };
}
