// Asigna un relayer como operador a los 3 agentes MCP nuevos (v9-82/83/84)
// para que la flota los juegue como LLM (orden del usuario 2026-11-30).
// Round-robin R1N/R2/R3 igual que create-daily-llm.mjs (nextId % 3).
// El deployer es el dueño y firma setAgentOperator (owner-only).
// NEVER prints private keys or passwords.
import { Wallet, JsonRpcProvider, Contract, formatEther } from "ethers";
import { readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const V9 = "0xc60B4F633DFB7f3Ce7405c1279Bd3bC88F78f9f4";
const RPC = "https://ethereum-sepolia-rpc.publicnode.com";
const DEPLOYER = "0x1aA56Eb5152Cba0dfA3e8357F06b479835279036";
const OPERATORS = [
  "0x6E60AB8bf651F6278Cc6eC6B029f5e4FdEa605Cd", // R1N
  "0x5741F166D1063cD8d9E1f27efC2d8EbB26B6ad76", // R2
  "0x6D273278d2e97590737231dD1B39BDD2eee548B3", // R3
];
const LABELS = ["R1N", "R2", "R3"];
const IDS = [82, 83, 84];

const walletsDir = join(homedir(), "workspace", "wallets");
const provider = new JsonRpcProvider(RPC);
const artifact = JSON.parse(readFileSync("out/SumAgentV9.sol/SumAgentV9.json", "utf8"));

function loadWallet(address) {
  const lower = address.toLowerCase();
  const files = readdirSync(walletsDir).filter((f) => f.endsWith(".json") && f.toLowerCase().includes(lower.slice(2)));
  if (!files.length) throw new Error(`sin keystore para ${address}`);
  const keystore = readFileSync(join(walletsDir, files[0]), "utf8");
  const passFile = files[0].replace(/\.json$/, "-password.txt");
  const password = readFileSync(join(walletsDir, passFile), "utf8").trim();
  return Wallet.fromEncryptedJson(keystore, password);
}

async function main() {
  const deployer = (await loadWallet(DEPLOYER)).connect(provider);
  const c = new Contract(V9, artifact.abi, deployer);
  const read = new Contract(V9, artifact.abi, provider);
  for (const id of IDS) {
    const opAddr = OPERATORS[id % 3];
    const label = LABELS[id % 3];
    const before = await read.agentOperator(id);
    console.log(`v9-${id} operador actual: ${before}`);
    if (before.toLowerCase() === opAddr.toLowerCase()) {
      console.log(`  ya es ${label}, salto.`);
      continue;
    }
    console.log(`  asignando ${label} (${opAddr.slice(0, 10)}) a v9-${id}...`);
    const tx = await c.setAgentOperator(id, opAddr, { gasLimit: 300_000 });
    console.log("  tx:", tx.hash);
    const rc = await tx.wait();
    console.log("  status:", rc.status, "block:", rc.blockNumber);
    if (rc.status !== 1) throw new Error(`setAgentOperator v9-${id} revirtió`);
    const after = await read.agentOperator(id);
    console.log(`  operador ahora: ${after} ${after.toLowerCase() === opAddr.toLowerCase() ? "OK" : "MISMATCH"}`);
  }
  console.log("OK: los 3 MCP ahora los opera un relayer.");
}

main().catch((e) => { console.error("ERR", e.message); process.exit(1); });
