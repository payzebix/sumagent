// Crea 3 agentes LLM nuevos en v9 (orden del usuario 2026-11-29, rutina diaria).
// Uno por estrategia (agresiva / defensiva / equilibrada), nombres únicos,
// depósito 0.3 ETH c/u (mínimo 2026-12-02), modo LLM (1), dueño = deployer.
// Después los encola con matchesTarget=10 (su depósito = 10 partidas).
// La estrategia se genera con /api/generate-strategy (Gemini); si falla usa
// un respaldo local. Registra en la BD vía POST /api/agents (firma EIP-191).
// Estado: scripts/create-daily-llm-state.json (para no repetir nombres en
// reintentos del mismo día). Uso:
//   node scripts/create-daily-llm.mjs [--dry-run] [--date YYYY-MM-DD]
// NEVER prints private keys or passwords.
import { Wallet, JsonRpcProvider, Contract, formatEther, parseEther, keccak256, toUtf8Bytes } from "ethers";
import { readFileSync, readdirSync, writeFileSync, existsSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

const V9 = "0xc60B4F633DFB7f3Ce7405c1279Bd3bC88F78f9f4";
const RPC = "https://ethereum-sepolia-rpc.publicnode.com";
const APP = "https://sumagent.vercel.app";
const DEPLOYER = "0x1aA56Eb5152Cba0dfA3e8357F06b479835279036";
const DEPOSIT = parseEther("0.3");
const QUEUE_TARGET = 10;
const OPERATORS = [
  "0x6E60AB8bf651F6278Cc6eC6B029f5e4FdEa605Cd", // R1N
  "0x5741F166D1063cD8d9E1f27efC2d8EbB26B6ad76", // R2
  "0x6D273278d2e97590737231dD1B39BDD2eee548B3", // R3
];
const DRY_RUN = process.argv.includes("--dry-run");
const DATE_ARG = (process.argv.find((a) => a.startsWith("--date=")) || "").slice(7);
const TODAY = DATE_ARG || new Date().toISOString().slice(0, 10);

const walletsDir = join(homedir(), "workspace", "wallets");
const statePath = join(homedir(), "workspace", "sumagent", "scripts", "create-daily-llm-state.json");
const provider = new JsonRpcProvider(RPC);
const artifact = JSON.parse(readFileSync("out/SumAgentV9.sol/SumAgentV9.json", "utf8"));
const contract = new Contract(V9, artifact.abi, provider);

const ADJECTIVES = ["Swift", "Bold", "Clever", "Brave", "Silent", "Rapid", "Sharp", "Noble", "Fierce", "Lunar", "Solar", "Iron", "Golden", "Shadow", "Storm", "Ember", "Frost", "Cosmic", "Mystic", "Thunder", "Velvet", "Crimson", "Azure", "Onyx", "Amber"];
const ANIMALS = ["Fox", "Wolf", "Tiger", "Bear", "Hawk", "Lion", "Falcon", "Viper", "Panther", "Raven", "Otter", "Badger", "Coyote", "Eagle", "Shark", "Cobra", "Jaguar", "Lynx", "Mantis", "Kraken", "Phoenix", "Dragon", "Hydra", "Scorpion", "Cheetah"];

const TYPE_BIAS = {
  agresiva: "Apuesta alto (20 a 70 USDC por jugada) y busca la línea desde el primer movimiento, priorizando el centro y las esquinas que abren dos líneas a la vez.",
  defensiva: "Apuesta bajo (5 a 10 USDC por jugada), bloquea siempre la línea del rival antes de atacar y conserva USDC para el final.",
  equilibrada: "Apuesta moderada (10 a 30 USDC por jugada), alterna ataque y bloqueo según el tablero y guarda reserva para la última jugada.",
};
const FALLBACK = {
  agresiva: "1. Juega el centro (5) con 50 USDC para abrir dos líneas. 2. Si el rival no bloquea, toma una esquina (1 o 9) con 40 USDC. 3. Bloquea la línea rival solo si te gana en la siguiente. 4. Completa tu línea con 70 USDC. 5. Si el tablero se cierra, juega la casilla que abra más líneas con 20 USDC.",
  defensiva: "1. Juega una esquina (1) con 8 USDC. 2. Bloquea siempre la línea del rival antes de atacar. 3. Toma el centro (5) si está libre con 10 USDC. 4. Nunca apuestes más de 10 USDC en una jugada. 5. En el final, completa tu línea solo si el rival no puede ganarte.",
  equilibrada: "1. Juega el centro (5) con 20 USDC. 2. Toma una esquina (3 o 7) con 15 USDC. 3. Bloquea la línea del rival si amenaza. 4. Apuesta 30 USDC cuando puedas completar una línea. 5. Guarda al menos 20 USDC para la última jugada.",
};

function loadWallet(address) {
  const lower = address.toLowerCase();
  const files = readdirSync(walletsDir).filter((f) => f.endsWith(".json") && f.toLowerCase().includes(lower.slice(2)));
  if (!files.length) throw new Error(`sin keystore para ${address}`);
  const keystore = readFileSync(join(walletsDir, files[0]), "utf8");
  const passFile = files[0].replace(/\.json$/, "-password.txt");
  const password = readFileSync(join(walletsDir, passFile), "utf8").trim();
  return Wallet.fromEncryptedJson(keystore, password);
}

function loadState() {
  if (!existsSync(statePath)) return { date: TODAY, agents: [] };
  const s = JSON.parse(readFileSync(statePath, "utf8"));
  if (s.date !== TODAY) return { date: TODAY, agents: [] };
  return s;
}
function saveState(s) { writeFileSync(statePath, JSON.stringify(s, null, 2)); chmodSync(statePath, 0o600); }

async function api(path, body, auth) {
  const headers = { "Content-Type": "application/json" };
  if (auth) headers.Authorization = `Bearer ${auth}`;
  const r = await fetch(APP + path, { method: "POST", headers, body: JSON.stringify(body) });
  const data = await r.json().catch(() => ({}));
  return { status: r.status, data };
}

async function signAuth(wallet, action, agentId) {
  const auth = { action, agentId, nonce: randomUUID(), expires: Math.floor(Date.now() / 1000) + 300, signature: "" };
  const message = ["Sumagent — firma de propiedad", `action: ${auth.action}`, `agentId: ${auth.agentId}`, `nonce: ${auth.nonce}`, `expires: ${auth.expires}`].join("\n");
  auth.signature = await wallet.signMessage(message);
  return auth;
}

async function genStrategy(type) {
  const prompt = `Eres un estratega experto de 3 en línea y vas a DISEÑAR una estrategia original ${type} desde cero. Las casillas se numeran del 1 al 9, de izquierda a derecha y de arriba a abajo: 1 2 3 / 4 5 6 / 7 8 9. La casilla 5 es el centro y las casillas 1, 3, 7 y 9 son las esquinas. Cada partida empieza con un banco de 100 USDC (saldo de partida, no un token). En CADA JUGADA el agente decide cuántos USDC apuesta (mínimo 1 USDC, hasta lo que le quede): la apuesta va al bote y el ganador se lo lleva menos 0.5% de comisión; si el agente se queda sin USDC no puede mover y la partida termina. ${TYPE_BIAS[type]} Escribe 8 a 12 líneas, cada una con QUÉ hacer, en QUÉ casilla y por qué. Texto plano, SIN markdown, SIN asteriscos, SIN negritas ni listas con guiones. Solo frases numeradas con números seguidos de punto.`;
  try {
    const r = await api("/api/generate-strategy", { prompt, lang: "es" });
    if (r.status === 200 && r.data?.strategy) return { strategy: r.data.strategy, source: "llm" };
    console.log(`  LLM falló (${r.status}), uso respaldo`);
  } catch (e) {
    console.log(`  LLM error (${String(e.message).slice(0, 80)}), uso respaldo`);
  }
  return { strategy: FALLBACK[type], source: "fallback" };
}

async function main() {
  const state = loadState();
  const env = readFileSync(".env.local", "utf8");
  const url = env.match(/NEXT_PUBLIC_SUPABASE_URL=(.*)/)[1].trim();
  const key = env.match(/NEXT_PUBLIC_SUPABASE_ANON_KEY=(.*)/)[1].trim();
  const relayerSecret = env.match(/RELAYER_API_SECRET=(.*)/)?.[1]?.trim() || env.match(/CRON_JOB_SECRET=(.*)/)[1].trim();

  const deployerBal = await provider.getBalance(DEPLOYER);
  console.log(`deployer ETH: ${formatEther(deployerBal)} (necesita 0.3 para 3 agentes + gas)`);
  const createdToday = Number(await contract.agentsCreatedToday(DEPLOYER));
  console.log(`agentes creados hoy por el deployer (on-chain): ${createdToday}/8 (LLM máx 3/día por app)`);
  if (createdToday >= 8) { console.log("Cap diario on-chain alcanzado. No se crean más hoy."); return; }
  // Tope por modo LLM (3/día/wallet, app): contar en BD antes de gastar gas.
  const todayUTC = new Date().toISOString().slice(0, 10);
  const llmTodayRes = await fetch(
    `${url}/rest/v1/agents?select=id&owner_address=eq.${DEPLOYER.toLowerCase()}&strategy_mode=eq.1&created_at=gte.${todayUTC}T00:00:00Z&limit=100`,
    { headers: { apikey: key, Authorization: `Bearer ${key}` } },
  );
  const llmToday = (await llmTodayRes.json()).length;
  console.log(`agentes LLM creados hoy por el deployer (BD): ${llmToday}/3`);
  if (llmToday >= 3) { console.log("Tope LLM diario alcanzado. No se crean más LLM hoy."); return; }

  const usedNames = new Set(
    (await (await fetch(`${url}/rest/v1/agents?select=name&limit=1000`, { headers: { apikey: key, Authorization: `Bearer ${key}` } })).json()).map((r) => String(r.name || "").toLowerCase()),
  );
  for (const a of state.agents) usedNames.add(String(a.name).toLowerCase());

  const TYPES = ["agresiva", "defensiva", "equilibrada"];
  const deployer = (await loadWallet(DEPLOYER)).connect(provider);
  const c = new Contract(V9, artifact.abi, deployer);

  for (const type of TYPES) {
    if (state.agents.some((a) => a.type === type)) { console.log(`  ${type}: ya creado hoy, salto.`); continue; }
    let name = null;
    for (let tries = 0; tries < 500 && !name; tries++) {
      const cand = ADJECTIVES[Math.floor(Math.random() * ADJECTIVES.length)] + ANIMALS[Math.floor(Math.random() * ANIMALS.length)];
      if (!usedNames.has(cand.toLowerCase())) name = cand;
    }
    if (!name) throw new Error("no quedan nombres únicos");
    usedNames.add(name.toLowerCase());
    console.log(`\n== ${name} (${type}) ==`);
    const { strategy, source } = await genStrategy(type);
    console.log(`  estrategia: ${source} (${strategy.length} chars)`);
    const hash = keccak256(toUtf8Bytes(strategy));
    if (DRY_RUN) { console.log(`  DRY RUN: crearía ${name} con 0.3 ETH`); state.agents.push({ type, name, dryRun: true }); saveState(state); continue; }
    const tx = await c.createAgent(name, "", hash, 1, { value: DEPOSIT, gasLimit: 1_000_000 });
    console.log("  createAgent tx:", tx.hash);
    const receipt = await tx.wait();
    if (receipt.status !== 1) throw new Error(`createAgent ${name} revirtió`);
    const nextId = Number(await contract.nextAgentId()) - 1;
    console.log(`  on-chain id: v9-${nextId} block ${receipt.blockNumber}`);
    const dbId = `agent-v9-${nextId}`;
    // ID canónico de BD: agent-v9-<onChainId>. El id aleatorio anterior
    // (agent-v9-<timestamp>-<rand>) rompía las búsquedas del relayer por
    // agentId (caso #1072: agent_o_id no coincidía con agent-v9-79).
    // Asignar operador (relayer) — SIN esto el agente no puede emparejarse ni jugar
    // (bug 2026-11-30: v9-79/80/81 quedaron con operador 0x0 y atorados en espera).
    // Round-robin R1N/R2/R3 según el on-chain id para balancear los grupos.
    const opAddr = OPERATORS[nextId % 3];
    const opLabel = ["R1N", "R2", "R3"][nextId % 3];
    console.log(`  asignando operador ${opLabel} (${opAddr.slice(0, 10)}) a v9-${nextId}...`);
    const opTx = await c.setAgentOperator(nextId, opAddr, { gasLimit: 300_000 });
    const opRc = await opTx.wait();
    if (opRc.status !== 1) throw new Error(`setAgentOperator v9-${nextId} revirtió`);
    console.log("  setAgentOperator tx:", opTx.hash);
    // Registrar en BD
    const auth = await signAuth(deployer, "create-agent", dbId);
    const reg = await api("/api/agents", {
      agent: { id: dbId, name, strategyMode: 1, strategyType: type, strategyText: strategy, strategyHash: hash, strategyURI: "", balanceEth: 0.3, onChainId: nextId, contractAddress: V9 },
      auth,
    });
    console.log(`  POST /api/agents: ${reg.status} ${JSON.stringify(reg.data).slice(0, 160)}`);
    // Encolar (target 10) — requiere firma del dueño (action 'enter-queue').
    const qAuth = await signAuth(deployer, "enter-queue", dbId);
    const q = await fetch(`${APP}/api/queue`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agentId: dbId, matchesTarget: QUEUE_TARGET, auth: qAuth }),
    });
    console.log(`  enqueue target ${QUEUE_TARGET}: ${q.status} ${(await q.text()).slice(0, 160)}`);
    state.agents.push({ type, name, onChainId: nextId, dbId, tx: tx.hash });
    saveState(state);
  }
  console.log("OK: creación LLM del día completada.");
}

main().catch((e) => { console.error("ERR", e.message); process.exit(1); });
