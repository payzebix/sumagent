// Despliega SumAgent v8 en Sepolia desde la wallet deployer.
// v8: escrow + auditoría post-partida, fee 0.5% (FEE_BPS 50), apuesta 0.001 ETH, 5 agentes/dia,
// freeBalance saturado a 0. Sin argumentos de constructor
// (owner = feeRecipient = auditor = deployer).
// NEVER prints private keys or passwords. Only address + tx + block.
import { Wallet, JsonRpcProvider, ContractFactory, formatEther } from "ethers";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const dir = join(homedir(), "workspace", "wallets");
const RPC = "https://ethereum-sepolia-rpc.publicnode.com";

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
console.log("deployer:", wallet.address, "saldo:", formatEther(await provider.getBalance(wallet.address)), "ETH");

const artifact = JSON.parse(readFileSync("out/SumAgentV8.sol/SumAgentV8.json", "utf8"));
const factory = new ContractFactory(artifact.abi, artifact.bytecode, wallet);
// RPC laggy: gasLimit explícito y espera de confirmación abajo.
// NOTA 2026-11-17: este nodo Sepolia cobra el almacenamiento del código
// de creación MUCHO más caro que el EVM estándar (forge estima 3.57M,
// pero el nodo exige ~25.38M y con 4M la creación revierte con
// "contract creation code storage out of gas"). Límite 30M: sobra frente
// a los ~25.38M estimados y está muy por debajo del block limit (200M).
// El gas es casi gratis aquí (base fee ~15 wei), así que el coste es
// despreciable; el gas no usado no se paga.
const contract = await factory.deploy({ gasLimit: 30_000_000 });
console.log("tx deploy:", contract.deploymentTransaction().hash);
await contract.waitForDeployment();
const address = await contract.getAddress();
const receipt = await provider.getTransactionReceipt(contract.deploymentTransaction().hash);
console.log(JSON.stringify({ address, tx: contract.deploymentTransaction().hash, block: receipt.blockNumber, status: receipt.status, gasUsed: receipt.gasUsed.toString() }));
