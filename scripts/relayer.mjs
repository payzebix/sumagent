// Relayer de Sumagent v6+v7+v8+v9 — juega las partidas por los agentes que lo
// nombraron operador (setAgentOperator al entrar en cola, UNA sola firma).
//
// Lo corre un cron cada 1 min con flock (una sola instancia a la vez):
//   flock -n /tmp/sumagent-relayer.lock node scripts/relayer.mjs
//
// En cada pasada:
//  1) Partidas 'pending' en Supabase con los DOS operadores en el relayer:
//     createMatch (retador) + acceptMatch (retado) y marca la partida
//     'active' con su on_chain_match_id.
//  2) Partidas 'active' en cadena: lee el estado, pide la jugada a
//     /api/next-move (la IA con la estrategia del agente en turno) y
//     firma playMove. Al terminar, marca 'finished' vía PATCH /api/matches:
//     la sesión avanza sola, los agentes vuelven a la cola y la ruta misma
//     re-empareja si ya hay rival.
//  2b) Partidas v7/v8/v9 en escrow ('escrowed' o 'usdc_finished' en BD, status 2
//     en cadena): pide el veredicto a POST /api/audit (1 llamada Gemini en
//     el servidor), liquida con settleMatch como auditor y marca 'finished'
//     vía PATCH /api/matches. Si venció el escrowDeadline, settleDefault
//     paga al ganador provisional. Si la auditoría no responde (503), la
//     partida queda en escrow y se reintenta en la próxima pasada.
//  3) Limpieza: partidas pendientes en cadena con más de 60 min (o ya
//     canceladas en la BD) se cancelan on-chain para liberar el stake.
//
// CONTRATOS: el relayer es consciente del contrato POR PARTIDA (v6, v7, v8 y v9):
// cada partida usa el contrato de sus agentes (agents.contract_address;
// los dos deben coincidir o la partida se salta). v6: status 2 = Finished
// (pago inmediato, flujo de siempre). v7/v8/v9: status 2 = Escrowed (no se
// paga nada hasta la auditoría + settleMatch) y status 4 = Settled. Los
// artefactos de todos los contratos se cargan de out/.
//
// SEGURIDAD — el relayer SOLO llama createMatch / acceptMatch / playMove /
// cancelMatch, y SOLO cuando el operador en cadena de los agentes es él.
// Nunca llama withdraw, closeAgent, topUp ni setAgentActive: no puede
// tocar los fondos de ningún agente salvo a través de las apuestas de las
// partidas (0.01 ETH por partida, el juego en sí). Si un dueño revoca el
// operador a mitad de partida, el relayer deja de jugarla.
// NO reclama timeouts: el claimTimeout del contrato premia al jugador en
// turno (el que se quedó parado) y esa decisión es del dueño, no del relayer.
// (Excepción separada: scripts/claim_usdc_timeouts_v7/v8/v9.mjs, solo para
// partidas v7/v8/v9 'usdc_finished' y solo cuando el relayer es el operador del
// RIVAL; no es parte de este relayer.)
// NEVER prints private keys or passwords.
import { Wallet, JsonRpcProvider, Contract } from 'ethers';
import { readFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const RPC = 'https://ethereum-sepolia-rpc.publicnode.com';
const APP = process.env.SUMAGENT_APP_URL || 'https://sumagent.vercel.app';
const PENDING_TIMEOUT_MIN = 60;

function loadEnv() {
  const env = { ...process.env };
  const file = join(ROOT, '.env.local');
  if (existsSync(file)) {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m && !(m[1] in env)) env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }
  return env;
}

