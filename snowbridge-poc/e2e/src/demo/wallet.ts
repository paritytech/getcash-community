import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { formatUnits, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { loadForwarderCreationCode } from "../../../services/src/common/artifacts";
import { predictDepositAddress } from "../../../services/src/user";
import { publicClient, tokenAbi } from "../chains";
import type { E2eDeployment } from "../deployment";
import { fundAccount, same } from "../harness";
import { PER_DEPOSIT_CAP, WALLET_ETH, WALLET_FILE, WALLET_TEST } from "./config";

// What the presenter imports into MetaMask and what the backup commands send from; local dev chain only.
export type DemoWallet = {
  privateKey: Hex;
  ownerAddress: Address;
  depositAddress: Address;
  tokenAddress: Address;
  factory: Address;
  daveSs58: string;
  daveAccount: Hex;
  perDepositCapTest: string;
};

export function readWallet(): DemoWallet {
  if (!existsSync(WALLET_FILE)) throw new Error(`${WALLET_FILE} is missing; start the demo first`);
  return JSON.parse(readFileSync(WALLET_FILE, "utf8")) as DemoWallet;
}

// Renamed into place, so whoever copies the file never sees half of it.
function writeWallet(wallet: DemoWallet): void {
  mkdirSync(dirname(WALLET_FILE), { recursive: true });
  const temp = `${WALLET_FILE}.new`;
  writeFileSync(temp, `${JSON.stringify(wallet, null, 2)}\n`, { mode: 0o600 });
  chmodSync(temp, 0o600);
  renameSync(temp, WALLET_FILE);
}

function existingFor(dep: E2eDeployment, daveAccount: Hex): DemoWallet | undefined {
  if (!existsSync(WALLET_FILE)) return undefined;
  const wallet = readWallet();
  return same(wallet.factory, dep.factory) && same(wallet.tokenAddress, dep.token) && same(wallet.daveAccount, daveAccount) ? wallet : undefined;
}

// Tops the account up to `testTarget` TEST and WALLET_ETH, whichever is short.
export async function topUp(token: Address, owner: Address, testTarget: bigint = WALLET_TEST): Promise<void> {
  const [held, ether] = await Promise.all([
    publicClient.readContract({ address: token, abi: tokenAbi, functionName: "balanceOf", args: [owner] }),
    publicClient.getBalance({ address: owner }),
  ]);
  const missingTest = held < testTarget ? testTarget - held : 0n;
  const missingEth = ether < WALLET_ETH / 2n ? WALLET_ETH - ether : 0n;
  if (missingTest > 0n || missingEth > 0n) await fundAccount(token, owner, missingTest, missingEth);
}

function previousKey(): Hex | undefined {
  if (!existsSync(WALLET_FILE)) return undefined;
  const key = readWallet().privateKey;
  return /^0x[0-9a-fA-F]{64}$/.test(key) ? key : undefined;
}

function freshWallet(dep: E2eDeployment, dave: { ss58: string; account: Hex }, privateKey: Hex = generatePrivateKey()): DemoWallet {
  const ownerAddress = privateKeyToAccount(privateKey).address;
  const depositAddress = predictDepositAddress({ factory: dep.factory, account: dave.account, owner: ownerAddress, creationCode: loadForwarderCreationCode() });
  return { privateKey, ownerAddress, depositAddress, tokenAddress: dep.token, factory: dep.factory, daveSs58: dave.ss58, daveAccount: dave.account, perDepositCapTest: formatUnits(PER_DEPOSIT_CAP, 18) };
}

// A new deployment keeps the owner's key, so MetaMask imports the account once.
export async function prepareWallet(dep: E2eDeployment, dave: { ss58: string; account: Hex }): Promise<DemoWallet> {
  const wallet = existingFor(dep, dave.account) ?? freshWallet(dep, dave, previousKey());
  await topUp(dep.token, wallet.ownerAddress);
  writeWallet(wallet);
  return wallet;
}
