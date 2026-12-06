// Despliega SumAgent v9 en Sepolia desde la wallet deployer.
// v9: parametros ajustables por owner (creacion, apuesta, tope diario,
// max agentes/dia, fee, timeouts, bono referido) + pausa nuevas jugadas +
// fix freeBalance (devuelve el saldo libre real) + transferir agente +
// crear/recargar en lote + allowlist + torneo + referido. Escrow +
// auditoría post-partida, fee 0.5% (50 BPS), apuesta 0.001 ETH,
// 5 agentes/dia. Sin argumentos de constructor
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

const artifact = JSON.parse(readFileSync("out/SumAgentV9.sol/SumAgentV9.json", "utf8"));
const factory = new ContractFactory(artifact.abi, artifact.bytecode, wallet);
// RPC laggy: gasLimit explícito y espera de confirmación abajo.
// NOTA 2026-11-17: este nodo Sepolia cobra el almacenamiento del código
// de creación MUCHO más caro que el EVM estándar (forge estima 3.57M,
// pero el nodo exige ~25.38M y con 4M la creación revierte con
// "contract creation code storage out of gas"). Límite 60M: v9 es ~1.76x el bytecode de v8 (28190 vs 16010 bytes), asi que el coste estimado es ~44M; 60M sobra frente
// a los ~25.38M estimados y está muy por debajo del block limit (200M).
// El gas es casi gratis aquí (base fee ~15 wei), así que el coste es
// despreciable; el gas no usado no se paga.
const contract = await factory.deploy({ gasLimit: 60_000_000 });
console.log("tx deploy:", contract.deploymentTransaction().hash);
await contract.waitForDeployment();
const address = await contract.getAddress();
const receipt = await provider.getTransactionReceipt(contract.deploymentTransaction().hash);
console.log(JSON.stringify({ address, tx: contract.deploymentTransaction().hash, block: receipt.blockNumber, status: receipt.status, gasUsed: receipt.gasUsed.toString() }));
