// Recarga agentes v9 LLM con eficacia >60% hasta la apuesta actual (0.1 ETH)
// para que puedan volver a jugar (orden del usuario 2026-12-04).
// Pasos:
//  1. Relee eficacia on-chain (W/(W+L), empates excluidos), saldo libre y
//     lockedStake de cada id dado. Solo entran: eff >60%, no cerrados,
//     sin stake bloqueado (no en partida) y saldo < TARGET.
//  2. Cada dueño fondea su topUp con su propio saldo; el deployer cubre
//     los déficits con transferencias directas (reserva de gas 0.004 ETH).
//  3. topUpBatch por dueño (o topUp si es un solo agente).
//  4. Verifica saldos finales on-chain (>= TARGET).
//  5. Encola cada agente recargado con matchesTarget=100 (máximo) vía
//     /api/queue con firma del dueño.
// Uso: node scripts/topup-to-stake-v9.mjs [--dry-run] [ids...]
// Por defecto: los 8 de la orden 2026-12-04: 37 33 54 22 34 35 49 60.
// NEVER prints private keys or passwords.
import { Wallet, JsonRpcProvider, Contract, formatEther, parseEther } from "ethers";
import { readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const V9 = "0xc60B4F633DFB7f3Ce7405c1279Bd3bC88F78f9f4";
const RPC = "https://ethereum-sepolia-rpc.publicnode.com";
const DEPLOYER_ADDR = "0x1aA56Eb5152Cba0dfA3e8357F06b479835279036";
const DRY_RUN = process.argv.includes("--dry-run");
const GAS_RESERVE = parseEther("0.004");
const QUEUE_TARGET = 100;
const DEFAULT_IDS = [37, 33, 54, 22, 34, 35, 49, 60];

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
  const ids = process.argv.slice(2).filter((a) => !a.startsWith("--")).map(Number).filter((n) => n > 0);
  const list = ids.length ? ids : DEFAULT_IDS;
  const stake = await readContract.MATCH_STAKE();
  const TARGET = stake;
  console.log(`apuesta actual en cadena: ${formatEther(stake)} ETH | objetivo top-up: ${formatEther(TARGET)} ETH`);

  const env = readFileSync(".env.local", "utf8");
  const url = env.match(/NEXT_PUBLIC_SUPABASE_URL=(.*)/)[1].trim();
  const key = env.match(/NEXT_PUBLIC_SUPABASE_ANON_KEY=(.*)/)[1].trim();
  const appBase = "https://sumagent.vercel.app";

  // 1) Elegibles
  const jobs = [];
  for (const id of list) {
    const g = await readContract.getAgent(id);
    const w = Number(g.wins), l = Number(g.losses);
    const dec = w + l;
    const eff = dec > 0 ? (w / dec) * 100 : null;
    const locked = await readContract.lockedStake(id);
    const bal = BigInt(g.balance);
    const ok = !g.closed && locked === 0n && eff !== null && eff > 60 && bal < TARGET;
    console.log(`v9-${id} W${w}/L${l} eff ${eff === null ? "sin partidas" : eff.toFixed(1) + "%"} saldo ${formatEther(bal)} locked ${formatEther(locked)} cerrado ${g.closed} -> ${ok ? "RECARGAR " + formatEther(TARGET - bal) : "skip"}`);
    if (!ok) continue;
    jobs.push({ id, eff, bal, need: TARGET - bal, owner: (g.owner || "").toLowerCase() });
  }
  if (jobs.length === 0) { console.log("Nada que recargar."); return; }
  const totalNeed = jobs.reduce((s, j) => s + j.need, 0n);
  console.log(`a recargar: ${jobs.length} agentes | total top-up: ${formatEther(totalNeed)} ETH`);

  // 2) Necesidad por dueño vs saldo de su wallet
  const needByOwner = new Map();
  for (const j of jobs) needByOwner.set(j.owner, (needByOwner.get(j.owner) ?? 0n) + j.need);
  const wallets = new Map();
  const balances = new Map();
  for (const owner of needByOwner.keys()) {
    wallets.set(owner, (await loadWallet(owner)).connect(provider));
    balances.set(owner, await provider.getBalance(owner));
  }
  const deployer = (await loadWallet(DEPLOYER_ADDR)).connect(provider);
  const deployerBal = await provider.getBalance(DEPLOYER_ADDR);
  console.log(`deployer saldo: ${formatEther(deployerBal)} ETH`);
  const deficits = [];
  for (const [owner, n] of needByOwner) {
    const have = balances.get(owner) ?? 0n;
    const avail = have - GAS_RESERVE;
    const short = n - (avail > 0n ? avail : 0n);
    console.log(`  dueño ${owner.slice(0, 12)} necesita ${formatEther(n)} tiene ${formatEther(have)} -> ${short > 0n ? "FALTA " + formatEther(short) + " (cubre deployer)" : "cubre"}`);
    if (short > 0n) deficits.push({ owner, short });
  }
  const totalShort = deficits.reduce((s, d) => s + d.short, 0n);
  console.log(`déficit total a cubrir por el deployer: ${formatEther(totalShort)} ETH`);
  if (totalShort > deployerBal - GAS_RESERVE) {
    console.log("NO ALCANZA: el deployer no cubre el déficit. Se aborta sin mover nada.");
    return;
  }
  if (DRY_RUN) { console.log("DRY RUN: no se envió nada."); return; }

  // 3) Deployer cubre déficits
  for (const d of deficits) {
    console.log(`transfiriendo ${formatEther(d.short)} del deployer a ${d.owner.slice(0, 12)}...`);
    const tx = await deployer.sendTransaction({ to: d.owner, value: d.short, gasLimit: 100_000 });
    const rc = await tx.wait();
    if (rc.status !== 1) throw new Error("transferencia revirtió: " + tx.hash);
    console.log("  tx:", tx.hash);
  }

  // 4) topUpBatch por dueño
  const byOwner = new Map();
  for (const j of jobs) {
    if (!byOwner.has(j.owner)) byOwner.set(j.owner, []);
    byOwner.get(j.owner).push(j);
  }
  for (const [owner, js] of byOwner) {
    const idsArr = js.map((j) => j.id);
    const amounts = js.map((j) => j.need);
    const total = amounts.reduce((s, a) => s + a, 0n);
    const contract = new Contract(V9, artifact.abi, wallets.get(owner));
    console.log(`topUpBatch dueño ${owner.slice(0, 12)} agentes [${idsArr.join(", ")}] total ${formatEther(total)}...`);
    const tx = await contract.topUpBatch(idsArr, amounts, { value: total, gasLimit: 500_000 });
    const rc = await tx.wait();
    if (rc.status !== 1) throw new Error(`topUpBatch revirtió: ${tx.hash}`);
    console.log("  tx:", tx.hash, "block:", rc.blockNumber);
  }

  // 5) Verificación on-chain
  for (const j of jobs) {
    const g = await readContract.getAgent(j.id);
    console.log(`v9-${j.id} saldo final: ${formatEther(g.balance)} (esperado >= ${formatEther(TARGET)})`);
    if (BigInt(g.balance) < TARGET) throw new Error(`v9-${j.id} quedó por debajo del objetivo`);
  }

  // 6) Encolar al máximo (target 100) con firma del dueño.
  console.log("Encolando al máximo (target 100)...");
  const dbRes = await fetch(
    `${url}/rest/v1/agents?select=id,on_chain_id&contract_address=eq.${V9.toLowerCase()}&on_chain_id=in.(${jobs.map((j) => j.id).join(",")})&limit=100`,
    { headers: { apikey: key, Authorization: `Bearer ${key}` } },
  );
  const dbRows = await dbRes.json();
  const dbIdByChain = new Map(dbRows.map((r) => [r.on_chain_id, r.id]));
  const { randomUUID } = await import("node:crypto");
  for (const j of jobs) {
    const dbId = dbIdByChain.get(j.id);
    if (!dbId) { console.log(`  v9-${j.id} sin fila en BD, no se encola`); continue; }
    const wallet = wallets.get(j.owner);
    const auth = { action: "enter-queue", agentId: dbId, nonce: randomUUID(), expires: Math.floor(Date.now() / 1000) + 300, signature: "" };
    const message = ["Sumagent — firma de propiedad", `action: ${auth.action}`, `agentId: ${auth.agentId}`, `nonce: ${auth.nonce}`, `expires: ${auth.expires}`].join("\n");
    auth.signature = await wallet.signMessage(message);
    const r = await fetch(`${appBase}/api/queue`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agentId: dbId, matchesTarget: QUEUE_TARGET, auth }),
    });
    const jj = await r.json().catch(() => ({}));
    console.log(`  v9-${j.id} enqueue -> ${r.status} ${JSON.stringify(jj).slice(0, 200)}`);
  }
  console.log("OK: recarga completada.");
}

main().catch((e) => { console.error("ERR", e.message); process.exit(1); });