const env = loadEnv();
const SUPABASE_URL = (env.NEXT_PUBLIC_SUPABASE_URL || '').trim();
const SUPABASE_ANON = (env.NEXT_PUBLIC_SUPABASE_ANON_KEY || '').trim();
const CONTRACT_ADDRESS = (env.NEXT_PUBLIC_SUMAGENT_CONTRACT || '').trim();
// Contrato v7 (escrow + auditoría). El relayer ES el auditor (deployer).
const V7_ADDRESS = '0x4B68Ce150E9f5e0040953bc05194872cC602B735';
// Contrato v8 (escrow + auditoría, igual que v7): también se trata como
// "v7" (isV7) para el flujo de escrow/liquidación.
const V8_ADDRESS = '0x497f7f785036ce0Ed914A8995686E280961D3893';
// Contrato v9 (escrow + auditoría, igual que v7/v8, + parámetros ajustables
// y freeBalance corregido): también se trata como "v7" (isV7) para el flujo
// de escrow/liquidación. El auditor sigue siendo el deployer y liquida
// todos los grupos.
const V9_ADDRESS = '0xc60B4F633DFB7f3Ce7405c1279Bd3bC88F78f9f4';
const SETTLE_GAS_LIMIT = 500_000; // settleMatch / settleDefault / claimTimeout (medido ≤283k en v7)
// Relayer de ESTA instancia: 1 relayer por estrategia (agresiva=relayer 1
// deployer, defensiva=relayer 2, equilibrada=relayer 3). Se configura por
// env: RELAYER_KEYSTORE = nombre del keystore en ~/workspace/wallets y
// RELAYER_ADDRESS = su dirección (por defecto, el deployer de siempre).
// Cada instancia solo activa/juega partidas de SU estrategia, porque solo
// es operador de esos agentes. Solo el auditor (deployer) liquida los
// escrows; los demás relayers saltan la liquidación.
const RELAYER_KEYSTORE = (env.RELAYER_KEYSTORE || '').trim();
const RELAYER_ADDRESS = (env.RELAYER_ADDRESS || env.NEXT_PUBLIC_RELAYER_ADDRESS || '').trim().toLowerCase();
// Secreto de servidor para la API (B-01/B-02): la API solo acepta
// `x-relayer-secret` para las transiciones que hace el relayer (PATCH
// /api/matches active/finished/cancelled, POST /api/match-logs y POST
// /api/queue/pair). Se lee de .env.local (RELAYER_API_SECRET); en Vercel
// lo pone el coordinador como variable de entorno. Nunca se imprime.
const RELAYER_API_SECRET = (env.RELAYER_API_SECRET || '').trim();

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

async function sbSelect(table, query) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${table}?${query}`, {
    headers: { apikey: SUPABASE_ANON, Authorization: `Bearer ${SUPABASE_ANON}` },
  });
  if (!res.ok) throw new Error(`Supabase ${table} HTTP ${res.status}`);
  return res.json();
}

async function api(path, body, method = 'POST') {
  const headers = { 'Content-Type': 'application/json' };
  // Secreto del relayer: sin él la API rechaza las escrituras (401).
  if (RELAYER_API_SECRET) headers['x-relayer-secret'] = RELAYER_API_SECRET;
  const res = await fetch(`${APP}${path}`, {
    method,
    headers,
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${path} HTTP ${res.status}: ${JSON.stringify(data).slice(0, 200)}`);
  return data;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Modo actualización programada: si está ON, no se activan partidas
// nuevas en esta pasada (las activas siguen jugándose y liquidándose).
// Sin tabla app_settings (migración pendiente) la lectura falla y el
// modo es OFF (degradación elegante, igual que en la app).
async function maintenanceModeOn() {
  try {
    const rows = await sbSelect('app_settings', 'select=value&key=eq.maintenance_mode');
    return rows[0]?.value?.enabled === true;
  } catch {
    return false;
  }
}

async function waitForMoves(contract, matchId, minMoves, tries = 12) {
  for (let i = 0; i < tries; i++) {
    try {
      const m = await contract.getMatch(matchId);
      if (Number(m.moves) >= minMoves) return m;
    } catch { /* reintento */ }
    await sleep(1000);
  }
  return contract.getMatch(matchId);
}

