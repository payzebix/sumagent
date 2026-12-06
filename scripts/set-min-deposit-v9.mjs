// Baja temporal del depósito mínimo de creación en v9 (0.01 -> 0.001 ETH)
// para migrar la flota v8 (agentes con saldo libre 0.008-0.009995, por debajo
// del mínimo de creación). Después de la migración se restaura a 0.01.
// Uso: node scripts/set-min-deposit-v9.mjs [valorEth]
// NEVER prints private keys or passwords. Only address + tx + receipt.
import { Wallet, JsonRpcProvider, Contract, parseEther } from "ethers";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const V9 = "0xc60B4F633DFB7f3Ce7405c1279Bd3bC88F78f9f4";
const RPC = "https://ethereum-sepolia-rpc.publicnode.com";
const valueEth = process.argv[2] || "0.001";

const dir = join(homedir(), "workspace", "wallets");
const provider = new JsonRpcProvider(RPC);
const keystore = readFileSync(
  join(dir, "sumagent-deployer-0x1aA56Eb5152Cba0dfA3e8357F06b479835279036.json"),
  "utf8",
);
const password = readFileSync(
  join(dir, "sumagent-deployer-0x1aA56Eb5152Cba0dfA3e8357F06b479835279036-password.txt"),
  "utf8",
).trim();
const wallet = (await Wallet.fromEncryptedJson(keystore, password)).connect(provider);
console.log("owner:", wallet.address);

const artifact = JSON.parse(readFileSync("out/SumAgentV9.sol/SumAgentV9.json", "utf8"));
const contract = new Contract(V9, artifact.abi, wallet);
const before = await contract.MIN_CREATE_DEPOSIT();
console.log("MIN_CREATE_DEPOSIT antes:", before.toString(), "wei");
const tx = await contract.setMinCreateDeposit(parseEther(valueEth), { gasLimit: 300_000 });
console.log("tx:", tx.hash);
const receipt = await tx.wait();
console.log("status:", receipt.status, "block:", receipt.blockNumber);
const after = await contract.MIN_CREATE_DEPOSIT();
console.log("MIN_CREATE_DEPOSIT ahora:", after.toString(), "wei");
