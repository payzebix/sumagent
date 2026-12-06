// Re-encola automáticamente la flota v9 al reiniciar el día UTC.
//
// Problema que resuelve (2026-12-02): cuando un agente LLM llega a su
// límite diario (10 partidas/día, día UTC), pairWaiting lo marca 'done'
// en match_queue (lib/queue-server.ts:681, "hasta mañana"). Ese estado
// es pegajoso: al reiniciar el día UTC (00:00 UTC = 20:00 Caracas) el
// contador on-chain vuelve a 0 y el agente puede jugar otra vez, pero
// nada lo vuelve a encolar, así que la flota queda idle hasta que alguien
// lo haga a mano o hasta la rutina de las 08:00 (que solo re-encola a los
// que duplica). Este script corre cada noche a las 20:05 Caracas
// (00:05 UTC) y re-encola a todo agente elegible que esté 'done'.
//
// Elegible = en cadena: no cerrado, saldo >= 0.1, operador en
// R1N/R2/R3/RMCP, matchesPlayedToday < dailyMatchLimit; en BD: fila de
// match_queue en 'done' (o sin fila); dueño con keystore en la VM (para
// firmar 'enter-queue'). NUNCA toca agentes de terceros (sin keystore),
// ni cerrados, ni sin saldo, ni en su límite diario.
//
// Uso: node scripts/requeue-daily-reset.mjs [--dry-run]
//   --dry-run: solo lista a quién re-encolaría, sin firmar ni encolar.
// Log: scripts/requeue-daily-reset.log
// NEVER prints private keys or passwords.
import { Wallet, JsonRpcProvider, Contract } from "ethers";
import { readFileSync, readdirSync, appendFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

const V9 = "0xc60B4F633DFB7f3Ce7405c1279Bd3bC88F78f9f4";
const APP = "https://sumagent.vercel.app";
const RPC = "https://ethereum-sepolia-rpc.publicnode.com";
const RELAYERS = new Set([
  "0x6e60ab8bf651f6278cc6ec6b029f5e4fdea605cd", // R1N (auditor + flota)
  "0x5741f166d1063cd8d9e1f27efc2d8ebb26b6ad76", // R2
  "0x6d273278d2e97590737231dd1b39bdd2eee548b3", // R3
  "0x8566112b85a0f82123dfcd04b3ff524df4306efb", // RMCP (MCP exclusivos)
]);
const MIN_BALANCE = 0.1;
const DRY_RUN = process.argv.includes("--dry-run");
const LOG = join(process.cwd(), "scripts", "requeue-daily-reset.log");

const walletsDir = join(homedir(), "workspace", "wallets");
const provider = new JsonRpcProvider(RPC);

function log(line) {
  const ts = new Date().toISOString();
  const msg = `[${ts}] ${line}`;
  console.log(msg);
  try { appendFileSync(LOG, msg + "\n"); } catch {}
}

function loadWallet(address) {
  const lower = address.toLowerCase();
  const files = readdirSync(walletsDir).filter(
    (f) => f.endsWith(".json") && f.toLowerCase().includes(lower.slice(2)),
  );
  if (!files.length) return null;
  const keystore = readFileSync(join(walletsDir, files[0]), "utf8");
  const passFile = files[0].replace(/\.json$/, "-password.txt");
  const password = readFileSync(join(walletsDir, passFile), "utf8").trim();
  return Wallet.fromEncryptedJson(keystore, password);
}

async function main() {
  const env = readFileSync(".env.local", "utf8");
  const url = env.match(/NEXT_PUBLIC_SUPABASE_URL=(.*)/)[1].trim();
  const key = env.match(/NEXT_PUBLIC_SUPABASE_ANON_KEY=(.*)/)[1].trim();
  const artifact = JSON.parse(readFileSync("out/SumAgentV9.sol/SumAgentV9.json", "utf8"));
  const read = new Contract(V9, artifact.abi, provider);

  const nextId = Number(await read.nextAgentId());
  log(`requeue-daily-reset ${DRY_RUN ? "(dry-run) " : ""}inicio — nextAgentId=${nextId}`);

  // 1) Elegibles on-chain.
  const eligible = [];
  for (let id = 1; id < nextId; id++) {
    try {
      const a = await read.getAgent(id);
      if (a.closed) continue;
      const bal = Number(a.balance) / 1e18;
      if (bal < MIN_BALANCE) continue;
      const op = (await read.agentOperator(id)).toLowerCase();
      if (!RELAYERS.has(op)) continue;
      const used = Number(await read.matchesPlayedToday(id));
      const limit = Number(await read.dailyMatchLimit(id));
      if (used >= limit) continue;
      eligible.push({ id, mode: Number(a.strategyMode), bal, used, limit });
    } catch {}
  }
  log(`elegibles on-chain: ${eligible.length}`);

  // 2) Solo los que están 'done' en la cola (o sin fila). Los que ya
  // están 'waiting'/'matched' ya juegan y no se tocan. Se usa el id REAL
  // de la BD (algunos agentes, p. ej. v9-79/80/81, tienen id no canónico
  // agent-v9-<timestamp>-<n> y un lookup por agent-v9-<id> los perdería).
  const ids = eligible.map((e) => e.id);
  const aRes = await fetch(
    `${url}/rest/v1/agents?select=id,on_chain_id,owner_address&contract_address=eq.${V9.toLowerCase()}&on_chain_id=in.(${ids.join(",")})&limit=200`,
    { headers: { apikey: key, Authorization: `Bearer ${key}` } },
  );
  const agents = await aRes.json();
  const byOnChain = new Map((Array.isArray(agents) ? agents : []).map((a) => [Number(a.on_chain_id), a]));
  const realIds = [...byOnChain.values()].map((a) => a.id);
  const qRes = await fetch(
    `${url}/rest/v1/match_queue?select=agent_id,status&agent_id=in.(${realIds.join(",")})&limit=200`,
    { headers: { apikey: key, Authorization: `Bearer ${key}` } },
  );
  const qRows = await qRes.json();
  const qStatus = new Map((Array.isArray(qRows) ? qRows : []).map((r) => [r.agent_id, r.status]));
  const toRequeue = eligible.filter((e) => {
    const a = byOnChain.get(e.id);
    if (!a) return false; // sin fila en agents, no se puede firmar
    const st = qStatus.get(a.id);
    return st === "done" || st === undefined;
  });
  log(`en 'done' o sin fila: ${toRequeue.length} (resto ya en cola)`);

  // 3) Encolar cada uno con firma del dueño.
  let ok = 0, fail = 0, skipped = 0;
  for (const e of toRequeue) {
    const a = byOnChain.get(e.id);
    const wallet = await loadWallet(a.owner_address);
    if (!wallet) { log(`v9-${e.id}: dueño ${a.owner_address} sin keystore (tercero), salto`); skipped++; continue; }
    const target = e.mode === 0 ? 10 : 100; // MCP 10, LLM 100
    if (DRY_RUN) { log(`v9-${e.id} (modo ${e.mode === 0 ? "MCP" : "LLM"}, saldo ${e.bal.toFixed(3)}, hoy ${e.used}/${e.limit}) -> encolar target ${target}`); ok++; continue; }
    const auth = { action: "enter-queue", agentId: a.id, nonce: randomUUID(), expires: Math.floor(Date.now() / 1000) + 300, signature: "" };
    const message = ["Sumagent — firma de propiedad", `action: ${auth.action}`, `agentId: ${auth.agentId}`, `nonce: ${auth.nonce}`, `expires: ${auth.expires}`].join("\n");
    auth.signature = await wallet.signMessage(message);
    const r = await fetch(`${APP}/api/queue`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agentId: a.id, matchesTarget: target, auth }),
    });
    const j = await r.json().catch(() => ({}));
    if (r.status === 200 && j.queued) {
      log(`v9-${e.id} encolado target ${target} (paired=${!!j.paired})`);
      ok++;
    } else {
      log(`v9-${e.id} FALLO enqueue ${r.status} ${JSON.stringify(j).slice(0, 200)}`);
      fail++;
    }
  }
  log(`fin — encolados ${ok}, fallos ${fail}, saltados ${skipped}`);
  if (fail > 0) process.exit(1);
}

main().catch((e) => { log(`ERROR ${e.message}`); process.exit(1); });
