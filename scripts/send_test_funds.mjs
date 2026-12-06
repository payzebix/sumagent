// Sends 0.06 ETH Sepolia from the Sumagent deployer wallet to the test wallet.
// NEVER prints private keys or passwords. Only the tx hash + balances.
import { Wallet, JsonRpcProvider, parseEther, formatEther } from "ethers";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const dir = join(homedir(), "workspace", "wallets");
const DEPLOYER = "0x1aA56Eb5152Cba0dfA3e8357F06b479835279036";
const TEST = "0xE14fdf8502653C4d4894ACb0cc0E713ED787028b";
const RPC = "https://ethereum-sepolia-rpc.publicnode.com";

const provider = new JsonRpcProvider(RPC);
const keystore = readFileSync(join(dir, "sumagent-deployer-foundry.json"), "utf8");
const password = readFileSync(
  join(dir, "sumagent-deployer-0x1aA56Eb5152Cba0dfA3e8357F06b479835279036-password.txt"),
  "utf8",
).trim();

const wallet = (await Wallet.fromEncryptedJson(keystore, password)).connect(provider);
console.log("from:", wallet.address);
if (wallet.address.toLowerCase() !== DEPLOYER.toLowerCase()) {
  throw new Error("keystore no corresponde al deployer");
}
const before = await provider.getBalance(DEPLOYER);
console.log("deployer antes:", formatEther(before), "ETH");
if (before < parseEther("0.061")) throw new Error("saldo insuficiente para 0.06 + gas");

const tx = await wallet.sendTransaction({ to: TEST, value: parseEther("0.06") });
console.log("tx:", tx.hash);
const receipt = await tx.wait();
console.log("bloque:", receipt.blockNumber, "status:", receipt.status);
console.log("deployer despues:", formatEther(await provider.getBalance(DEPLOYER)), "ETH");
console.log("test wallet:", formatEther(await provider.getBalance(TEST)), "ETH");