async function main() {
  if (!SUPABASE_URL || !SUPABASE_ANON) throw new Error('Falta NEXT_PUBLIC_SUPABASE_URL / NEXT_PUBLIC_SUPABASE_ANON_KEY en .env.local');
  if (!CONTRACT_ADDRESS) throw new Error('Falta NEXT_PUBLIC_SUMAGENT_CONTRACT en .env.local');
  if (!RELAYER_API_SECRET) log('AVISO sin RELAYER_API_SECRET en .env.local: la API rechazará las escrituras del relayer (401)');

  const walletsDir = join(homedir(), 'workspace', 'wallets');
  const ksName = RELAYER_KEYSTORE || 'sumagent-deployer-0x1aA56Eb5152Cba0dfA3e8357F06b479835279036.json';
  const ks = join(walletsDir, ksName);
  const pwFile = join(walletsDir, ksName.replace(/\.json$/, '-password.txt'));
  const provider = new JsonRpcProvider(RPC);
  const wallet = (await Wallet.fromEncryptedJson(readFileSync(ks, 'utf8'), readFileSync(pwFile, 'utf8').trim())).connect(provider);
  const relayerAddress = RELAYER_ADDRESS || wallet.address.toLowerCase();
  if (wallet.address.toLowerCase() !== relayerAddress) {
    throw new Error(`La keystore no es el relayer: ${wallet.address} != ${relayerAddress}`);
  }
  const artifact = JSON.parse(readFileSync(join(ROOT, 'out', 'SumAgent.sol', 'SumAgent.json'), 'utf8'));
  const artifactV7 = JSON.parse(readFileSync(join(ROOT, 'out', 'SumAgentV7.sol', 'SumAgentV7.json'), 'utf8'));
  const artifactV8 = JSON.parse(readFileSync(join(ROOT, 'out', 'SumAgentV8.sol', 'SumAgentV8.json'), 'utf8'));
  const artifactV9 = JSON.parse(readFileSync(join(ROOT, 'out', 'SumAgentV9.sol', 'SumAgentV9.json'), 'utf8'));
  // (Sin instancias globales: cada partida usa su contrato vía
  // contractsForAddress/contractsForAgents, con caché por pasada.)
  log(`relayer ${wallet.address} contrato ${CONTRACT_ADDRESS} (v7 ${V7_ADDRESS}) saldo ${await provider.getBalance(wallet.address).then((b) => (Number(b) / 1e18).toFixed(4))} ETH`);

  // Contratos por dirección (v6, v7, v8 y v9), con caché por pasada. Cada partida
  // usa el contrato de SUS agentes (agents.contract_address); el env solo
  // es el valor por defecto (v6) cuando el agente no lo tiene registrado.
  // v7, v8 y v9 son "escrow" (isV7=true): status 2 = Escrowed, se liquida con
  // settleMatch/settleDefault por el auditor. v6 paga inmediato.
  const contractCache = new Map();
  function contractsForAddress(address) {
    const key = String(address).toLowerCase();
    if (!contractCache.has(key)) {
      const isV8 = key === V8_ADDRESS.toLowerCase();
      const isV9 = key === V9_ADDRESS.toLowerCase();
      const isV7 = key === V7_ADDRESS.toLowerCase() || isV8 || isV9;
      const art = isV9 ? artifactV9 : isV8 ? artifactV8 : isV7 ? artifactV7 : artifact;
      contractCache.set(key, {
        address: String(address),
        isV7,
        contract: new Contract(address, art.abi, wallet),
        readContract: new Contract(address, art.abi, provider),
      });
    }
    return contractCache.get(key);
  }
  // Contrato de una partida por sus DOS agentes: deben coincidir (si no,
  // null y el llamante salta la partida). Sin contract_address en ambos,
  // cae al contrato del env (v6, comportamiento de siempre).
  function contractsForAgents(ax, ao) {
    const cx = typeof ax?.contract_address === 'string' && ax.contract_address.trim() ? ax.contract_address.trim() : null;
    const co = typeof ao?.contract_address === 'string' && ao.contract_address.trim() ? ao.contract_address.trim() : null;
    if (cx && co && cx.toLowerCase() !== co.toLowerCase()) return null;
    return contractsForAddress(cx || co || CONTRACT_ADDRESS);
  }

  // Agentes (para on_chain_id + estrategia) — se cachean por pasada.
  const agentCache = new Map();
  async function agentRow(dbId) {
    if (agentCache.has(dbId)) return agentCache.get(dbId);
    const rows = await sbSelect('agents', `select=id,on_chain_id,strategy_text,strategy_type,owner_address,contract_address&id=eq.${encodeURIComponent(dbId)}`);
    const row = rows[0] || null;
    agentCache.set(dbId, row);
    return row;
  }
  async function isOperator(readC, onChainId) {
    try {
      const op = await readC.agentOperator(onChainId);
      return String(op).toLowerCase() === relayerAddress;
    } catch {
      return false;
    }
  }

  // Solo el auditor del contrato puede liquidar un escrow (settleMatch /
  // settleDefault). El auditor es el deployer, así que solo el relayer 1
  // liquida; los relayers 2 y 3 saltan la liquidación (el relayer 1 la
  // hace por ellos). Se cachea por contrato y pasada.
  const auditorCache = new Map();
  async function isAuditor(mc) {
    const key = mc.address.toLowerCase();
    if (!auditorCache.has(key)) {
      try {
        const a = await mc.readContract.auditor();
        auditorCache.set(key, String(a).toLowerCase() === relayerAddress);
      } catch {
        auditorCache.set(key, false);
      }
    }
    return auditorCache.get(key);
  }

  // ---- Liquidación v7/v8/v9 de una partida en escrow (status 2 en cadena) ----
  // (a) Escrow vencido: settleDefault paga al ganador provisional.
  // (b) Si no: POST /api/audit (503 = el juez no está; se reintenta en la
  // próxima pasada, la partida sigue en escrow), settleMatch como auditor
  // y PATCH finished con el ganador final (o auditAllToFee si los dos
  // violaron). NUNCA reclama timeouts: el escrow solo se liquida así.
  async function settleEscrowed(m, chain, mc) {
    const onChainId = Number(m.on_chain_match_id);
    // Solo el auditor liquida: si este relayer no lo es, lo deja para el
    // relayer 1 (deployer, auditor) y no gasta gas en un revert.
    if (!(await isAuditor(mc))) {
      log(`skip escrow ${m.id}: este relayer no es auditor de ${mc.address} (lo liquida el relayer 1)`);
      return;
    }
    const ax = await agentRow(m.agent_x_id);
    const ao = await agentRow(m.agent_o_id);
    if (!ax?.on_chain_id || !ao?.on_chain_id) { log(`skip escrow ${m.id}: sin on_chain_id`); return; }
    const board = Array.from(chain.board).map((v) => Number(v));
    const moves = Number(chain.moves);
    const provisional = Number(chain.winnerAgent);
    const provisionalDb = provisional === 0 ? null : provisional === ax.on_chain_id ? m.agent_x_id : m.agent_o_id;
    const nowSec = Math.floor(Date.now() / 1000);
    const deadline = Number(chain.escrowDeadline || 0);
    if (deadline > 0 && nowSec >= deadline) {
      try {
        const tx = await mc.contract.settleDefault(onChainId, { gasLimit: SETTLE_GAS_LIMIT });
        await tx.wait();
        await api('/api/matches', { matchId: m.id, status: 'finished', winnerId: provisionalDb || undefined, draw: provisional === 0, board, moves, settleTxHash: tx.hash }, 'PATCH');
        await api('/api/match-logs', { matchId: m.id, seriesId: m.series_id, kind: provisional === 0 ? 'draw' : 'win', agentId: provisionalDb, board });
        await api('/api/match-logs', { matchId: m.id, seriesId: m.series_id, kind: 'game_end', agentId: provisionalDb, board, detail: provisional === 0 ? 'Empate (settleDefault tras vencer el escrow).' : `Ganó ${provisionalDb} (settleDefault tras vencer el escrow).` });
        log(`liquidada por defecto ${m.id} #${onChainId} ${provisional === 0 ? 'empate' : `gana ${provisionalDb}`}`);
      } catch (e) {
        log(`ERROR settleDefault ${m.id}:`, e instanceof Error ? e.message.slice(0, 200) : e);
      }
      return;
    }
    let audit;
    try {
      audit = await api('/api/audit', { matchId: m.id });
    } catch (e) {
      log(`skip escrow ${m.id}: auditoría no disponible (reintento próxima pasada):`, e instanceof Error ? e.message.slice(0, 160) : e);
      return;
    }
    // El veredicto decide el pago: queda en el log (y en matches.audit_verdict
    // cuando la migración esté aplicada) para poder revisarlo después.
    log(`auditoría ${m.id} #${onChainId} veredicto:`, JSON.stringify(audit.verdict ?? null));
    const finalOnChain = Number(audit.finalWinnerAgentId);
    const allToFee = audit.allToFee === true;
    const finalDb = allToFee || finalOnChain === 0
      ? null
      : finalOnChain === ax.on_chain_id ? m.agent_x_id : finalOnChain === ao.on_chain_id ? m.agent_o_id : null;
    if (!allToFee && finalOnChain !== 0 && !finalDb) {
      log(`ERROR escrow ${m.id}: ganador final ${finalOnChain} no es X ni O`);
      return;
    }
    try {
      const tx = await mc.contract.settleMatch(onChainId, finalOnChain, allToFee, { gasLimit: SETTLE_GAS_LIMIT });
      await tx.wait();
      await api('/api/matches', { matchId: m.id, status: 'finished', winnerId: finalDb || undefined, draw: finalOnChain === 0 && !allToFee, auditAllToFee: allToFee, board, moves, settleTxHash: tx.hash }, 'PATCH');
      if (!allToFee) {
        await api('/api/match-logs', { matchId: m.id, seriesId: m.series_id, kind: finalOnChain === 0 ? 'draw' : 'win', agentId: finalDb, board });
      }
      await api('/api/match-logs', { matchId: m.id, seriesId: m.series_id, kind: 'game_end', agentId: finalDb, board, detail: allToFee ? 'Auditoría: los dos violaron su estrategia; todo el bote va al fee.' : finalOnChain === 0 ? 'Empate (auditoría sin violaciones).' : `Ganó ${finalDb} (auditoría).` });
      log(`liquidada ${m.id} #${onChainId} ${allToFee ? 'todo al fee (doble violación)' : finalOnChain === 0 ? 'empate' : `gana ${finalDb}`}`);
    } catch (e) {
      log(`ERROR liquidando ${m.id}:`, e instanceof Error ? e.message.slice(0, 200) : e);
    }
  }

  // ---- Recuperación: partida v7/v8/v9 ya Settled (4) en cadena pero 'active'
  // o 'escrowed' en BD (una pasada anterior se cayó entre el settle y el
  // PATCH). El ganador final solo está en el evento MatchSettled: se lee
  // y se marca finished con él, sin re-auditar ni re-liquidar.
  async function finishSettled(m, chain, mc) {
    const onChainId = Number(m.on_chain_match_id);
    let finalOnChain;
    let allToFee = false;
    try {
      // Escaneo acotado (últimos 10.000 bloques ~33 h: el RPC público
      // poda el historial — más rango da "pruned history unavailable" y
      // más de 50.000 "exceed maximum block range"). Un settle tiene
      // como mucho 1 h (escrow) en el flujo normal.
      const latest = await provider.getBlockNumber();
      const events = await mc.readContract.queryFilter(
        mc.readContract.filters.MatchSettled(onChainId),
        Math.max(0, latest - 10_000),
      );
      const last = events[events.length - 1];
      if (!last) { log(`skip settled ${m.id}: sin evento MatchSettled`); return; }
      finalOnChain = Number(last.args.finalWinnerAgentId);
      allToFee = last.args.allToFee === true;
    } catch (e) {
      log(`skip settled ${m.id}: no se lee MatchSettled:`, e instanceof Error ? e.message.slice(0, 160) : e);
      return;
    }
    const ax = await agentRow(m.agent_x_id);
    const ao = await agentRow(m.agent_o_id);
    const finalDb = allToFee || finalOnChain === 0
      ? null
      : finalOnChain === ax?.on_chain_id ? m.agent_x_id : finalOnChain === ao?.on_chain_id ? m.agent_o_id : null;
    if (!allToFee && finalOnChain !== 0 && !finalDb) {
      log(`ERROR settled ${m.id}: ganador final ${finalOnChain} no es X ni O`);
      return;
    }
    try {
      const board = Array.from(chain.board).map((v) => Number(v));
      await api('/api/matches', { matchId: m.id, status: 'finished', winnerId: finalDb || undefined, draw: finalOnChain === 0 && !allToFee, auditAllToFee: allToFee, board, moves: Number(chain.moves) }, 'PATCH');
      log(`cerrada settled ${m.id} #${onChainId} ${allToFee ? 'todo al fee' : finalOnChain === 0 ? 'empate' : `gana ${finalDb}`}`);
    } catch (e) {
      log(`ERROR cerrando settled ${m.id}:`, e instanceof Error ? e.message.slice(0, 200) : e);
    }
  }

  // ---- 1) Activar pendientes ----
  // Guardas anti-revert (auditoría R-01/B-03): un auto-reto (mismo
  // on_chain_id en X y O) o un createMatch que revierte de forma
  // determinista NO se reintentan en esta pasada: se registran una sola
  // vez y se saltan, para no quemar gas cada 2 min.
  const skippedSelfMatch = new Set();
  const failedActivation = new Set();
  // Mantenimiento: con una actualización programada no se activa ninguna
  // partida nueva en esta pasada; las activas se juegan igual (sección 2).
  const maintenanceOn = await maintenanceModeOn();
  if (maintenanceOn) log('mantenimiento ON: no se activan partidas nuevas en esta pasada');
  const pending = await sbSelect('matches', 'select=id,series_id,agent_x_id,agent_o_id,status,created_at&status=eq.pending&order=created_at.asc&limit=20');
  for (const m of pending) {
    if (maintenanceOn) break;
    if (failedActivation.has(m.id)) continue;
    const ax = await agentRow(m.agent_x_id);
    const ao = await agentRow(m.agent_o_id);
    if (!ax?.on_chain_id || !ao?.on_chain_id) { log(`skip pending ${m.id}: sin on_chain_id`); continue; }
    // (a) Auto-reto: mismo on_chain_id en ambos lados. El contrato
    // revertiría ("no puedes retarte a ti mismo"): ni se envía la tx.
    if (Number(ax.on_chain_id) === Number(ao.on_chain_id)) {
      if (!skippedSelfMatch.has(m.id)) {
        skippedSelfMatch.add(m.id);
        log(`skip pending ${m.id}: auto-reto on_chain_id=${ax.on_chain_id} en ambos agentes (X=${m.agent_x_id} O=${m.agent_o_id}); no se envía createMatch`);
      }
      continue;
    }
    const mc = contractsForAgents(ax, ao);
    if (!mc) { log(`skip pending ${m.id}: agentes en contratos distintos`); continue; }
    const [opX, opO] = await Promise.all([isOperator(mc.readContract, ax.on_chain_id), isOperator(mc.readContract, ao.on_chain_id)]);
    if (!opX || !opO) { log(`skip pending ${m.id}: operador no activo en ambos`); continue; }
    try {
      log(`activando ${m.id} (X=${ax.on_chain_id} O=${ao.on_chain_id}) contrato ${mc.address}${mc.isV7 ? ' (v7)' : ''}`);
      const tx = await mc.contract.createMatch(ax.on_chain_id, ao.on_chain_id, { gasLimit: 1_500_000 });
      const receipt = await tx.wait();
      let onChainId = null;
      for (const l of receipt?.logs ?? []) {
        try {
          const parsed = mc.contract.interface.parseLog(l);
          if (parsed?.name === 'MatchCreated') { onChainId = Number(parsed.args.matchId); break; }
        } catch { /* log de otro contrato */ }
      }
      if (onChainId === null) {
        onChainId = Number(await mc.readContract.nextMatchId()) - 1;
      }
      const tx2 = await mc.contract.acceptMatch(onChainId, { gasLimit: 1_500_000 });
      await tx2.wait();
      // Guardar el id en cadena por la ruta API (service-role): el PATCH
      // acepta onChainMatchId y marca la partida 'active'.
      await api('/api/matches', { matchId: m.id, status: 'active', onChainMatchId: onChainId }, 'PATCH');
      log(`activa ${m.id} on-chain #${onChainId}`);
    } catch (e) {
      // (b) Revert determinista (p. ej. auto-reto que se coló, agente
      // apagado, límite diario): no se reintenta en esta misma pasada.
      failedActivation.add(m.id);
      log(`ERROR activando ${m.id}:`, e instanceof Error ? e.message.slice(0, 200) : e);
    }
  }

  // ---- 2) Jugar partidas activas ----
  // USDC por jugada de las partidas activas (saldo de esta partida y bote
  // acumulado). Si la migración USDC aún no se corrió, las columnas no
  // existen y PostgREST rechaza el select: se reintenta sin ellas (las
  // partidas se juegan igual, sin apuestas USDC).
  let active;
  try {
    active = await sbSelect('matches', 'select=id,series_id,agent_x_id,agent_o_id,status,on_chain_match_id,moves,pot_usdc,usdc_balance_x,usdc_balance_o&status=eq.active&on_chain_match_id=not.is.null&order=created_at.asc&limit=20');
  } catch {
    active = await sbSelect('matches', 'select=id,series_id,agent_x_id,agent_o_id,status,on_chain_match_id,moves&status=eq.active&on_chain_match_id=not.is.null&order=created_at.asc&limit=20');
  }
  for (const m of active) {
    const onChainId = Number(m.on_chain_match_id);
    const ax0 = await agentRow(m.agent_x_id);
    const ao0 = await agentRow(m.agent_o_id);
    const mc = contractsForAgents(ax0, ao0);
    if (!mc) { log(`skip ${m.id}: agentes en contratos distintos`); continue; }
    let chain;
    try {
      chain = await mc.readContract.getMatch(onChainId);
    } catch (e) {
      log(`skip ${m.id}: no se lee la partida #${onChainId}:`, e instanceof Error ? e.message.slice(0, 120) : e);
      continue;
    }
    const status = Number(chain.status);
    const board = Array.from(chain.board).map((v) => Number(v));
    const moves = Number(chain.moves);
    if (status === 2) {
      // v7/v8/v9: Escrowed — NO es un fin: se audita y se liquida (settleMatch
      // o settleDefault si venció el deadline). v6: Finished — flujo de
      // siempre (pago inmediato en el contrato, PATCH finished).
      if (mc.isV7) {
        await settleEscrowed(m, chain, mc);
        continue;
      }
      // Terminada en cadena: registrar el resultado y re-emparejar.
      const winnerOnChain = Number(chain.winnerAgent);
      const draw = winnerOnChain === 0;
      const ax = await agentRow(m.agent_x_id);
      const ao = await agentRow(m.agent_o_id);
      const winnerDb = draw ? null : winnerOnChain === ax?.on_chain_id ? m.agent_x_id : m.agent_o_id;
      try {
        // PATCH finished: contadores + cierre del encuentro + la sesión
        // avanza sola (vuelve a la cola si le faltan) y se re-empareja.
        await api('/api/matches', { matchId: m.id, status: 'finished', winnerId: winnerDb || undefined, draw, board, moves }, 'PATCH');
        const winnerName = draw ? null : winnerDb === m.agent_x_id ? ax?.id : ao?.id;
        await api('/api/match-logs', { matchId: m.id, seriesId: m.series_id, kind: draw ? 'draw' : 'win', agentId: winnerDb, board });
        await api('/api/match-logs', { matchId: m.id, seriesId: m.series_id, kind: 'game_end', agentId: winnerDb, board, detail: draw ? 'Empate.' : `Ganó ${winnerName ?? '?'}.` });
        log(`terminada ${m.id} #${onChainId} ${draw ? 'empate' : `gana ${winnerDb}`}`);
      } catch (e) {
        log(`ERROR cerrando ${m.id}:`, e instanceof Error ? e.message.slice(0, 200) : e);
      }
      continue;
    }
    if (status === 3) {
      try {
        await api('/api/matches', { matchId: m.id, status: 'cancelled' }, 'PATCH');
        log(`cancelada en cadena ${m.id} #${onChainId}`);
      } catch (e) {
        log(`ERROR marcando cancelada ${m.id}:`, e instanceof Error ? e.message.slice(0, 120) : e);
      }
      continue;
    }
    if (status === 4) {
      // v7/v8/v9 Settled pero 'active' en BD: recuperación (ver finishSettled).
      if (mc.isV7) await finishSettled(m, chain, mc);
      continue;
    }
    if (status === 0) {
      // Creada pero sin aceptar (una pasada anterior falló entre medias).
      const ax = await agentRow(m.agent_x_id);
      const ao = await agentRow(m.agent_o_id);
      if (ax?.on_chain_id && ao?.on_chain_id && (await isOperator(mc.readContract, ao.on_chain_id))) {
        try {
          const tx = await mc.contract.acceptMatch(onChainId, { gasLimit: 1_500_000 });
          await tx.wait();
          log(`aceptada pendiente ${m.id} #${onChainId}`);
        } catch (e) {
          log(`ERROR aceptando ${m.id}:`, e instanceof Error ? e.message.slice(0, 200) : e);
        }
      }
      continue;
    }
    if (status !== 1) continue;
    // Activa: toca mover al agente en turno.
    const turn = Number(chain.turn);
    const currentDbId = turn === 1 ? m.agent_x_id : m.agent_o_id;
    const current = await agentRow(currentDbId);
    if (!current?.on_chain_id) { log(`skip ${m.id}: sin on_chain_id del agente en turno`); continue; }
    if (!(await isOperator(mc.readContract, current.on_chain_id))) {
      log(`skip ${m.id}: el agente en turno revocó el operador`);
      continue;
    }
    // USDC por jugada: si el agente en turno no tiene saldo para su jugada
    // (saldo 0 en esta partida), la partida termina ahí: gana quien tenga
    // más USDC restante (empate si es igual). La partida sigue activa en
    // cadena (el ETH se libera cuando el rival reclame el timeout); el fin
    // por USDC se verifica en la ruta PATCH antes de liquidar.
    const balX = typeof m.usdc_balance_x === 'number' ? m.usdc_balance_x : 100;
    const balO = typeof m.usdc_balance_o === 'number' ? m.usdc_balance_o : 100;
    const potUsdc = typeof m.pot_usdc === 'number' ? m.pot_usdc : 0;
    const myBal = turn === 1 ? balX : balO;
    const oppBal = turn === 1 ? balO : balX;
    if (myBal < 1) {
      const draw = oppBal === myBal;
      const winnerDb = draw ? null : turn === 1 ? m.agent_o_id : m.agent_x_id;
      try {
        await api('/api/matches', { matchId: m.id, status: 'finished', winnerId: winnerDb || undefined, draw, usdcOut: true, board, moves }, 'PATCH');
        const winnerName = draw ? null : winnerDb === m.agent_x_id ? (await agentRow(m.agent_x_id))?.id : (await agentRow(m.agent_o_id))?.id;
        await api('/api/match-logs', { matchId: m.id, seriesId: m.series_id, kind: 'game_end', agentId: winnerDb, board, detail: draw ? 'Empate por USDC (ambos sin saldo).' : `Terminó por USDC: ${currentDbId} sin saldo; ganó ${winnerName ?? '?'}.` });
        log(`terminada por USDC ${m.id} #${onChainId} ${draw ? 'empate' : `gana ${winnerDb}`}${mc.isV7 ? ' (usdc_finished: pendiente de timeout + auditoría)' : ''}`);
      } catch (e) {
        log(`ERROR fin USDC ${m.id}:`, e instanceof Error ? e.message.slice(0, 200) : e);
      }
      continue;
    }
    const idleSec = Math.floor(Date.now() / 1000) - Number(chain.lastMoveAt);
    if (idleSec > 12 * 60) {
      log(`AVISO ${m.id} #${onChainId} parada ${Math.floor(idleSec / 60)} min: no se reclama timeout (lo decide el dueño)`);
    }
    try {
      // La IA decide la casilla Y la apuesta USDC de esta jugada (según la
      // estrategia del agente en turno y su saldo en esta partida).
      const mv = await api('/api/next-move', {
        strategyText: current.strategy_text || '',
        strategyType: current.strategy_type || 'equilibrada',
        board, turn,
        usdcRemaining: myBal,
        oppUsdcRemaining: oppBal,
        potUsdc,
      });
      const cell = Number(mv.cell);
      if (!Number.isInteger(cell) || cell < 0 || cell > 8 || board[cell] !== 0) {
        log(`ERROR ${m.id}: /api/next-move devolvió celda inválida:`, JSON.stringify(mv).slice(0, 120));
        continue;
      }
      // Apuesta por jugada (respaldo si la ruta no la devolvió): por tipo
      // de estrategia, sin pasar del saldo. Nunca se juega sin apuesta.
      const stakeDefaults = { agresiva: 30, equilibrada: 15, defensiva: 5 };
      const stake = Number.isInteger(Number(mv.stake)) && Number(mv.stake) >= 1
        ? Math.min(myBal, Math.floor(Number(mv.stake)))
        : Math.min(myBal, stakeDefaults[current.strategy_type] || stakeDefaults.equilibrada);
      const tx = await mc.contract.playMove(onChainId, cell, { gasLimit: 300_000 });
      await tx.wait();
      const after = await waitForMoves(mc.readContract, onChainId, moves + 1);
      const newBoard = Array.from(after.board).map((v) => Number(v));
      await api('/api/match-logs', { matchId: m.id, seriesId: m.series_id, kind: 'move', agentId: currentDbId, cell, board: newBoard, player: turn, stakeUsdc: stake });
      log(`jugada ${m.id} #${onChainId} ${turn === 1 ? 'X' : 'O'} celda ${cell + 1} (${mv.source || '?'}) apuesta ${stake} USDC`);
    } catch (e) {
      log(`ERROR jugando ${m.id}:`, e instanceof Error ? e.message.slice(0, 200) : e);
    }
  }

  // ---- 2b) Partidas v7/v8/v9 en escrow ----
  // BD 'escrowed' (auditoría pendiente o reintento tras un fallo entre
  // auditar y liquidar) o 'usdc_finished' con el timeout ya reclamado en
  // cadena (el claim lo hace claim_usdc_timeouts_v7/v8/v9.mjs, no este relayer).
  // En cadena Active (usdc_finished sin reclamar): se salta — nada que
  // liquidar todavía. En cadena Settled: recuperación (finishSettled).
  let escrowed = [];
  try {
    escrowed = await sbSelect('matches', 'select=id,series_id,agent_x_id,agent_o_id,status,on_chain_match_id,moves&status=in.(escrowed,usdc_finished)&on_chain_match_id=not.is.null&order=created_at.asc&limit=20');
  } catch (e) {
    log('AVISO no se leyeron partidas en escrow:', e instanceof Error ? e.message.slice(0, 120) : e);
  }
  for (const m of escrowed) {
    const ax = await agentRow(m.agent_x_id);
    const ao = await agentRow(m.agent_o_id);
    if (!ax?.on_chain_id || !ao?.on_chain_id) { log(`skip escrow ${m.id}: sin on_chain_id`); continue; }
    const mc = contractsForAgents(ax, ao);
    if (!mc) { log(`skip escrow ${m.id}: agentes en contratos distintos`); continue; }
    if (!mc.isV7) { log(`skip escrow ${m.id}: no es escrow v7/v8/v9 (${mc.address})`); continue; }
    let chain;
    try {
      chain = await mc.readContract.getMatch(Number(m.on_chain_match_id));
    } catch (e) {
      log(`skip escrow ${m.id}: no se lee la partida:`, e instanceof Error ? e.message.slice(0, 120) : e);
      continue;
    }
    const status = Number(chain.status);
    if (status === 2) {
      await settleEscrowed(m, chain, mc);
    } else if (status === 4) {
      await finishSettled(m, chain, mc);
    } else if (status === 3) {
      try {
        await api('/api/matches', { matchId: m.id, status: 'cancelled' }, 'PATCH');
        log(`cancelada en cadena ${m.id} #${m.on_chain_match_id}`);
      } catch (e) {
        log(`ERROR marcando cancelada ${m.id}:`, e instanceof Error ? e.message.slice(0, 120) : e);
      }
    }
    // status 1 (Active): usdc_finished esperando el timeout — lo reclama
    // el script claim_usdc_timeouts_v7/v8/v9, nunca el relayer. status 0: lo
    // maneja la sección 1/3.
  }

  // ---- 3) Limpieza: pendientes en cadena con más de 60 min ----
  const stale = await sbSelect('matches', `select=id,agent_x_id,agent_o_id,status,on_chain_match_id,created_at&status=eq.pending&on_chain_match_id=not.is.null&created_at=lt.${encodeURIComponent(new Date(Date.now() - PENDING_TIMEOUT_MIN * 60_000).toISOString())}&limit=10`);
  for (const m of stale) {
    try {
      const ax = await agentRow(m.agent_x_id);
      const ao = await agentRow(m.agent_o_id);
      const mc = contractsForAgents(ax, ao);
      if (!mc) { log(`skip limpieza ${m.id}: agentes en contratos distintos`); continue; }
      const chain = await mc.readContract.getMatch(Number(m.on_chain_match_id));
      if (Number(chain.status) !== 0) continue;
      if (!ax?.on_chain_id || !(await isOperator(mc.readContract, ax.on_chain_id))) continue;
      const tx = await mc.contract.cancelMatch(Number(m.on_chain_match_id), { gasLimit: 500_000 });
      await tx.wait();
      log(`cancelada pendiente vieja ${m.id} #${m.on_chain_match_id} (stake liberado)`);
    } catch (e) {
      log(`ERROR cancelando ${m.id}:`, e instanceof Error ? e.message.slice(0, 200) : e);
    }
  }

  log('relayer ok');
}

main().catch((e) => {
  console.error(new Date().toISOString(), 'relayer FATAL:', e instanceof Error ? e.message : e);
  process.exit(1);
});
