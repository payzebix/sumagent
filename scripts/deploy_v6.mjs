// Despliega SumAgent v6 en Sepolia desde la wallet deployer.
// v6: claimTimeout corregido (gana el rival del jugador en turno) +
// pausa de emergencia owner-only. Sin argumentos de constructor.
// NEVER prints private keys or passwords. Only address + tx + block.
import { Wallet, JsonRpcProvider, ContractFactory, formatEther } from "ethers";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const dir = join(homedir(), "workspace", "wallets");
const RPC = "https://ethereum-sepolia-rpc.publicnode.com";

const provider = new JsonRpcProvider(RPC);
const keystore = readFileSync(join(dir, "sumagent-deployer-foundry.json"), "utf8");
const password = readFileSync(
  join(dir, "sumagent-deployer-0x1aA56Eb5152Cba0dfA3e8357F06b479835279036-password.txt"),
  "utf8",
).trim();
const wallet = (await Wallet.fromEncryptedJson(keystore, password)).connect(provider);
console.log("deployer:", wallet.address, "saldo:", formatEther(await provider.getBalance(wallet.address)), "ETH");

const artifact = JSON.parse(readFileSync("out/SumAgent.sol/SumAgent.json", "utf8"));
const factory = new ContractFactory(artifact.abi, artifact.bytecode, wallet);
const contract = await factory.deploy();
console.log("tx deploy:", contract.deploymentTransaction().hash);
await contract.waitForDeployment();
const address = await contract.getAddress();
const receipt = await provider.getTransactionReceipt(contract.deploymentTransaction().hash);
console.log(JSON.stringify({ address, tx: contract.deploymentTransaction().hash, block: receipt.blockNumber, status: receipt.status, gasUsed: receipt.gasUsed.toString() }));
