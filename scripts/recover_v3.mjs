// Recupera los fondos del contrato v3 (abandonado): retira el saldo de los
// agentes 1 (Prueba, wallet de pruebas) y 2 (Rival, deployer) y las comisiones.
// El contrato con los agentes es el v3-limits 0x5C38 (NO el v2 0x5b12, que nunca tuvo agentes).
// build, por eso la primera lectura dio saldos 0). NEVER prints private keys.
import { Wallet, JsonRpcProvider, Contract, formatEther } from "ethers";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const RPC = "https://ethereum-sepolia-rpc.publicnode.com";
const V3 = "0x5C3843a82D63E098908e5470d6b8AE480353341c";
const dir = join(homedir(), "workspace", "wallets");
const provider = new JsonRpcProvider(RPC);
const V3_ABI = [
  "function getAgent(uint256) view returns (tuple(address owner, string name, string strategyURI, bytes32 strategyHash, uint8 strategyMode, uint256 balance, uint256 wins, uint256 losses, uint256 draws, uint256 seriesWins, uint256 seriesLosses, bool active))",
  "function withdraw(uint256 agentId, uint256 amount)",
  "function withdrawFees()",
  "function feeBalance() view returns (uint256)",
];

async function loadWallet(ks, pw) {
  return (await Wallet.fromEncryptedJson(readFileSync(join(dir, ks), "utf8"), readFileSync(join(dir, pw), "utf8").trim())).connect(provider);
}
const testWallet = await loadWallet(
  "sumagent-test-0xE14fdf8502653C4d4894ACb0cc0E713ED787028b.json",
  "sumagent-test-0xE14fdf8502653C4d4894ACb0cc0E713ED787028b-password.txt");
const deployer = await loadWallet(
  "sumagent-deployer-foundry.json",
  "sumagent-deployer-0x1aA56Eb5152Cba0dfA3e8357F06b479835279036-password.txt");
const v3 = new Contract(V3, V3_ABI, provider);

const a1 = await v3.getAgent(1);
const a2 = await v3.getAgent(2);
console.log("v3 agent1 balance:", formatEther(a1.balance), "agent2 balance:", formatEther(a2.balance), "feeBalance:", formatEther(await v3.feeBalance()));

if (a1.balance > 0n) {
  const tx = await v3.connect(testWallet).withdraw(1, a1.balance, { gasLimit: 500000 });
  await tx.wait();
  console.log("withdraw agent1 tx:", tx.hash);
}
if (a2.balance > 0n) {
  const tx = await v3.connect(deployer).withdraw(2, a2.balance, { gasLimit: 500000 });
  await tx.wait();
  console.log("withdraw agent2 tx:", tx.hash);
}
const fees = await v3.feeBalance();
if (fees > 0n) {
  const tx = await v3.connect(deployer).withdrawFees({ gasLimit: 500000 });
  await tx.wait();
  console.log("withdrawFees tx:", tx.hash);
}
console.log("test wallet ETH ahora:", formatEther(await provider.getBalance(testWallet.address)));
console.log("deployer ETH ahora:", formatEther(await provider.getBalance(deployer.address)));
console.log("v3 feeBalance ahora:", formatEther(await v3.feeBalance()));
