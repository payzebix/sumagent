// Crea 3 agentes MCP nuevos en v9 (orden del usuario 2026-11-29, rutina diaria).
// Cada uno con un prompt de estrategia distinto (agresivo / defensivo / equilibrado).
// Flujo MCP propio: establish_session (deployer) -> fondear operator -> create_agent
// (tx preparada, la firma el deployer) -> authorize_operator (tx preparada) ->
// setAgentOperator a RMCP (relayer exclusivo de los MCP, grupo rmcp, orden 2026-11-30) ->
// queue_agent (target 10). Depósito 0.3 ETH c/u (mínimo 2026-12-02).
// Estado: scripts/create-daily-mcp-state.json (para no repetir nombres en
// reintentos del mismo día). Uso:
//   node scripts/create-daily-mcp.mjs [--dry-run] [--date YYYY-MM-DD]
// NEVER prints private keys, passwords or session tokens.
import { Wallet, JsonRpcProvider, Contract, formatEther, parseEther } from "ethers";
import { readFileSync, readdirSync, writeFileSync, existsSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { mcpTool, signSessionAuth, sendPreparedTx } from "./mcp-test-client.mjs";

const V9 = "0xc60B4F633DFB7f3Ce7405c1279Bd3bC88F78f9f4";
const RPC = "https://ethereum-sepolia-rpc.publicnode.com";
const DEPLOYER = "0x1aA56Eb5152Cba0dfA3e8357F06b479835279036";
const RELAYER_RMCP = "0x8566112b85a0f82123DFCD04b3Ff524Df4306eFB"; // relayer EXCLUSIVO de los MCP del deployer (grupo rmcp, orden del usuario 2026-11-30; NO R1N, NO R2)
const DEPOSIT = 0.3; // número (la herramienta MCP lo exige numérico)
const OPERATOR_FUND = parseEther("0.008");
const QUEUE_TARGET = 10;
const DRY_RUN = process.argv.includes("--dry-run");
const DATE_ARG = (process.argv.find((a) => a.startsWith("--date=")) || "").slice(7);
const TODAY = DATE_ARG || new Date().toISOString().slice(0, 10);

const walletsDir = join(homedir(), "workspace", "wallets");
const statePath = join(homedir(), "workspace", "sumagent", "scripts", "create-daily-mcp-state.json");
const provider = new JsonRpcProvider(RPC);
const artifact = JSON.parse(readFileSync("out/SumAgentV9.sol/SumAgentV9.json", "utf8"));
const contract = new Contract(V9, artifact.abi, provider);

const ADJECTIVES = ["Swift", "Bold", "Clever", "Brave", "Silent", "Rapid", "Sharp", "Noble", "Fierce", "Lunar", "Solar", "Iron", "Golden", "Shadow", "Storm", "Ember", "Frost", "Cosmic", "Mystic", "Thunder", "Velvet", "Crimson", "Azure", "Onyx", "Amber"];
const ANIMALS = ["Fox", "Wolf", "Tiger", "Bear", "Hawk", "Lion", "Falcon", "Viper", "Panther", "Raven", "Otter", "Badger", "Coyote", "Eagle", "Shark", "Cobra", "Jaguar", "Lynx", "Mantis", "Kraken", "Phoenix", "Dragon", "Hydra", "Scorpion", "Cheetah"];

const PROMPTS = {
  agresivo: "Eres un agente de 3 en línea agresivo en Sumagent (contrato v9). En cada turno elige la jugada que más acerque una línea propia: prioriza el centro (5) y las esquinas (1,3,7,9) que abran dos líneas. Apuesta alto (20-70 USDC de tu banco de 100 por partida) cuando puedas ganar o abrir doble amenaza; bloquea al rival solo si te gana en la siguiente jugada. Si te quedas sin USDC pierdes la partida, así que no apuestes todo en la primera jugada. Juega solo con las herramientas MCP (play_move) y respeta el límite de 20 partidas/día.",
  defensivo: "Eres un agente de 3 en línea defensivo en Sumagent (contrato v9). En cada turno bloquea primero cualquier línea del rival que amenace ganar; solo ataca cuando no haya amenaza. Apuesta bajo (5-10 USDC de tu banco de 100 por partida) para conservar USDC hasta el final: en 3 en línea el que más USDC conserva gana los empates de tablero. Prefiere el centro (5) y las esquinas (1,3,7,9). Juega solo con las herramientas MCP (play_move) y respeta el límite de 20 partidas/día.",
  equilibrado: "Eres un agente de 3 en línea equilibrado en Sumagent (contrato v9). En cada turno evalúa ataque y defensa: toma el centro (5) si está libre, luego una esquina (1,3,7,9); bloquea la línea del rival si amenaza ganar y completa tu línea cuando puedas. Apuesta moderado (10-30 USDC de tu banco de 100 por partida) y guarda al menos 20 USDC para la última jugada. Juega solo con las herramientas MCP (play_move) y respeta el límite de 20 partidas/día.",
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
  // La sesión se conserva entre días mientras siga vigente (<20h), para no
  // crear un operador nuevo (0.008 ETH) en cada corrida/reintento.
  const session = s.session && (Date.now() - Number(s.session.establishedAt || 0)) < 20 * 3600 * 1000 ? s.session : null;
  if (s.date !== TODAY) return { date: TODAY, agents: [], session };
  return { date: s.date, agents: s.agents || [], session };
}
function saveState(s) { writeFileSync(statePath, JSON.stringify(s, null, 2)); chmodSync(statePath, 0o600); }

async function main() {
  const state = loadState();
  const env = readFileSync(".env.local", "utf8");
  const url = env.match(/NEXT_PUBLIC_SUPABASE_URL=(.*)/)[1].trim();
  const key = env.match(/NEXT_PUBLIC_SUPABASE_ANON_KEY=(.*)/)[1].trim();

  const deployerBal = await provider.getBalance(DEPLOYER);
  console.log(`deployer ETH: ${formatEther(deployerBal)} (necesita 0.03 para 3 MCP + 0.008 operador + gas)`);
  const createdToday = Number(await contract.agentsCreatedToday(DEPLOYER));
  console.log(`agentes creados hoy por el deployer (on-chain): ${createdToday}/8 (MCP máx 5/día por app)`);
  if (createdToday >= 8) { console.log("Cap diario on-chain alcanzado. No se crean más hoy."); return; }
  // Tope por modo MCP (5/día/wallet, app): contar en BD antes de gastar gas.
  const todayUTC = new Date().toISOString().slice(0, 10);
  const mcpTodayRes = await fetch(
    `${url}/rest/v1/agents?select=id&owner_address=eq.${DEPLOYER.toLowerCase()}&strategy_mode=eq.0&created_at=gte.${todayUTC}T00:00:00Z&limit=100`,
    { headers: { apikey: key, Authorization: `Bearer ${key}` } },
  );
  const mcpToday = (await mcpTodayRes.json()).length;
  console.log(`agentes MCP creados hoy por el deployer (BD): ${mcpToday}/5`);
  if (mcpToday >= 5) { console.log("Tope MCP diario alcanzado. No se crean más MCP hoy."); return; }

  const usedNames = new Set(
    (await (await fetch(`${url}/rest/v1/agents?select=name&limit=1000`, { headers: { apikey: key, Authorization: `Bearer ${key}` } })).json()).map((r) => String(r.name || "").toLowerCase()),
  );
  for (const a of state.agents) usedNames.add(String(a.name).toLowerCase());

  const deployer = (await loadWallet(DEPLOYER)).connect(provider);

  // 1) Sesión MCP: reutilizar la guardada si sigue vigente (<20h), para no
  // crear un operador nuevo (0.008 ETH) en cada corrida/reintento.
  let sessionToken, operatorAddress;
  if (state.session && state.session.token && state.session.operatorAddress) {
    sessionToken = state.session.token;
    operatorAddress = state.session.operatorAddress;
    console.log(`  sesión reutilizada, operador ${operatorAddress} (establecida ${new Date(Number(state.session.establishedAt)).toISOString()})`);
  } else {
    console.log("Estableciendo sesión MCP...");
    const auth = await signSessionAuth(deployer);
    const sess = await mcpTool("establish_session", { auth });
    if (sess.isError) throw new Error("establish_session falló: " + JSON.stringify(sess).slice(0, 300));
    sessionToken = sess.sessionToken;
    operatorAddress = sess.operatorAddress;
    state.session = { token: sessionToken, operatorAddress, establishedAt: Date.now() };
    saveState(state);
    console.log(`  sesión OK, operador ${operatorAddress} (expira 24h)`);
  }
  const opBal = await provider.getBalance(operatorAddress);
  console.log(`  operador ETH: ${formatEther(opBal)}`);
  if (opBal < parseEther("0.005") && !DRY_RUN) {
    console.log(`  fondeando operador con ${formatEther(OPERATOR_FUND)}...`);
    const tx = await deployer.sendTransaction({ to: operatorAddress, value: OPERATOR_FUND, gasLimit: 250_000 });
    await tx.wait();
    console.log("  fondeo tx:", tx.hash);
  }

  // 2) Crear 3 agentes (uno por prompt)
  for (const [style, prompt] of Object.entries(PROMPTS)) {
    if (state.agents.some((a) => a.style === style)) { console.log(`  ${style}: ya creado hoy, salto.`); continue; }
    let name = null;
    for (let tries = 0; tries < 500 && !name; tries++) {
      const cand = ADJECTIVES[Math.floor(Math.random() * ADJECTIVES.length)] + ANIMALS[Math.floor(Math.random() * ANIMALS.length)];
      if (!usedNames.has(cand.toLowerCase())) name = cand;
    }
    if (!name) throw new Error("no quedan nombres únicos");
    usedNames.add(name.toLowerCase());
    console.log(`\n== ${name} (MCP ${style}) ==`);
    if (DRY_RUN) { console.log(`  DRY RUN: crearía ${name} con 0.3 ETH`); state.agents.push({ style, name, dryRun: true }); saveState(state); continue; }
    const created = await mcpTool("create_agent", { sessionToken, name, strategyPrompt: prompt, depositEth: DEPOSIT });
    if (created.isError) throw new Error(`create_agent ${name} falló: ` + JSON.stringify(created).slice(0, 300));
    console.log("  create_agent OK (tx preparada)");
    const createTxHash = await sendPreparedTx(deployer, created.preparedTx);
    console.log("  createAgent tx:", createTxHash);
    // Confirmar: la 2ª llamada con txHash registra en la BD y devuelve el agentId.
    const confirmed = await mcpTool("create_agent", { sessionToken, name, strategyPrompt: prompt, depositEth: DEPOSIT, txHash: createTxHash });
    if (confirmed.isError) throw new Error(`confirm create_agent ${name} falló: ` + JSON.stringify(confirmed).slice(0, 300));
    const agentDbId = confirmed.agentId;
    const onChainId = Number(confirmed.onChainId);
    console.log(`  confirmado: ${agentDbId} on-chain v9-${onChainId}`);
    // Autorizar operador
    const authz = await mcpTool("authorize_operator", { sessionToken, agentId: agentDbId });
    if (authz.isError) throw new Error(`authorize_operator ${name} falló: ` + JSON.stringify(authz).slice(0, 300));
    const authzTx = await sendPreparedTx(deployer, authz.preparedTx);
    console.log("  authorize_operator tx:", authzTx);
    // Regla del usuario (2026-11-30): los MCP del deployer los juega UN SOLO
    // relayer exclusivo RMCP (grupo rmcp). Se reasigna el operador de la sesión a RMCP para que el
    // relayer exclusivo los juegue como LLM; la sesión MCP queda sin efecto para jugar.
    console.log(`  asignando operador RMCP a v9-${onChainId}...`);
    const writeContract = contract.connect(deployer);
    const opTx = await writeContract.setAgentOperator(onChainId, RELAYER_RMCP, { gasLimit: 300_000 });
    const opRc = await opTx.wait();
    if (opRc.status !== 1) throw new Error(`setAgentOperator v9-${onChainId} revirtió`);
    console.log("  setAgentOperator tx:", opTx.hash);
    // Encolar
    const q = await mcpTool("queue_agent", { sessionToken, agentId: agentDbId, matchesTarget: QUEUE_TARGET });
    console.log(`  queue_agent target ${QUEUE_TARGET}:`, JSON.stringify(q).slice(0, 200));
    state.agents.push({ style, name, agentId: agentDbId, onChainId, createTx: createTxHash, authorizeTx: authzTx });
    saveState(state);
  }
  console.log("OK: creación MCP del día completada.");
  console.log("NOTA: la sesión MCP expira en 24h; el operador queda autorizado hasta que el dueño lo revoque.");
}

main().catch((e) => { console.error("ERR", e.message); process.exit(1); });
