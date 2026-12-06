// Envía 0.03 ETH Sepolia desde el deployer a cada una de las 4 wallets
// nuevas (sumagent-player-*). NEVER prints private keys or passwords.
import { Wallet, JsonRpcProvider, parseEther, formatEther } from "ethers";
import { readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const RPC = "https://ethereum-sepolia-rpc.publicnode.com";
const dir = join(homedir(), "workspace", "wallets");
const provider = new JsonRpcProvider(RPC);

const deployer = (await Wallet.fromEncryptedJson(
  readFileSync(join(dir, "sumagent-deployer-foundry.json"), "utf8"),
  readFileSync(join(dir, "sumagent-deployer-0x1aA56Eb5152Cba0dfA3e8357F06b479835279036-password.txt"), "utf8").trim(),
)).connect(provider);

console.log("deployer saldo antes:", formatEther(await provider.getBalance(deployer.address)));
const files = readdirSync(dir).filter((f) => f.startsWith("sumagent-player-") && f.endsWith(".json")).sort();
for (const f of files) {
  const ks = JSON.parse(readFileSync(join(dir, f), "utf8"));
  const address = "0x" + ks.address;
  const bal = await provider.getBalance(address);
  if (bal >= parseEther("0.03")) {
    console.log(address, "ya tiene", formatEther(bal), "ETH, se salta");
    continue;
  }
  const tx = await deployer.sendTransaction({ to: address, value: parseEther("0.03") });
  const rc = await tx.wait();
  console.log(address, "-> 0.03 ETH, tx:", tx.hash, "bloque:", rc.blockNumber, "status:", rc.status);
  if (rc.status !== 1) throw new Error("transferencia fallo para " + address);
}
console.log("deployer saldo despues:", formatEther(await provider.getBalance(deployer.address)));
