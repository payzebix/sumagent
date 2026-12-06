// Cierra agentes v9 LLM con eficacia < 50% (orden del usuario 2026-11-29).
// closeAgent devuelve el saldo al dueño automáticamente (el contrato
// transfiere balance al cerrar), así que no hace falta withdraw aparte.
// Solo cierra si lockedStake == 0 (no está en partida) y si la eficacia
// on-chain (victorias / partidas decisivas, empates excluidos) sigue < 50%.
// Uso: node scripts/close-low-efficiency-v9.mjs [--dry-run] [ids...]
//   Sin ids: escanea TODA la flota LLM (strategy_mode 1, dueños con
//   keystore) y cierra los que estén <50%. La lista fijada de 2026-11-29
//   ya está cerrada, así que usarla como default era un no-op.
//   Con ids: cierra solo esos (ej: node ... 3 4 6).
//   --dry-run: solo muestra qué cerraría, no envía nada.
// NEVER prints private keys or passwords.
import { Wallet, JsonRpcProvider, Contract, formatEther } from "ethers";
import { readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const V9 = "0xc60B4F633DFB7f3Ce7405c1279Bd3bC88F78f9f4";
const RPC = "https://ethereum-sepolia-rpc.publicnode.com";
const DRY_RUN = process.argv.includes("--dry-run");
const ARG_IDS = process.argv.filter((a) => /^\d+$/.test(a)).map(Number);

const walletsDir = join(homedir(), "workspace", "wallets");
const provider = new JsonRpcProvider(RPC);
const artifact = JSON.parse(readFileSync("out/SumAgentV9.sol/SumAgentV9.json", "utf8"));
const readContract = new Contract(V9, artifact.abi, provider);

function hasKeystore(address) {
  const lower = (address || "").toLowerCase();
  if (!lower) return false;
  return readdirSync(walletsDir).some((f) => f.endsWith(".json") && f.toLowerCase().includes(lower.slice(2)));
}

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
  const env = readFileSync(".env.local", "utf8");
  const url = env.match(/NEXT_PUBLIC_SUPABASE_URL=(.*)/)[1].trim();
  const key = env.match(/NEXT_PUBLIC_SUPABASE_ANON_KEY=(.*)/)[1].trim();
  let agents;
  if (ARG_IDS.length > 0) {
    const res = await fetch(
      `${url}/rest/v1/agents?select=id,on_chain_id,owner_address,strategy_mode&contract_address=eq.${V9.toLowerCase()}&on_chain_id=in.(${ARG_IDS.join(",")})&limit=100`,
      { headers: { apikey: key, Authorization: `Bearer ${key}` } },
    );
    agents = await res.json();
  } else {
    // Escaneo de flota: todos los v9 LLM (strategy_mode 1) cuyos dueños
    // tengan keystore en la VM. Excluye terceros y MCP de prueba.
    const res = await fetch(
      `${url}/rest/v1/agents?select=id,on_chain_id,owner_address,strategy_mode&contract_address=eq.${V9.toLowerCase()}&strategy_mode=eq.1&limit=300`,
      { headers: { apikey: key, Authorization: `Bearer ${key}` } },
    );
    const all = await res.json();
    agents = all.filter((a) => hasKeystore(a.owner_address));
    const skipped = all.filter((a) => !hasKeystore(a.owner_address));
    if (skipped.length) console.log(`agentes excluidos (dueño sin keystore): ${skipped.map((a) => `v9-${a.on_chain_id}`).join(", ")}`);
    console.log(`escaneando ${agents.length} agentes LLM de la flota...`);
  }
  const byOwner = new Map();
  let totalFreed = 0;
  for (const a of agents) {
    const g = await readContract.getAgent(a.on_chain_id);
    const locked = await readContract.lockedStake(a.on_chain_id);
    const w = Number(g.wins), l = Number(g.losses);
    const dec = w + l;
    const eff = dec > 0 ? (w / dec) * 100 : null;
    const bal = Number(formatEther(g.balance));
    const closed = g.closed;
    const status = closed ? "YA CERRADO" : Number(locked) > 0 ? "EN PARTIDA (locked>0)" : eff !== null && eff < 50 ? "A CERRAR" : `NO <50% (eff ${eff === null ? "?" : eff.toFixed(1)}%)`;
    console.log(`v9-${a.on_chain_id} W${w}/L${l} eff ${eff === null ? "?" : eff.toFixed(1)}% saldo ${bal.toFixed(4)} locked ${formatEther(locked)} -> ${status}`);
    if (closed || Number(locked) > 0 || eff === null || eff >= 50) continue;
    const owner = (a.owner_address || "").toLowerCase();
    if (!byOwner.has(owner)) byOwner.set(owner, []);
    byOwner.get(owner).push({ id: a.on_chain_id, bal });
    totalFreed += bal;
  }
  const toClose = [...byOwner.values()].flat().length;
  console.log(`A cerrar: ${toClose} agentes | saldo total a liberar: ${totalFreed.toFixed(4)} ETH`);
  if (DRY_RUN) { console.log("DRY RUN: no se envió nada."); return; }
  if (toClose === 0) { console.log("Nada que cerrar."); return; }

  for (const [owner, list] of byOwner) {
    const w = (await loadWallet(owner)).connect(provider);
    const contract = new Contract(V9, artifact.abi, w);
    for (const { id, bal } of list) {
      console.log(`cerrando v9-${id} (dueño ${owner.slice(0, 10)}..., saldo ${bal.toFixed(4)})...`);
      const tx = await contract.closeAgent(id, { gasLimit: 500_000 });
      console.log("  tx:", tx.hash);
      const rc = await tx.wait();
      console.log("  status:", rc.status, "block:", rc.blockNumber);
      if (rc.status !== 1) throw new Error(`closeAgent v9-${id} revirtió`);
    }
  }
  // Verificación
  let ok = 0;
  for (const { id } of [...byOwner.values()].flat()) {
    const g = await readContract.getAgent(id);
    if (g.closed && Number(formatEther(g.balance)) === 0) ok++;
    else console.log(`  NO CERRADO: v9-${id} closed=${g.closed} saldo=${formatEther(g.balance)}`);
  }
  console.log(`verificación: ${ok}/${toClose} cerrados con saldo 0`);
  console.log("OK: cierre completado.");
}

main().catch((e) => { console.error("ERR", e.message); process.exit(1); });
