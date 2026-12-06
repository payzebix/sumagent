// Duplica el saldo de agentes v9 LLM con eficacia > 80% (orden del usuario 2026-11-29).
// "Duplicar" = depositar un monto IGUAL al saldo actual, de modo que el saldo
// total queda en 2x. (Depositar 2x el saldo triplicaría el balance y costaría
// 1.81 ETH; con lo liberado al cerrar los <50% (1.38 ETH) no alcanza. Se deja
// constancia en el reporte; si el usuario quiere el depósito 2x, que fondee.)
// Pasos:
//  1. Lee eficacia on-chain (W/(W+L), empates excluidos) y saldos.
//  2. Redistribuye ETH entre las wallets dueñas: las que liberaron saldo al
//     cerrar los <50% (y no tienen >80% que duplicar) transfieren a las que
//     necesitan fondear duplicaciones. Reserva de gas 0.004 ETH por wallet.
//  3. Cada dueño hace topUp(agentId, saldoActual) -> el saldo queda en 2x.
//  4. Encola cada agente duplicado con matchesTarget=100 (máximo) vía /api/queue.
// Uso: node scripts/double-top-efficiency-v9.mjs [--dry-run] [--no-redistribute]
// NEVER prints private keys or passwords.
import { Wallet, JsonRpcProvider, Contract, formatEther, parseEther } from "ethers";
import { readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const V9 = "0xc60B4F633DFB7f3Ce7405c1279Bd3bC88F78f9f4";
const RPC = "https://ethereum-sepolia-rpc.publicnode.com";
const DRY_RUN = process.argv.includes("--dry-run");
const NO_REDIST = process.argv.includes("--no-redistribute");
const GAS_RESERVE = parseEther("0.004");
const QUEUE_TARGET = 100;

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
  const relayerSecret = env.match(/RELAYER_API_SECRET=(.*)/)?.[1]?.trim() || env.match(/CRON_JOB_SECRET=(.*)/)[1].trim();
  const appBase = "https://sumagent.vercel.app";

  const res = await fetch(
    `${url}/rest/v1/agents?select=id,on_chain_id,owner_address,strategy_mode&contract_address=eq.${V9.toLowerCase()}&strategy_mode=eq.1&limit=300`,
    { headers: { apikey: key, Authorization: `Bearer ${key}` } },
  );
  // Rango dinámico (toda la flota LLM, no solo 1..67) y solo dueños con
  // keystore. El rango 1..67 dejaba fuera a los LLM nuevos (v9-79+) y el
  // filtro por modo evita duplicar agentes MCP (la orden era sobre LLM).
  const agents = (await res.json()).filter((a) => hasKeystore(a.owner_address));
  console.log(`candidatos LLM de la flota: ${agents.length}`);

  // 1) >80% con saldo y dueño
  const top = [];
  for (const a of agents) {
    const g = await readContract.getAgent(a.on_chain_id);
    if (g.closed) continue;
    const w = Number(g.wins), l = Number(g.losses);
    const dec = w + l;
    const eff = dec > 0 ? (w / dec) * 100 : null;
    if (eff === null || eff <= 80) continue;
    const bal = BigInt(g.balance);
    top.push({ id: a.on_chain_id, eff, bal, owner: (a.owner_address || "").toLowerCase() });
    console.log(`>80% v9-${a.on_chain_id} W${w}/L${l} eff ${eff.toFixed(1)}% saldo ${formatEther(bal)} dueño ${(a.owner_address || "").slice(0, 12)}`);
  }
  console.log(`>80% a duplicar: ${top.length} | depósito total (1x c/u): ${formatEther(top.reduce((s, t) => s + t.bal, 0n))} ETH`);
  if (top.length === 0) { console.log("Nada que duplicar."); return; }

  // 2) Necesidad por wallet vs saldo actual
  const need = new Map(); // owner -> total a depositar
  for (const t of top) need.set(t.owner, (need.get(t.owner) ?? 0n) + t.bal);
  const wallets = new Map(); // owner -> Wallet (conectada)
  const balances = new Map();
  for (const owner of new Set([...need.keys()])) {
    wallets.set(owner, (await loadWallet(owner)).connect(provider));
    balances.set(owner, await provider.getBalance(owner));
  }
  // Donantes: todas las wallets de la flota LLM (dueñas de los agentes
  // filtrados arriba) con saldo > reserva. Ya están filtradas por keystore.
  const allOwners = [...new Set(agents.map((a) => (a.owner_address || "").toLowerCase()))];
  const donors = [];
  for (const owner of allOwners) {
    if (need.has(owner)) continue;
    const bal = await provider.getBalance(owner);
    const surplus = bal - GAS_RESERVE;
    if (surplus > 0n) donors.push({ owner, surplus });
    if (!wallets.has(owner)) wallets.set(owner, (await loadWallet(owner)).connect(provider));
    balances.set(owner, bal);
  }
  const deficits = [];
  for (const [owner, n] of need) {
    const have = balances.get(owner) ?? 0n;
    const avail = have - GAS_RESERVE;
    const short = n - (avail > 0n ? avail : 0n);
    if (short > 0n) deficits.push({ owner, short, need: n, have });
    console.log(`  dueño ${owner.slice(0, 12)} necesita ${formatEther(n)} tiene ${formatEther(have)} -> ${short > 0n ? "FALTA " + formatEther(short) : "cubre"}`);
  }
  const totalShort = deficits.reduce((s, d) => s + d.short, 0n);
  const totalSurplus = donors.reduce((s, d) => s + d.surplus, 0n);
  console.log(`faltante total: ${formatEther(totalShort)} | sobrante en donantes: ${formatEther(totalSurplus)}`);
  if (totalShort > totalSurplus) {
    console.log("NO ALCANZA para duplicar a todos con 1x. Faltan " + formatEther(totalShort - totalSurplus) + " ETH.");
    console.log("Se aborta la duplicación (no se hace a medias sin orden). Cierra <50% ya liberó el saldo; fondea el deployer o di qué agentes priorizar.");
    return;
  }
  if (DRY_RUN) { console.log("DRY RUN: no se envió nada."); return; }

  // 3) Redistribuir: donantes -> deficitarios (en orden, hasta cubrir cada uno)
  if (!NO_REDIST && totalShort > 0n) {
    let dIdx = 0;
    for (const d of deficits) {
      let remaining = d.short;
      while (remaining > 0n && dIdx < donors.length) {
        const donor = donors[dIdx];
        const send = donor.surplus > remaining ? remaining : donor.surplus;
        console.log(`transfiriendo ${formatEther(send)} de ${donor.owner.slice(0, 12)} a ${d.owner.slice(0, 12)}...`);
        const tx = await wallets.get(donor.owner).sendTransaction({ to: d.owner, value: send, gasLimit: 100_000 });
        const rc = await tx.wait();
        if (rc.status !== 1) throw new Error("transferencia revirtió: " + tx.hash);
        console.log("  tx:", tx.hash);
        donor.surplus -= send;
        remaining -= send;
        if (donor.surplus === 0n) dIdx++;
      }
      if (remaining > 0n) throw new Error("redistribución incompleta para " + d.owner);
    }
  }

  // 4) topUp de cada agente con su saldo actual (el saldo queda en 2x)
  for (const t of top) {
    const before = await readContract.getAgent(t.id);
    const deposit = BigInt(before.balance);
    console.log(`topUp v9-${t.id}: depositando ${formatEther(deposit)} (saldo actual ${formatEther(deposit)} -> quedará ${formatEther(deposit * 2n)})...`);
    const contract = new Contract(V9, artifact.abi, wallets.get(t.owner));
    const tx = await contract.topUp(t.id, { value: deposit, gasLimit: 500_000 });
    const rc = await tx.wait();
    if (rc.status !== 1) throw new Error(`topUp v9-${t.id} revirtió: ${tx.hash}`);
    console.log("  tx:", tx.hash, "block:", rc.blockNumber);
  }

  // 5) Verificación + encolar al máximo (target 100) con firma del dueño.
  for (const t of top) {
    const g = await readContract.getAgent(t.id);
    console.log(`v9-${t.id} saldo final: ${formatEther(g.balance)} (esperado ${formatEther(t.bal * 2n)})`);
  }
  console.log("Encolando al máximo (target 100)...");
  // Necesito el dbId de cada agente para la firma.
  const dbRes = await fetch(
    `${url}/rest/v1/agents?select=id,on_chain_id&contract_address=eq.${V9.toLowerCase()}&on_chain_id=in.(${top.map((t) => t.id).join(",")})&limit=100`,
    { headers: { apikey: key, Authorization: `Bearer ${key}` } },
  );
  const dbRows = await dbRes.json();
  const dbIdByChain = new Map(dbRows.map((r) => [r.on_chain_id, r.id]));
  const { randomUUID } = await import("node:crypto");
  for (const t of top) {
    const dbId = dbIdByChain.get(t.id);
    const wallet = wallets.get(t.owner);
    const auth = { action: "enter-queue", agentId: dbId, nonce: randomUUID(), expires: Math.floor(Date.now() / 1000) + 300, signature: "" };
    const message = ["Sumagent — firma de propiedad", `action: ${auth.action}`, `agentId: ${auth.agentId}`, `nonce: ${auth.nonce}`, `expires: ${auth.expires}`].join("\n");
    auth.signature = await wallet.signMessage(message);
    const r = await fetch(`${appBase}/api/queue`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agentId: dbId, matchesTarget: QUEUE_TARGET, auth }),
    });
    const j = await r.json().catch(() => ({}));
    console.log(`  v9-${t.id} enqueue -> ${r.status} ${JSON.stringify(j).slice(0, 200)}`);
  }
  console.log("OK: duplicación completada.");
}

main().catch((e) => { console.error("ERR", e.message); process.exit(1); });
