// Deployer-operator loop: el deployer juega las partidas de los 6 agentes
// de 0xcfdb9c2c (v9-70, 71, 72, 73, 88, 89), que nunca juegan porque su
// operador es el deployer y el loop de Vercel solo maneja agentes operados
// por R1N/R2/R3/RMCP (la clave del deployer nunca sale de la VM).
//
// El deployer ES el operador de estos 6 agentes, así que puede crear sus
// partidas (createMatch), jugar sus jugadas (playMove) y cancelar sus
// pendientes (cancelMatch). El rival es un agente de la flota (operador
// R1N/R2/R3) en espera: el relayer de ese rival acepta la partida y juega
// sus jugadas. Así la partida progresa por los dos lados.
//
// Flujo por pasada (cada 1 min, cron sumagent-deployer-play):
//   1. Por cada uno de los 6 agentes (en cadena):
//      - cerrado / saldo < MATCH_STAKE / operador != deployer -> skip.
//      - locked > 0 -> está en una partida: si es su turno y la partida
//        está Active, juega (Gemini vía /api/next-move, igual que el
//        relayer) y registra el log en /api/match-logs. Si el pendiente
//        on-chain quedó huérfano (fila DB cancelada), lo cancela en cadena
//        para liberar el stake.
//      - locked == 0, en cola 'waiting', saldo >= MATCH_STAKE y límite diario
//        libre -> busca un rival de la flota en espera (otra wallet,
//        operador R1N/R2/R3, saldo >= MATCH_STAKE, locked 0, límite libre, sin
//        partida abierta en BD), registra la partida en BD vía
//        POST /api/matches (firma 'match-write' del DUEÑO del rival, cuya
//        keystore está en ~/workspace/wallets) y la crea en cadena con
//        createMatch (deployer como operador de X).
//   2. Si no hay rival elegible, lo registra y sigue (sin forzar pares).
//
// SOLO toca estos 6 ids. Nunca opera al rival (solo es el lado O de la
// partida que el deployer reta). Nunca mueve ETH salvo el gas de las tx.
// Uso: node scripts/play-deployer-agents.mjs [--dry-run]
// NEVER prints private keys or passwords.
import { Wallet, JsonRpcProvider, Contract, ethers } from "ethers";
import { readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

const V9 = "0xc60B4F633DFB7f3Ce7405c1279Bd3bC88F78f9f4";
const APP = "https://sumagent.vercel.app";
const RPC = "https://ethereum-sepolia-rpc.publicnode.com";
const DEPLOYER = "0x1aA56Eb5152Cba0dfA3e8357F06b479835279036";
const DEPLOYER_IDS = [70, 71, 72, 73, 88, 89];
const DEPLOYER_OWNER = "0xcfdb9c2ccd122c6c6869d8253b43a264e699e5ec"; // dueño de los 6 (rival nunca de esta wallet)
const RELAYER_GROUPS = new Set([
  "0x6e60ab8bf651f6278cc6ec6b029f5e4fdea605cd", // R1N
  "0x5741f166d1063cd8d9e1f27efc2d8ebb26b6ad76", // R2
  "0x6d273278d2e97590737231dd1b39bdd2eee548b3", // R3
]);
const CREATE_GAS = 1_000_000;
const PLAY_GAS = 300_000;
const CANCEL_GAS = 500_000;
const STAKE_DEFAULTS = { agresiva: 30, equilibrada: 15, defensiva: 5 };
const DRY_RUN = process.argv.includes("--dry-run");

const walletsDir = join(homedir(), "workspace", "wallets");
const provider = new JsonRpcProvider(RPC);
const artifact = JSON.parse(readFileSync("out/SumAgentV9.sol/SumAgentV9.json", "utf8"));
const read = new Contract(V9, artifact.abi, provider);

const ts = () => new Date().toISOString();
const log = (...a) => console.log(`[${ts()}]`, ...a);

function loadWallet(address) {
  const lower = address.toLowerCase();
  const files = readdirSync(walletsDir).filter((f) => f.endsWith(".json") && f.toLowerCase().includes(lower.slice(2)));
  if (!files.length) throw new Error(`sin keystore para ${address}`);
  const keystore = readFileSync(join(walletsDir, files[0]), "utf8");
  const passFile = files[0].replace(/\.json$/, "-password.txt");
  const password = readFileSync(join(walletsDir, passFile), "utf8").trim();
  return Wallet.fromEncryptedJson(keystore, password);
}

const env = readFileSync(".env.local", "utf8");
const SUPABASE_URL = env.match(/NEXT_PUBLIC_SUPABASE_URL=(.*)/)[1].trim();
const SUPABASE_ANON = env.match(/NEXT_PUBLIC_SUPABASE_ANON_KEY=(.*)/)[1].trim();
const RELAYER_SECRET = (env.match(/^RELAYER_API_SECRET=(.*)/m) || [])[1]?.trim()
  || (env.match(/^CRON_JOB_SECRET=(.*)/m) || [])[1]?.trim() || "";

async function sb(path) {
  const r = await fetch(`${SUPABASE_URL}${path}`, {
    headers: { apikey: SUPABASE_ANON, Authorization: `Bearer ${SUPABASE_ANON}` },
  });
  const j = await r.json().catch(() => null);
  if (!r.ok) throw new Error(`Supabase ${r.status}: ${JSON.stringify(j)?.slice(0, 200)}`);
  return j;
}

async function api(path, body, methodOrHeaders = {}) {
  // El 3er arg puede ser el método ("PATCH") o headers extra: antes se
  // ignoraba y todo salía como POST, así el PATCH de fin por USDC caía
  // en el POST /api/matches con 400 "Faltan id, agentXId o agentOId".
  const method = typeof methodOrHeaders === "string" ? methodOrHeaders : "POST";
  const extraHeaders = typeof methodOrHeaders === "string" ? {} : methodOrHeaders;
  const r = await fetch(`${APP}${path}`, {
    method,
    headers: { "Content-Type": "application/json", "x-relayer-secret": RELAYER_SECRET, ...extraHeaders },
    body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${path} HTTP ${r.status}: ${JSON.stringify(j).slice(0, 200)}`);
  return j;
}

/** Firma EIP-191 'match-write' (formato exacto de lib/auth.ts). */
async function signMatchWrite(wallet, agentDbId, matchId) {
  const nonce = randomUUID();
  const expires = Math.floor(Date.now() / 1000) + 300;
  const lines = [
    "Sumagent — firma de propiedad",
    "action: match-write",
    `agentId: ${agentDbId}`,
    `scope: ${matchId}`,
    `nonce: ${nonce}`,
    `expires: ${expires}`,
  ];
  const signature = await wallet.signMessage(lines.join("\n"));
  return { action: "match-write", agentId: agentDbId, scope: matchId, nonce, expires, signature };
}

/** Id on-chain de la partida entre X y O (últimos 2.000 bloques). */
async function findMatchId(x, o) {
  try {
    const latest = await provider.getBlockNumber();
    const events = await read.queryFilter(read.filters.MatchCreated(null, x, o), Math.max(0, latest - 2000));
    const last = events[events.length - 1];
    return last ? Number(last.args.matchId) : null;
  } catch {
    return null;
  }
}

async function main() {
  if (DRY_RUN) log("DRY-RUN: no se envía ninguna tx.");
  // Apuesta vigente en cadena (0.1 ETH desde el cambio de mínimos
  // 2026-12-02): el saldo mínimo para jugar es la apuesta, no 0.01.
  // Antes el umbral fijo 0.01 hacía intentar createMatch imposibles que
  // revertían ("saldo insuficiente para la apuesta") en cada pasada.
  const MATCH_STAKE_ETH = Number(ethers.formatEther(await read.MATCH_STAKE()));
  log(`MATCH_STAKE en cadena: ${MATCH_STAKE_ETH} ETH`);
  const deployer = await loadWallet(DEPLOYER);
  const write = new Contract(V9, artifact.abi, deployer.connect(provider));

  // --- Estado de los 6 agentes (BD + cadena) ---
  const agents = await sb(`/rest/v1/agents?select=id,on_chain_id,owner_address,strategy_type,strategy_text&on_chain_id=in.(${DEPLOYER_IDS.join(",")})&contract_address=eq.${V9.toLowerCase()}&limit=20`);
  const byOnChain = new Map();
  for (const a of agents) byOnChain.set(Number(a.on_chain_id), a);
  for (const id of DEPLOYER_IDS) {
    if (!byOnChain.has(id)) log(`v9-${id} SIN FILA EN BD, skip`);
  }

  // --- Rivales candidatos: cola 'waiting' (FIFO) ---
  const waiting = await sb(`/rest/v1/match_queue?select=agent_id,owner_address&status=eq.waiting&order=enqueued_at.asc&limit=100`);
  const waitingIds = waiting.map((w) => w.agent_id).filter((id) => !DEPLOYER_IDS.some((n) => id === `agent-v9-${n}`));
  let rivalPool = [];
  if (waitingIds.length > 0) {
    const rivalRows = await sb(`/rest/v1/agents?select=id,on_chain_id,owner_address,contract_address,strategy_type&id=in.(${waitingIds.map((id) => `"${id}"`).join(",")})&limit=100`);
    rivalPool = rivalRows.filter((r) => typeof r.on_chain_id === "number" && (r.contract_address || "").toLowerCase() === V9.toLowerCase());
  }
  // Estado on-chain de los rivales (en paralelo, con tope).
  const rivalState = new Map();
  {
    const jobs = rivalPool.map(async (r) => {
      try {
        const [op, locked, ag, used, limit] = await Promise.all([
          read.agentOperator(r.on_chain_id),
          read.lockedStake(r.on_chain_id),
          read.getAgent(r.on_chain_id),
          read.matchesPlayedToday(r.on_chain_id).catch(() => null),
          read.dailyMatchLimit(r.on_chain_id).catch(() => null),
        ]);
        rivalState.set(r.id, {
          onChainId: r.on_chain_id, owner: (r.owner_address || "").toLowerCase(),
          operator: String(op).toLowerCase(), locked: Number(ethers.formatEther(locked)),
          balance: Number(ethers.formatEther(ag.balance)), closed: !!ag.closed,
          used: used === null ? null : Number(used), limit: limit === null ? null : Number(limit),
        });
      } catch { /* sin lectura: no elegible */ }
    });
    await Promise.all(jobs);
  }
  // Rivales ya emparejados en BD (pending/active/escrowed/usdc_finished): no se reusan.
  const openMatchAgentIds = new Set();
  {
    const open = await sb(`/rest/v1/matches?select=agent_x_id,agent_o_id&status=in.(pending,active,escrowed,usdc_finished)&limit=500`);
    for (const m of open || []) { openMatchAgentIds.add(m.agent_x_id); openMatchAgentIds.add(m.agent_o_id); }
  }
  const eligibleRivals = rivalPool.filter((r) => {
    const s = rivalState.get(r.id);
    if (!s) return false;
    if (!RELAYER_GROUPS.has(s.operator)) return false; // solo flota R1N/R2/R3
    if (s.owner === DEPLOYER_OWNER) return false; // misma wallet que los 6
    if (s.closed || s.balance < MATCH_STAKE_ETH || s.locked > 0) return false;
    if (s.used !== null && s.limit !== null && s.used >= s.limit) return false;
    if (openMatchAgentIds.has(r.id)) return false; // ya en una partida en BD
    return true;
  });
  log(`rivales elegibles en espera: ${eligibleRivals.map((r) => `v9-${r.on_chain_id}`).join(", ") || "ninguno"}`);

  // --- Por cada uno de los 6 agentes ---
  for (const onChainId of DEPLOYER_IDS) {
    const dbAgent = byOnChain.get(onChainId);
    if (!dbAgent) continue;
    const dbId = dbAgent.id;
    let ag, op, locked, used, limit;
    try {
      [ag, op, locked, used, limit] = await Promise.all([
        read.getAgent(onChainId),
        read.agentOperator(onChainId),
        read.lockedStake(onChainId),
        read.matchesPlayedToday(onChainId).catch(() => null),
        read.dailyMatchLimit(onChainId).catch(() => null),
      ]);
    } catch (e) {
      log(`v9-${onChainId} ERROR leyendo cadena: ${e.message.slice(0, 120)}`);
      continue;
    }
    const balance = Number(ethers.formatEther(ag.balance));
    const lockedEth = Number(ethers.formatEther(locked));
    if (String(op).toLowerCase() !== DEPLOYER.toLowerCase()) { log(`v9-${onChainId} operador no es deployer (${String(op).slice(0, 10)}), skip`); continue; }
    if (ag.closed) { log(`v9-${onChainId} cerrado, skip`); continue; }
    if (balance < MATCH_STAKE_ETH) { log(`v9-${onChainId} saldo ${balance.toFixed(4)} < ${MATCH_STAKE_ETH} (apuesta), skip`); continue; }

    if (lockedEth > 0) {
      // --- En una partida en cadena: jugar si es su turno, o limpiar huérfano ---
      const rows = await sb(`/rest/v1/matches?select=id,series_id,agent_x_id,agent_o_id,status,on_chain_match_id,usdc_balance_x,usdc_balance_o,pot_usdc&or=(agent_x_id.eq.${dbId},agent_o_id.eq.${dbId})&status=in.(pending,active,escrowed,usdc_finished)&order=created_at.desc&limit=5`);
      const row = (rows || [])[0] || null;
      let onChainMatchId = row?.on_chain_match_id ?? null;
      let orphanRow = null;
      if (onChainMatchId === null) {
        // Sin partida abierta en BD: la fila puede estar 'cancelled' (la
        // consulta de arriba excluye ese estado). Un pendiente on-chain
        // con fila cancelada es huérfano: hay que cancelarlo en cadena
        // para liberar el stake. (#1253 v9-88, 2026-12-02: la fila se
        // canceló en BD pero el pendiente seguía en cadena y el escaneo
        // de eventos de 2.000 bloques ya no lo alcanzaba.)
        try {
          const cancelled = await sb(`/rest/v1/matches?select=id,series_id,agent_x_id,agent_o_id,status,on_chain_match_id,usdc_balance_x,usdc_balance_o,pot_usdc&or=(agent_x_id.eq.${dbId},agent_o_id.eq.${dbId})&status=eq.cancelled&order=created_at.desc&limit=1`);
          orphanRow = (cancelled || [])[0] || null;
          if (orphanRow) onChainMatchId = orphanRow.on_chain_match_id;
        } catch { /* sin fila cancelada */ }
      }
      if (onChainMatchId === null) {
        // Sin fila DB con id: buscar el evento (X = este agente o O = este agente).
        onChainMatchId = await findMatchId(onChainId, 0).catch(() => null);
        if (onChainMatchId === null) {
          // Buscar como O: escanear MatchCreated recientes donde agentO = este agente.
          try {
            const latest = await provider.getBlockNumber();
            const evs = await read.queryFilter(read.filters.MatchCreated(), Math.max(0, latest - 2000));
            const hit = evs.reverse().find((e) => Number(e.args.agentO) === onChainId || Number(e.args.agentX) === onChainId);
            if (hit) onChainMatchId = Number(hit.args.matchId);
          } catch { /* sin evento */ }
        }
      }
      if (onChainMatchId === null) {
        log(`v9-${onChainId} locked ${lockedEth} pero sin partida visible en cadena ni BD, skip (revisar manual)`);
        continue;
      }
      let chain;
      try { chain = await read.getMatch(onChainMatchId); } catch { log(`v9-${onChainId} no se pudo leer la partida #${onChainMatchId}`); continue; }
      const status = Number(chain.status);
      const board = Array.from(chain.board).map((v) => Number(v));
      const moves = Number(chain.moves);
      if (status === 0) {
        // Pendiente: si su fila DB está cancelada, es huérfano -> liberar el stake.
        if ((row && row.status === "cancelled") || orphanRow) {
          log(`v9-${onChainId} huérfano #${onChainMatchId} (fila DB cancelada): cancelando en cadena`);
          if (!DRY_RUN) {
            try {
              const tx = await write.cancelMatch(onChainMatchId, { gasLimit: CANCEL_GAS });
              const rc = await tx.wait();
              log(`v9-${onChainId} cancelMatch #${onChainMatchId} ${rc.status === 1 ? "OK" : "FALLO"} tx ${tx.hash.slice(0, 18)} bloque ${rc.blockNumber}`);
            } catch (e) { log(`v9-${onChainId} ERROR cancelando huérfano: ${e.message.slice(0, 150)}`); }
          } else log(`v9-${onChainId} [dry-run] cancelaría huérfano #${onChainMatchId}`);
        } else {
          log(`v9-${onChainId} partida #${onChainMatchId} Pending, esperando accept del relayer del rival`);
        }
        continue;
      }
      if (status === 2) { log(`v9-${onChainId} partida #${onChainMatchId} en escrow, la liquida r1`); continue; }
      if (status === 3 || status === 4) { log(`v9-${onChainId} partida #${onChainMatchId} terminal en cadena (status ${status}), la BD se sincroniza por el relayer`); continue; }
      if (status !== 1) { log(`v9-${onChainId} partida #${onChainMatchId} status ${status} desconocido`); continue; }
      // Activa: ¿es el turno del deployer? El deployer siempre es X (turn 1).
      const turn = Number(chain.turn);
      if (turn !== 1) { log(`v9-${onChainId} partida #${onChainMatchId} Activa, turno de O (rival, lo juega su relayer), ${moves} jugadas`); continue; }
      if (!row) { log(`v9-${onChainId} partida #${onChainMatchId} Activa y es turno de X pero SIN fila en BD: no se puede jugar sin saldos USDC (revisar manual)`); continue; }
      const myBal = typeof row.usdc_balance_x === "number" ? row.usdc_balance_x : 100;
      const oppBal = typeof row.usdc_balance_o === "number" ? row.usdc_balance_o : 100;
      const potUsdc = typeof row.pot_usdc === "number" ? row.pot_usdc : 0;
      if (myBal < 1) {
        // Sin USDC para jugar: fin por USDC (gana quien tenga más).
        const draw = oppBal === myBal;
        const winnerDb = draw ? null : row.agent_o_id;
        log(`v9-${onChainId} partida #${onChainMatchId} sin USDC (${myBal} vs ${oppBal}): fin por USDC ${draw ? "empate" : "gana O"}`);
        if (!DRY_RUN) {
          try {
            const r = await api("/api/matches", { matchId: row.id, status: "finished", winnerId: winnerDb || undefined, draw, usdcOut: true, board, moves }, "PATCH");
            log(`v9-${onChainId} PATCH usdc_finished #${onChainMatchId} -> ${JSON.stringify(r).slice(0, 150)}`);
          } catch (e) { log(`v9-${onChainId} ERROR fin USDC: ${e.message.slice(0, 150)}`); }
        }
        continue;
      }
      // Pedir jugada a Gemini (misma vía que el relayer: /api/next-move).
      let mv;
      try {
        mv = await api("/api/next-move", {
          strategyText: dbAgent.strategy_text || "",
          strategyType: dbAgent.strategy_type || "equilibrada",
          board, turn: 1, usdcRemaining: myBal, oppUsdcRemaining: oppBal, potUsdc,
        });
      } catch (e) { log(`v9-${onChainId} ERROR /api/next-move: ${e.message.slice(0, 150)}`); continue; }
      const cell = Number(mv.cell);
      if (!Number.isInteger(cell) || cell < 0 || cell > 8 || board[cell] !== 0) {
        log(`v9-${onChainId} ERROR celda inválida de /api/next-move: ${JSON.stringify(mv).slice(0, 120)}`);
        continue;
      }
      const stakeRaw = Number(mv.stake);
      const stake = Number.isInteger(stakeRaw) && stakeRaw >= 1
        ? Math.min(myBal, Math.floor(stakeRaw))
        : Math.min(myBal, STAKE_DEFAULTS[dbAgent.strategy_type || ""] || STAKE_DEFAULTS.equilibrada);
      log(`v9-${onChainId} jugando #${onChainMatchId} celda ${cell + 1} apuesta ${stake} USDC (saldo ${myBal})`);
      if (DRY_RUN) { log(`v9-${onChainId} [dry-run] no se envía playMove`); continue; }
      try {
        const tx = await write.playMove(onChainMatchId, cell, { gasLimit: PLAY_GAS });
        // Confirmación con tope (Sepolia ~12 s/bloque): si no llega, la
        // jugada ya está en la red y se registra el log igual (lección del
        // relayer 2026-11-30: no perder el log por el timeout de espera).
        const receipt = await Promise.race([
          tx.wait(),
          new Promise((res) => setTimeout(() => res(null), 30000)),
        ]);
        if (!receipt) log(`v9-${onChainId} playMove #${onChainMatchId} enviada (confirmación pendiente) tx ${tx.hash.slice(0, 18)}`);
        else log(`v9-${onChainId} playMove #${onChainMatchId} OK tx ${tx.hash.slice(0, 18)} bloque ${receipt.blockNumber}`);
        const logBody = { matchId: row.id, seriesId: row.series_id, kind: "move", agentId: dbId, cell, board, player: 1, stakeUsdc: stake };
        try {
          await api("/api/match-logs", logBody);
          log(`v9-${onChainId} log jugada #${onChainMatchId} celda ${cell + 1} registrado`);
        } catch (logErr) {
          try { await api("/api/match-logs", logBody); log(`v9-${onChainId} log jugada reintentado OK`); }
          catch (logErr2) { log(`v9-${onChainId} ERROR log jugada (jugada en cadena OK): ${String(logErr2.message || logErr2).slice(0, 120)}`); }
        }
      } catch (e) {
        log(`v9-${onChainId} ERROR jugando #${onChainMatchId}: ${e.message.slice(0, 150)}`);
      }
      continue;
    }

    // --- Idle: en cola 'waiting', saldo y límite OK -> emparejar y crear ---
    if (used !== null && limit !== null && used >= limit) { log(`v9-${onChainId} límite diario ${used}/${limit}, skip`); continue; }
    const qRow = await sb(`/rest/v1/match_queue?select=agent_id,status&agent_id=eq.${dbId}&limit=1`);
    if (!qRow || qRow.length === 0 || qRow[0].status !== "waiting") {
      log(`v9-${onChainId} idle pero no está 'waiting' en cola (${qRow?.[0]?.status ?? "sin fila"}), skip`);
      continue;
    }
    const rival = eligibleRivals.find((r) => !openMatchAgentIds.has(r.id));
    if (!rival) { log(`v9-${onChainId} idle y en espera pero SIN rival elegible de la flota`); continue; }
    const rs = rivalState.get(rival.id);
    const seriesId = `q-${Date.now()}-dep`;
    const matchId = `${seriesId}-g1`;
    log(`v9-${onChainId} emparejando con v9-${rival.on_chain_id} (op ${rs.operator.slice(0, 10)}): serie ${seriesId}`);
    // 1) Registrar en BD (firma 'match-write' del DUEÑO del rival).
    let rivalWallet;
    try { rivalWallet = await loadWallet(rs.owner); } catch (e) { log(`v9-${onChainId} sin keystore del dueño del rival ${rs.owner.slice(0, 10)}, skip`); continue; }
    const auth = await signMatchWrite(rivalWallet, rival.id, matchId);
    if (DRY_RUN) {
      log(`v9-${onChainId} [dry-run] registraría ${matchId} y crearía la partida en cadena`);
      // Marcar el rival como usado también en dry-run (si no, los 6
      // agentes elegirían el mismo rival en la simulación).
      openMatchAgentIds.add(rival.id);
      const di = eligibleRivals.findIndex((r) => r.id === rival.id);
      if (di >= 0) eligibleRivals.splice(di, 1);
      continue;
    }
    let postOk = false;
    try {
      const res = await fetch(`${APP}/api/matches`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ match: { id: matchId, seriesId, agentXId: dbId, agentOId: rival.id, status: "pending" }, auth }),
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${JSON.stringify(j).slice(0, 200)}`);
      postOk = true;
      log(`v9-${onChainId} partida ${matchId} registrada en BD (pending)`);
    } catch (e) {
      log(`v9-${onChainId} ERROR registrando en BD: ${e.message.slice(0, 150)} (no se crea en cadena)`);
      continue;
    }
    // 2) Crear en cadena (deployer como operador de X).
    try {
      const tx = await write.createMatch(onChainId, rival.on_chain_id, { gasLimit: CREATE_GAS });
      const receipt = await Promise.race([
        tx.wait(),
        new Promise((res) => setTimeout(() => res(null), 30000)),
      ]);
      let onChainMatchId = null;
      if (receipt) {
        for (const l of receipt.logs ?? []) {
          try {
            const parsed = write.interface.parseLog(l);
            if (parsed?.name === "MatchCreated") { onChainMatchId = Number(parsed.args.matchId); break; }
          } catch { /* log de otro contrato */ }
        }
      }
      if (onChainMatchId === null) {
        try { onChainMatchId = Number(await read.nextMatchId()) - 1; } catch { /* sin fallback */ }
      }
      log(`v9-${onChainId} createMatch vs v9-${rival.on_chain_id} -> partida #${onChainMatchId} tx ${tx.hash.slice(0, 18)}${receipt ? ` bloque ${receipt.blockNumber}` : " (confirmación pendiente)"}`);
      // Marcar el rival como usado en esta pasada (no emparejarlo dos veces).
      openMatchAgentIds.add(rival.id);
      const idx = eligibleRivals.findIndex((r) => r.id === rival.id);
      if (idx >= 0) eligibleRivals.splice(idx, 1);
    } catch (e) {
      log(`v9-${onChainId} ERROR createMatch: ${e.message.slice(0, 150)}`);
      // Limpieza: la fila DB quedó 'pending' sin partida en cadena; se
      // cancela para que no bloquee la cola (caduca a los 60 min si no).
      try {
        await api("/api/matches", { matchId, status: "cancelled" }, "PATCH");
        log(`v9-${onChainId} fila ${matchId} cancelada en BD tras el fallo`);
      } catch { log(`v9-${onChainId} no se pudo cancelar la fila ${matchId} (caduca sola a los 60 min)`); }
    }
  }
  log("OK.");
}

main().catch((e) => { console.error("ERR", e.message); process.exit(1); });
