// Fondea el deployer con N ETH desde las wallets dueñas de la flota que tengan
// sobrante (saldo > reserva de gas 0.004 ETH). Se usa antes de crear los agentes
// diarios (3 LLM = 0.3 + 3 MCP = 0.03 + operador 0.008 + gas).
// El ETH proviene de los saldos liberados al cerrar agentes <50%.
// Uso: node scripts/fund-deployer.mjs <cantidadETH> [--dry-run]
//   Ej: node scripts/fund-deployer.mjs 0.35
// NEVER prints private keys or passwords.
import { Wallet, JsonRpcProvider, parseEther, formatEther } from "ethers";
import { readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const AMOUNT = parseEther(process.argv[2] || "0.35");
const DRY_RUN = process.argv.includes("--dry-run");
const V9 = "0xc60B4F633DFB7f3Ce7405c1279Bd3bC88F78f9f4";
const RPC = "https://ethereum-sepolia-rpc.publicnode.com";
const DEPLOYER = "0x1aA56Eb5152Cba0dfA3e8357F06b479835279036";
const GAS_RESERVE = parseEther("0.004");

const walletsDir = join(homedir(), "workspace", "wallets");
const provider = new JsonRpcProvider(RPC);

function hasKeystore(address) {
  const lower = address.toLowerCase();
  return readdirSync(walletsDir).some((f) => f.endsWith(".json") && f.toLowerCase().includes(lower.slice(2)));
}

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
  const env = readFileSync(".env.local", "utf8");
  const url = env.match(/NEXT_PUBLIC_SUPABASE_URL=(.*)/)[1].trim();
  const key = env.match(/NEXT_PUBLIC_SUPABASE_ANON_KEY=(.*)/)[1].trim();
  const depBal = await provider.getBalance(DEPLOYER);
  console.log(`deployer ETH: ${formatEther(depBal)} | objetivo: ${formatEther(AMOUNT)}`);
  if (depBal >= AMOUNT) { console.log("El deployer ya tiene suficiente. Nada que fondear."); return; }
  const need = AMOUNT - depBal;
  console.log(`falta fondear: ${formatEther(need)} ETH`);
  const res = await fetch(`${url}/rest/v1/agents?select=owner_address&contract_address=eq.${V9.toLowerCase()}&limit=300`, { headers: { apikey: key, Authorization: `Bearer ${key}` } });
  const rows = await res.json();
  const allOwners = [...new Set(rows.map((a) => (a.owner_address || "").toLowerCase()))].filter((o) => o && o !== DEPLOYER.toLowerCase());
  // Solo donantes con keystore real en la VM (flota). Sin este filtro, un
  // tercero (p. ej. 0x656f9fc584, 4.61 ETH) queda primero por sobrante y
  // loadWallet aborta toda la rutina ("sin keystore").
  const owners = allOwners.filter((o) => hasKeystore(o));
  const skipped = allOwners.filter((o) => !hasKeystore(o));
  if (skipped.length) console.log(`dueños sin keystore (excluidos como donantes): ${skipped.join(", ")}`);
  // Donantes ordenados por saldo descendente (los que más tienen primero).
  const donors = [];
  for (const o of owners) {
    const bal = await provider.getBalance(o);
    const surplus = bal - GAS_RESERVE;
    if (surplus > 0n) donors.push({ owner: o, surplus });
  }
  donors.sort((a, b) => (b.surplus > a.surplus ? 1 : -1));
  const totalSurplus = donors.reduce((s, d) => s + d.surplus, 0n);
  console.log(`sobrante total en wallets dueñas: ${formatEther(totalSurplus)} ETH`);
  if (totalSurplus < need) {
    console.log(`NO ALCANZA: faltan ${formatEther(need - totalSurplus)} ETH para fondear el deployer.`);
    console.log("La rutina diaria no podrá crear los 3+3 agentes. Fondea el deployer o cierra más agentes <50%.");
    process.exit(1);
  }
  if (DRY_RUN) { console.log("DRY RUN: no se envió nada."); return; }
  let remaining = need;
  for (const d of donors) {
    if (remaining <= 0n) break;
    const send = d.surplus > remaining ? remaining : d.surplus;
    const w = (await loadWallet(d.owner)).connect(provider);
    console.log(`enviando ${formatEther(send)} de ${d.owner.slice(0, 12)} al deployer...`);
    const tx = await w.sendTransaction({ to: DEPLOYER, value: send, gasLimit: 100_000 });
    const rc = await tx.wait();
    if (rc.status !== 1) throw new Error("transferencia revirtió: " + tx.hash);
    console.log("  tx:", tx.hash);
    remaining -= send;
  }
  console.log(`deployer ETH ahora: ${formatEther(await provider.getBalance(DEPLOYER))}`);
  console.log("OK: deployer fondeado.");
}

main().catch((e) => { console.error("ERR", e.message); process.exit(1); });
