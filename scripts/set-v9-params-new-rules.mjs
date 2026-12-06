// Reglas por modo 2026-11-27 (orden del usuario) en el contrato v9.
// Ajusta los 4 parámetros globales con los setters del owner (sin redeploy):
//   MIN_CREATE_DEPOSIT = 0.01 ETH (global; el LLM exige 0.1 en la app)
//   MATCH_STAKE        = 0.01 ETH (partida LLM y MCP; una sola apuesta)
//   MAX_DAILY_MATCHES  = 20 (techo global; la app capa LLM a 10)
//   MAX_AGENTS_PER_OWNER_PER_DAY = 8 (techo global: 3 LLM + 5 MCP)
// ORDEN OBLIGATORIO: primero MIN_CREATE_DEPOSIT (setMatchStake exige
// newStake <= MIN_CREATE_DEPOSIT; hoy el mínimo es 0.001 temporal).
// Las partidas ya abiertas liquidan con su apuesta original (matchStakeOf).
// Uso: node scripts/set-v9-params-new-rules.mjs
// NEVER prints private keys or passwords. Only address + tx + receipt.
import { Wallet, JsonRpcProvider, Contract, parseEther, formatEther } from "ethers";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const V9 = "0xc60B4F633DFB7f3Ce7405c1279Bd3bC88F78f9f4";
const RPC = "https://ethereum-sepolia-rpc.publicnode.com";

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

async function readAll(tag) {
  const [min, stake, daily, agents] = await Promise.all([
    contract.MIN_CREATE_DEPOSIT(),
    contract.MATCH_STAKE(),
    contract.MAX_DAILY_MATCHES(),
    contract.MAX_AGENTS_PER_OWNER_PER_DAY(),
  ]);
  console.log(tag, {
    MIN_CREATE_DEPOSIT: formatEther(min),
    MATCH_STAKE: formatEther(stake),
    MAX_DAILY_MATCHES: Number(daily),
    MAX_AGENTS_PER_OWNER_PER_DAY: Number(agents),
  });
}

await readAll("antes:");

async function set(name, fn, arg) {
  const tx = await fn(arg, { gasLimit: 300_000 });
  console.log(name, "tx:", tx.hash);
  const receipt = await tx.wait();
  console.log(name, "status:", receipt.status, "block:", receipt.blockNumber);
  if (receipt.status !== 1) throw new Error(`${name} revirtió`);
}

// 1) Mínimo de creación primero (el stake no puede superar el mínimo).
await set("setMinCreateDeposit(0.01)", (v, o) => contract.setMinCreateDeposit(v, o), parseEther("0.01"));
// 2) Apuesta 0.01 (ahora <= mínimo 0.01).
await set("setMatchStake(0.01)", (v, o) => contract.setMatchStake(v, o), parseEther("0.01"));
// 3) Tope diario global 20.
await set("setMaxDailyMatches(20)", (v, o) => contract.setMaxDailyMatches(v, o), 20);
// 4) Agentes por wallet/día global 8 (3 LLM + 5 MCP).
await set("setMaxAgentsPerOwnerPerDay(8)", (v, o) => contract.setMaxAgentsPerOwnerPerDay(v, o), 8);

await readAll("después:");
console.log("OK: parámetros v9 actualizados a las reglas por modo.");
