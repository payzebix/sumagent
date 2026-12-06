// Recarga de la flota v9 a un saldo libre uniforme (orden del usuario
// 2026-11-27 "recarga a todos").
//
// El deployer solo posee 4 de los 67 agentes: los otros 63 pertenecen a
// 21 wallets (0x8C8b7781 + 20 batch-3). topUpBatch exige que quien firma
// sea el dueño de cada agente, así que el flujo es:
//   1) el deployer envía a cada wallet dueña el ETH exacto que necesitan
//      sus agentes para llegar al objetivo,
//   2) cada wallet dueña llama topUpBatch con sus agentes y montos.
// Objetivo: 0.055 ETH libre por agente (5 partidas/día a 0.01) — el máximo
// uniforme que cabe en el saldo del deployer (3.1784 ETH): total ~3.11 ETH.
// Los 2 agentes MCP de prueba (v9-68/69) NO se recargan: son de sus wallets
// de prueba, no de la flota.
//
// Uso: node scripts/topup-fleet-v9.mjs [--dry-run]
//   --dry-run: solo imprime el plan (dueños, montos, totales), no envía nada.
// Sin flag: ejecuta (fondeo + topUpBatch por dueño) y verifica al final.
// NEVER prints private keys or passwords. Only addresses + tx + receipt.
import { Wallet, JsonRpcProvider, Contract, parseEther, formatEther } from "ethers";
import { readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const V9 = "0xc60B4F633DFB7f3Ce7405c1279Bd3bC88F78f9f4";
const RPC = "https://ethereum-sepolia-rpc.publicnode.com";
const TARGET = parseEther("0.055");
const DRY_RUN = process.argv.includes("--dry-run");

const walletsDir = join(homedir(), "workspace", "wallets");
const provider = new JsonRpcProvider(RPC);
const artifact = JSON.parse(readFileSync("out/SumAgentV9.sol/SumAgentV9.json", "utf8"));
const readContract = new Contract(V9, artifact.abi, provider);

function loadWallet(address) {
  const lower = address.toLowerCase();
  const files = readdirSync(walletsDir).filter(
    (f) => f.endsWith(".json") && f.toLowerCase().includes(lower.slice(2)),
  );
  if (files.length === 0) throw new Error(`sin keystore para ${address}`);
  const keystore = readFileSync(join(walletsDir, files[0]), "utf8");
  const passFile = files[0].replace(/\.json$/, "-password.txt");
  const password = readFileSync(join(walletsDir, passFile), "utf8").trim();
  return Wallet.fromEncryptedJson(keystore, password);
}

async function main() {
  // Agentes v9 de la flota (todos menos 68/69, los de prueba MCP).
  const env = readFileSync(".env.local", "utf8");
  const url = env.match(/NEXT_PUBLIC_SUPABASE_URL=(.*)/)[1].trim();
  const key = env.match(/NEXT_PUBLIC_SUPABASE_ANON_KEY=(.*)/)[1].trim();
  const res = await fetch(
    `${url}/rest/v1/agents?select=id,on_chain_id,owner_address&contract_address=eq.${V9.toLowerCase()}&order=on_chain_id.asc&limit=200`,
    { headers: { apikey: key, Authorization: `Bearer ${key}` } },
  );
  const agents = (await res.json()).filter((a) => a.on_chain_id !== 68 && a.on_chain_id !== 69);
  console.log(`flota: ${agents.length} agentes`);

  // Saldo libre on-chain por agente y monto a recargar hasta TARGET.
  const byOwner = new Map(); // ownerLower -> { agentIds, amounts, total }
  let grandTotal = 0n;
  for (const a of agents) {
    const g = await readContract.getAgent(a.on_chain_id);
    const free = g.balance;
    const need = free >= TARGET ? 0n : TARGET - free;
    if (need === 0n) continue;
    const owner = (a.owner_address || "").toLowerCase();
    if (!byOwner.has(owner)) byOwner.set(owner, { agentIds: [], amounts: [], total: 0n });
    const entry = byOwner.get(owner);
    entry.agentIds.push(a.on_chain_id);
    entry.amounts.push(need);
    entry.total += need;
    grandTotal += need;
  }
  console.log(`agentes a recargar: ${[...byOwner.values()].reduce((s, e) => s + e.agentIds.length, 0)}`);
  console.log(`dueños: ${byOwner.size}`);
  console.log(`TOTAL a recargar: ${formatEther(grandTotal)} ETH (objetivo ${formatEther(TARGET)} libre c/u)`);

  const deployer = await loadWallet("0x1aA56Eb5152Cba0dfA3e8357F06b479835279036");
  const deployerWallet = deployer.connect(provider);
  console.log("deployer:", deployerWallet.address, "ETH:", formatEther(await provider.getBalance(deployerWallet.address)));

  for (const [owner, entry] of byOwner) {
    console.log(`  ${owner}: ${entry.agentIds.length} agentes, ${formatEther(entry.total)} ETH`);
  }

  if (DRY_RUN) {
    console.log("DRY RUN: no se envió nada.");
    return;
  }

  // Fase 1: el deployer fondea a cada wallet dueña (excepto a sí mismo).
  for (const [owner, entry] of byOwner) {
    if (owner === deployerWallet.address.toLowerCase()) continue;
    console.log(`fondeando ${owner} con ${formatEther(entry.total)} ETH...`);
    const tx = await deployerWallet.sendTransaction({ to: owner, value: entry.total, gasLimit: 100_000 });
    console.log("  tx:", tx.hash);
    const rc = await tx.wait();
    console.log("  status:", rc.status, "block:", rc.blockNumber);
    if (rc.status !== 1) throw new Error(`fondeo a ${owner} revirtió`);
  }

  // Fase 2: cada wallet dueña recarga a sus agentes con topUpBatch.
  for (const [owner, entry] of byOwner) {
    const w = owner === deployerWallet.address.toLowerCase()
      ? deployerWallet
      : (await loadWallet(owner)).connect(provider);
    const contract = new Contract(V9, artifact.abi, w);
    const value = entry.amounts.reduce((s, a) => s + a, 0n);
    console.log(`topUpBatch ${owner}: ${entry.agentIds.length} agentes, ${formatEther(value)} ETH...`);
    const tx = await contract.topUpBatch(entry.agentIds, entry.amounts, { value, gasLimit: 500_000 });
    console.log("  tx:", tx.hash);
    const rc = await tx.wait();
    console.log("  status:", rc.status, "block:", rc.blockNumber);
    if (rc.status !== 1) throw new Error(`topUpBatch de ${owner} revirtió`);
  }

  // Verificación: saldo libre de cada agente recargado.
  let ok = 0, short = 0;
  for (const a of agents) {
    const g = await readContract.getAgent(a.on_chain_id);
    if (g.balance >= TARGET) ok++;
    else { short++; console.log(`  CORTO: agent-v9-${a.on_chain_id} libre ${formatEther(g.balance)}`); }
  }
  console.log(`verificación: ${ok}/${agents.length} agentes en >= ${formatEther(TARGET)} libre; cortos: ${short}`);
  console.log("deployer ETH restante:", formatEther(await provider.getBalance(deployerWallet.address)));
  console.log("OK: flota recargada.");
}

main().catch((e) => { console.error("ERR", e.message); process.exit(1); });
