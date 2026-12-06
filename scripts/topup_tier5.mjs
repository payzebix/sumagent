// Sube los agentes 1 y 2 a saldo 0.10 ETH (tier 5 partidas/día) para
// poder terminar la serie E2E hoy. Fondea la wallet de pruebas con 0.07 ETH
// desde el deployer y hace topUp(1) 0.06 + topUp(2) 0.06.
// NEVER prints private keys or passwords.
import { Wallet, JsonRpcProvider, Contract, parseEther, formatEther } from "ethers";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const RPC = "https://ethereum-sepolia-rpc.publicnode.com";
const CONTRACT = "0x5C3843a82D63E098908e5470d6b8AE480353341c";
const dir = join(homedir(), "workspace", "wallets");
const provider = new JsonRpcProvider(RPC);
const artifact = JSON.parse(readFileSync("out/SumAgent.sol/SumAgent.json", "utf8"));

async function loadWallet(ks, pw) {
  return (await Wallet.fromEncryptedJson(readFileSync(join(dir, ks), "utf8"), readFileSync(join(dir, pw), "utf8").trim())).connect(provider);
}
const testWallet = await loadWallet(
  "sumagent-test-0xE14fdf8502653C4d4894ACb0cc0E713ED787028b.json",
  "sumagent-test-0xE14fdf8502653C4d4894ACb0cc0E713ED787028b-password.txt");
const deployer = await loadWallet(
  "sumagent-deployer-foundry.json",
  "sumagent-deployer-0x1aA56Eb5152Cba0dfA3e8357F06b479835279036-password.txt");
const contract = new Contract(CONTRACT, artifact.abi, provider);

let tx = await deployer.sendTransaction({ to: testWallet.address, value: parseEther("0.07"), gasLimit: 100000 });
await tx.wait();
console.log("funded test wallet, tx:", tx.hash, "saldo test:", formatEther(await provider.getBalance(testWallet.address)));

tx = await contract.connect(testWallet).topUp(1, { value: parseEther("0.06"), gasLimit: 500000 });
await tx.wait();
console.log("topUp agent1 ok, balance:", formatEther((await contract.getAgent(1)).balance), "limit:", Number(await contract.dailyMatchLimit(1)));

tx = await contract.connect(deployer).topUp(2, { value: parseEther("0.06"), gasLimit: 500000 });
await tx.wait();
console.log("topUp agent2 ok, balance:", formatEther((await contract.getAgent(2)).balance), "limit:", Number(await contract.dailyMatchLimit(2)));
