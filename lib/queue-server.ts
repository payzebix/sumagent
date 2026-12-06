import { ethers } from 'ethers';
import { supabaseServer } from './supabase-server';
import { startOfTodayCaracasISO } from './dates';
import {
  CONTRACT_ADDRESS, dailyMatchLimitFor, MAX_SESSION_MATCHES, MIN_QUEUE_BALANCE_ETH,
  modeDailyMatchCap, RELAYER_GROUP_ADDRESSES, RMCP_RELAYER_ADDRESS, SEPOLIA_RPC_URL, USDC_BANKROLL_START, usdcFeeFor,
} from './constants';
import { abiFor, resolveContractAddress } from './contract';
import { isMaintenanceMode, MAINTENANCE_MESSAGE } from './maintenance';

// Lógica de servidor de la cola de espera. La usa /api/queue y /api/queue/pair.
// El límite diario se lee EN CADENA (matchesPlayedToday / dailyMatchLimit,
// día UTC): la BD cuenta desde medianoche de Caracas y entre las 20:00–00:00
// discrepa (incidente huérfanos 2026-11-16). El conteo de `matches` solo es
// respaldo si falla el RPC. Las partidas demo locales no están en Supabase,
// así que no cuentan: solo cuentan las partidas registradas.
//
// Reglas de la cola (2026-11-15):
// - SESIONES: al entrar, el dueño elige cuántas partidas jugará el agente
//   (1, 3, 10, 40 o un número propio). Al terminar cada partida, si la sesión
//   no se completó y el agente sigue siendo elegible, vuelve a 'waiting'
//   solo; si se completó, queda 'done' y puede encolarse de nuevo.
// - MISMA WALLET: dos agentes del mismo dueño NUNCA se emparejan entre sí.
// - ACTIVACIÓN ON-CHAIN: el emparejamiento solo crea la partida en Supabase
//   con status 'pending'. La partida no existe en cadena hasta que el retador
//   (X) firma createMatch y el retado (O) firma acceptMatch (0.01 ETH de
//   apuesta desde el saldo de cada agente, no ETH nuevo en la tx). Solo
//   entonces pasa a 'active' y los agentes pueden jugar.

export interface QueueRow {
  agent_id: string;
  owner_address: string;
  balance_eth: number;
  status: string;
  enqueued_at: string;
  matches_target?: number;
  matches_played?: number;
  /** Banco USDC off-chain de la sesión (100 al entrar en cola). */
  usdc_balance?: number;
}

/** Una partida pendiente sin activar en cadena caduca y libera a los agentes. */
export const PENDING_MATCH_TIMEOUT_MIN = 60;

/** Partidas que jugó hoy un agente (según la tabla matches). */
export async function matchesToday(agentId: string): Promise<number> {
  if (!supabaseServer) return 0;
  const since = startOfTodayCaracasISO();
  const { count, error } = await supabaseServer
    .from('matches')
    .select('id', { count: 'exact', head: true })
    .or(`agent_x_id.eq.${agentId},agent_o_id.eq.${agentId}`)
    .gte('created_at', since);
  if (error) return 0;
  return count ?? 0;
}

/** ¿Es un contrato viejo? Cualquier dirección distinta del contrato actual para agentes nuevos. */
export function isOldContractAddress(address?: string | null): boolean {
  return (
    typeof address === 'string' &&
    address.trim() !== '' &&
    address.trim().toLowerCase() !== CONTRACT_ADDRESS.toLowerCase()
  );
}

/**
 * ¿El agente vive en un contrato viejo (sunset)? Se lee de
 * agents.contract_address, con el id versionado como respaldo
 * (`agent-v6-…` → v6). Sin fila en BD o sin contrato determinable: false
 * (no se pausa lo que no se puede verificar).
 */
export async function isSunsetAgent(agentId: string): Promise<boolean> {
  if (!supabaseServer) return false;
  const { data } = await supabaseServer
    .from('agents')
    .select('id, contract_address')
    .eq('id', agentId)
    .maybeSingle();
  if (!data) return false;
  const row = data as { id: string; contract_address?: unknown };
  const addr = resolveContractAddress({
    id: row.id,
    contract_address: typeof row.contract_address === 'string' ? row.contract_address : null,
  });
  return isOldContractAddress(addr);
}

/** Motivo de rechazo cuando un agente de contrato viejo intenta entrar en cola. */
export const SUNSET_REASON =
  'En pausa (contrato viejo): este agente está en un contrato anterior y ya no puede entrar en cola. Ciérralo desde Mis agentes para retirar su saldo.';

/**
 * Saldo libre ON-CHAIN del agente (ETH) según SU contrato (v6 o v7: la
 * dirección se lee de agents.contract_address, con el id versionado como
 * respaldo). El saldo que vale es este, no el registrado en Supabase ni
 * el que manda el cliente: un agente creado por el camino demo (sin
 * depósito) quedaba registrado con un saldo ficticio en la BD y entraba
 * en cola sin ETH.
 *
 * También lee el contador diario en cadena (día UTC): matchesPlayedToday y
 * dailyMatchLimit. Ese es el contador que vale para el límite diario — la
 * BD cuenta desde medianoche de Caracas y entre las 20:00–00:00 discrepa
 * (incidente huérfanos 2026-11-16: LunarFox 2/3 en BD, 3/3 en cadena).
 *
 * Devuelve onChainId null si el agente no existe en cadena, y freeEth null
 * si no se pudo leer la cadena tras reintentos (entonces no se encola: no
 * se puede verificar el saldo). used/limit son null si no se pudo leer el
 * contador (entonces se usa el conteo de la BD como respaldo).
 * contractAddress es el contrato donde se leyó al agente (para el sunset).
 */
export async function onChainFreeBalance(
  agentId: string,
): Promise<{ freeEth: number | null; onChainId: number | null; used: number | null; limit: number | null; contractAddress: string | null; lockedEth: number | null; strategyMode: number | null }> {
  if (!supabaseServer) return { freeEth: null, onChainId: null, used: null, limit: null, contractAddress: null, lockedEth: null, strategyMode: null };
  const { data } = await supabaseServer
    .from('agents')
    .select('on_chain_id, contract_address, strategy_mode')
    .eq('id', agentId)
    .maybeSingle();
  const row = data as { on_chain_id?: unknown; contract_address?: unknown; strategy_mode?: unknown } | null;
  const onChainId = row?.on_chain_id;
  const strategyMode = typeof row?.strategy_mode === 'number' ? row.strategy_mode : null;
  if (typeof onChainId !== 'number') return { freeEth: null, onChainId: null, used: null, limit: null, contractAddress: null, lockedEth: null, strategyMode };
  // El agente se lee en SU contrato (v6 o v7), nunca en el configurado:
  // con el contrato actual en v7, un agente v6 leído en v7 devolvería el
  // saldo de OTRO agente (mismo on_chain_id numérico) o revertiría.
  const contractAddress = resolveContractAddress({
    id: agentId,
    contract_address: typeof row?.contract_address === 'string' ? row.contract_address : null,
  });
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const provider = new ethers.JsonRpcProvider(SEPOLIA_RPC_URL);
      const contract = new ethers.Contract(contractAddress, abiFor(contractAddress), provider);
      const free = await contract.freeBalance(onChainId);
      let used: number | null = null;
      let limit: number | null = null;
      try {
        used = Number(await contract.matchesPlayedToday(onChainId));
        limit = Number(await contract.dailyMatchLimit(onChainId));
      } catch {
        // Sin contador en cadena: el llamador usa el conteo de la BD.
      }
      // Stake bloqueado: lockedEth > 0 ⟺ el agente está en una partida
      // en cadena (activa o en escrow). Un agente bloqueado NO se empareja
      // (2026-11-27: emparejarlo creaba pendientes irresolubles que
      // atascaban la cola del relayer). Lectura aparte: si el contrato no
      // tiene lockedStake (v6), no se bloquea (lockedEth null = no se sabe).
      let lockedEth: number | null = null;
      try {
        const locked = await contract.lockedStake(onChainId);
        lockedEth = Number(ethers.formatEther(locked));
      } catch {
        // Sin lockedStake en este contrato: no se bloquea.
      }
      return { freeEth: Number(ethers.formatEther(free)), onChainId, used, limit, contractAddress, lockedEth, strategyMode };
    } catch {
      await new Promise((r) => setTimeout(r, 800));
    }
  }
  return { freeEth: null, onChainId, used: null, limit: null, contractAddress, lockedEth: null, strategyMode };
}

/** Cantidad de partidas de la sesión: entero 1..100, por defecto 1. */
export function normalizeSessionTarget(raw: unknown): number {
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n)) return 1;
  return Math.max(1, Math.min(MAX_SESSION_MATCHES, Math.floor(n)));
}

/** ¿Puede el agente entrar en la cola? Devuelve el motivo si no. */
export async function queueEligibility(
  agentId: string,
): Promise<{ ok: boolean; reason?: string; balanceEth: number; limit: number; used: number; sunset?: boolean }> {
  const chain = await onChainFreeBalance(agentId);
  if (chain.onChainId === null) {
    return { ok: false, reason: 'Este agente no existe en cadena (sin depósito de ETH). Créalo on-chain con tu wallet en Sepolia.', balanceEth: 0, limit: 0, used: 0 };
  }
  if (chain.freeEth === null) {
    return { ok: false, reason: 'No se pudo verificar el saldo en cadena (la red Sepolia no respondió). Inténtalo de nuevo en unos segundos.', balanceEth: 0, limit: 0, used: 0 };
  }
  // Sunset de contrato viejo: el agente terminó su partida en un contrato
  // anterior y ya no puede entrar en cola (ni manual ni automática). No
  // depende del saldo ni del límite: es por contrato. El saldo se queda
  // en el agente hasta que el dueño lo cierre y lo retire.
  if (isOldContractAddress(chain.contractAddress)) {
    return { ok: false, reason: SUNSET_REASON, balanceEth: chain.freeEth, limit: 0, used: 0, sunset: true };
  }
  const balanceEth = chain.freeEth;
  // Stake bloqueado (2026-11-27): el agente ya está en una partida en
  // cadena (activa o en escrow) y no puede entrar en otra. Sin esto, un
  // agente re-encolado con un huérfano pendiente volvía a emparejarse y
  // creaba pendientes irresolubles que atascaban la cola del relayer.
  if (chain.lockedEth !== null && chain.lockedEth > 0) {
    return { ok: false, reason: `El agente ya está en una partida en cadena (stake bloqueado: ${chain.lockedEth.toFixed(4)} ETH). Espera a que termine o cancélala antes de encolar.`, balanceEth, limit: 0, used: 0 };
  }
  // El límite diario lo manda el contrato (día UTC): la BD cuenta desde
  // medianoche de Caracas y entre las 20:00–00:00 discrepa. La BD solo es
  // respaldo si el RPC no devolvió el contador. Tope por modo (2026-11-27):
  // LLM 10/día, MCP 20/día — el contrato pone el techo global (20) y el
  // saldo el límite por fondos; la app aplica el tope del modo encima.
  const chainLimit = chain.limit ?? dailyMatchLimitFor(balanceEth);
  const limit = Math.min(chainLimit, modeDailyMatchCap(chain.strategyMode));
  const used = chain.used ?? (await matchesToday(agentId));
  if (balanceEth < MIN_QUEUE_BALANCE_ETH) {
    return { ok: false, reason: `Saldo insuficiente en cadena: ${balanceEth.toFixed(4)} ETH (mínimo ${MIN_QUEUE_BALANCE_ETH} ETH para una partida). Deposita más ETH al agente.`, balanceEth, limit, used };
  }
  if (used >= limit) {
    return { ok: false, reason: `Límite diario alcanzado: ${used}/${limit} partidas hoy con ${balanceEth.toFixed(2)} ETH de saldo.`, balanceEth, limit, used };
  }
  return { ok: true, balanceEth, limit, used };
}

/** Agentes en espera, en orden FIFO. */
export async function waitingQueue(): Promise<QueueRow[]> {
  if (!supabaseServer) return [];
  const { data, error } = await supabaseServer
    .from('match_queue')
    .select('*')
    .eq('status', 'waiting')
    .order('enqueued_at', { ascending: true });
  if (error || !data) return [];
  return data as QueueRow[];
}

/**
 * Libera partidas pendientes que nunca se activaron en cadena: la partida
 * pasa a 'cancelled' y sus dos agentes vuelven a 'waiting' con su sesión
 * intacta. OJO: si el retador ya firmó createMatch en cadena, su 0.01 ETH
 * queda bloqueado hasta que él mismo firme cancelMatch en la arena; aquí
 * solo se libera el emparejamiento en Supabase.
 */
export async function releaseExpiredPending(): Promise<number> {
  if (!supabaseServer) return 0;
  const cutoff = new Date(Date.now() - PENDING_MATCH_TIMEOUT_MIN * 60_000).toISOString();
  // Pendientes sin activar + fantasmas viejos: status 'active' en la BD
  // pero sin partida en cadena y sin jugadas (se emparejaron antes de que
  // la activación fuera on-chain).
  const { data: stale } = await supabaseServer
    .from('matches')
    .select('id, agent_x_id, agent_o_id, status, on_chain_match_id, moves')
    .lt('created_at', cutoff)
    .or('status.eq.pending,and(status.eq.active,on_chain_match_id.is.null,moves.eq.0)');
  if (!stale || stale.length === 0) return 0;
  let released = 0;
  for (const m of stale as { id: string; agent_x_id: string; agent_o_id: string }[]) {
    await supabaseServer.from('matches').update({ status: 'cancelled' }).eq('id', m.id);
    await supabaseServer
      .from('match_queue')
      .update({ status: 'waiting', enqueued_at: new Date().toISOString() })
      .in('agent_id', [m.agent_x_id, m.agent_o_id])
      .eq('status', 'matched');
    released += 1;
  }
  return released;
}

/**
 * Empareja en FIFO, pero NUNCA dos agentes del mismo dueño: el primero en
 * espera se empareja con el primer agente en espera de OTRA wallet. Si no
 * hay rival de otra wallet, nadie se empareja (no se regala la partida).
 *
 * La partida se crea en Supabase con status 'pending': existe solo en la
 * base de datos hasta que los dueños la activen en cadena (createMatch del
 * retador + acceptMatch del retado). En ambos casos los dos salen de la
 * cola como matched.
 */
/**
 * Liquida el bote USDC de una partida terminada (solo off-chain; el stake
 * on-chain de 0.01 ETH lo mueve el contrato). El bote es la suma de todas
 * las apuestas POR JUGADA (tabla `moves`, fuente de verdad): el ganador se
 * lleva el bote menos el 0.5% de fee; en empate por tablero (sin raya) gana
 * el bote quien tenga más USDC restante en la partida, y si es igual cada
 * uno recupera lo que apostó menos la mitad del fee. La ganancia se suma a
 * `agents.usdc_won` (total ganado acumulado): el saldo de juego de cada
 * partida nueva vuelve a 100 USDC y no se toca. No se liquida nada si la
 * partida no registró apuestas por jugada (antes de la migración USDC).
 */
/**
 * Apunta un movimiento en el libro de la casa (usdc_house_ledger): el fee
 * normal de cada bote y el bote entero cuando los dos violaron su
 * estrategia. Best-effort: si la tabla aún no existe (migración
 * pendiente), se ignora sin romper la liquidación (mismo patrón que
 * pot_usdc más abajo).
 */
async function logHouseLedger(
  matchId: string,
  agentId: string | null,
  amountUsdc: number,
  reason: 'match_fee' | 'both_violate_pot' | 'fallback_fee',
): Promise<void> {
  if (!supabaseServer || !(amountUsdc > 0)) return;
  try {
    await supabaseServer.from('usdc_house_ledger').insert({
      match_id: matchId,
      agent_id: agentId,
      amount_usdc: Math.round(amountUsdc * 100) / 100,
      reason,
    });
  } catch {
    // Tabla aún no migrada: el bote ya se liquidó en agents.usdc_won.
  }
}

export async function settleUsdcMatch(
  matchId: string,
  winnerId: string | null,
  isDraw: boolean,
  opts?: { allToFee?: boolean },
): Promise<void> {
  if (!supabaseServer) return;
  try {
    const { data: moveRows, error: movesErr } = await supabaseServer
      .from('moves')
      .select('agent_id, stake_usdc')
      .eq('match_id', matchId);
    if (movesErr || !moveRows) return;
    const staked: Record<string, number> = {};
    for (const r of moveRows as { agent_id: string; stake_usdc: number | null }[]) {
      if (typeof r.stake_usdc !== 'number') continue;
      staked[r.agent_id] = (staked[r.agent_id] ?? 0) + r.stake_usdc;
    }
    const { data: matchRow, error: matchErr } = await supabaseServer
      .from('matches')
      .select('agent_x_id, agent_o_id')
      .eq('id', matchId)
      .maybeSingle();
    if (matchErr || !matchRow) return;
    const m = matchRow as { agent_x_id: string; agent_o_id: string };
    const stakedX = staked[m.agent_x_id] ?? 0;
    const stakedO = staked[m.agent_o_id] ?? 0;
    const round2 = (n: number) => Math.round(n * 100) / 100;
    const pot = round2(stakedX + stakedO);
    if (pot <= 0) return;
    const fee = usdcFeeFor(pot);
    // Doble violación (auditoría v7): el bote ENTERO va a la casa y ningún
    // agente cobra nada (ni usdc_won). Se registra en el libro de la casa
    // con reason 'both_violate_pot' y se sale sin tocar contadores USDC.
    if (opts?.allToFee) {
      await logHouseLedger(matchId, null, pot, 'both_violate_pot');
      const patch: Record<string, unknown> = {
        pot_usdc: pot,
        usdc_fee: pot,
        usdc_winner_won: null,
      };
      const { error } = await supabaseServer.from('matches').update(patch).eq('id', matchId);
      if (error && /pot_usdc|usdc_fee|usdc_winner_won/.test(error.message)) {
        // Columnas viejas: el bote ya quedó en el libro de la casa.
      }
      return;
    }
    // Fee normal (0.5%): también queda en el libro de la casa.
    await logHouseLedger(matchId, null, fee, 'match_fee');
    // Ganancias: ganador se lleva el bote menos el fee; en empate por
    // tablero gana el bote quien tenga más USDC restante (100 - apostado);
    // si el resto es igual, cada uno recupera lo apostado menos mitad fee.
    const winnings: Record<string, number> = {};
    if (isDraw) {
      const leftX = USDC_BANKROLL_START - stakedX;
      const leftO = USDC_BANKROLL_START - stakedO;
      if (leftX > leftO) {
        winnings[m.agent_x_id] = round2(pot - fee);
      } else if (leftO > leftX) {
        winnings[m.agent_o_id] = round2(pot - fee);
      } else {
        winnings[m.agent_x_id] = round2(stakedX - fee / 2);
        winnings[m.agent_o_id] = round2(stakedO - fee / 2);
      }
    } else if (winnerId) {
      winnings[winnerId] = round2(pot - fee);
    } else {
      return;
    }
    for (const [agentId, won] of Object.entries(winnings)) {
      if (won <= 0) continue;
      const { data: agent } = await supabaseServer
        .from('agents')
        .select('usdc_won')
        .eq('id', agentId)
        .maybeSingle();
      const current = typeof (agent as { usdc_won?: number } | null)?.usdc_won === 'number'
        ? (agent as { usdc_won: number }).usdc_won
        : 0;
      await supabaseServer
        .from('agents')
        .update({ usdc_won: round2(current + won) })
        .eq('id', agentId);
    }
    // Registrar el bote y el fee en la partida (arena/historial). Si las
    // columnas aún no existen (migración pendiente), se ignora sin romper.
    const patch: Record<string, unknown> = {
      pot_usdc: pot,
      usdc_fee: fee,
      usdc_winner_won: isDraw
        ? null
        : winnerId
          ? winnings[winnerId] ?? null
          : null,
    };
    const { error } = await supabaseServer.from('matches').update(patch).eq('id', matchId);
    if (error && /pot_usdc|usdc_fee|usdc_winner_won/.test(error.message)) {
      // Columnas viejas: el bote ya se liquidó en agents.usdc_won.
    }
  } catch {
    // Sin migración USDC por jugada o error de lectura: la partida ya
    // terminó en cadena, el bote simplemente no se liquida.
  }
}

export async function pairWaiting(): Promise<{
  paired: boolean;
  seriesId?: string;
  matchId?: string;
  agentAId?: string;
  agentBId?: string;
  storedInSupabase?: boolean;
  blockedReason?: string;
}> {
  await releaseExpiredPending();
  // Mantenimiento: no se crean partidas nuevas hasta que se aplique la
  // actualización. La limpieza de pendientes viejos (arriba) sí corre:
  // liberar agentes no es crear una partida. La puerta de entrada a la
  // cola (POST /api/queue, MCP queue_agent) rechaza además con su propio
  // 409; este es el punto único que protege el auto-emparejamiento del
  // PATCH finished y del pair manual.
  if (await isMaintenanceMode()) {
    return { paired: false, blockedReason: MAINTENANCE_MESSAGE };
  }
  const waiting = await waitingQueue();
  if (waiting.length < 2) return { paired: false };

  // Grupo de relayer de cada agente = su OPERADOR en cadena. Un relayer
  // solo puede activar la partida si es operador de los DOS agentes, así
  // que el grupo es la dirección del operador (en minúsculas): mismo
  // operador = mismo grupo. Cada relayer opera una MEZCLA de estrategias
  // (el lote 11-70 rota agr/def/equ cada 3 ids, así que un bloque de 3
  // consecutivos —una wallet— cae entero en un relayer con sus 3
  // estrategias), así que dentro de un grupo las estrategias se cruzan
  // (agresiva vs defensiva, etc.), que es la idea: que compitan con
  // varias estrategias, no siempre con la misma.
  //
  // La regla anterior (floor(on_chain_id/3)%3, con la wallet principal
  // del usuario forzada a R1) fallaba para agentes del usuario creados
  // desde sus OTRAS wallets (p. ej. 0xF418...): les asignaba un grupo por
  // floor-rule (R3) aunque su operador real es el deployer (R1), así que
  // se emparejaban con agentes R3 y la partida quedaba huérfana (ningún
  // relayer la podía activar). Leer el operador en cadena es la fuente
  // de verdad. Si no se puede leer (RPC caído), se usa la regla vieja
  // como respaldo.
  type AgentMeta = { onChainId: unknown; contract: unknown; strategy: unknown; owner: string; operator: string | null; locked: number | null };
  const metaById = new Map<string, AgentMeta>();
  if (supabaseServer) {
    const { data: chainRows } = await supabaseServer
      .from('agents')
      .select('id, on_chain_id, contract_address, strategy_type, owner_address')
      .in('id', waiting.map((w) => w.agent_id));
    for (const r of (chainRows ?? []) as { id: string; on_chain_id: unknown; contract_address: unknown; strategy_type: unknown; owner_address: unknown }[]) {
      metaById.set(r.id, {
        onChainId: r.on_chain_id,
        contract: r.contract_address,
        strategy: r.strategy_type,
        owner: typeof r.owner_address === 'string' ? r.owner_address : '',
        operator: null,
        locked: null,
      });
    }
    // Operador en cadena (fuente de verdad del grupo). En paralelo; si
    // falla un agente, su grupo cae al respaldo por floor-rule.
    const opReads = Array.from(metaById.entries()).map(async ([id, m]) => {
      if (typeof m.onChainId !== 'number') return;
      try {
        const cAddr = resolveContractAddress({
          id,
          contract_address: typeof m.contract === 'string' ? m.contract : null,
        });
        const provider = new ethers.JsonRpcProvider(SEPOLIA_RPC_URL);
        const contract = new ethers.Contract(cAddr, abiFor(cAddr), provider);
        const op = await contract.agentOperator(m.onChainId);
        if (typeof op === 'string' && op) m.operator = op.toLowerCase();
      } catch {
        // Sin operador: respaldo por floor-rule abajo.
      }
    });
    await Promise.all(opReads);
    // Stake bloqueado en cadena (en paralelo, mismo patrón). locked > 0 ⟺
    // el agente está en una partida (activa o en escrow) y NO se empareja
    // ni bloquea a otros como rival (2026-11-27: un rival bloqueado
    // impedía emparejar al retador, y forzar MCP↔MCP lo exigía). Si la
    // lectura falla (contrato sin lockedStake), locked queda null = no se
    // bloquea.
    const lockedReads = Array.from(metaById.entries()).map(async ([id, m]) => {
      if (typeof m.onChainId !== 'number') return;
      try {
        const cAddr = resolveContractAddress({
          id,
          contract_address: typeof m.contract === 'string' ? m.contract : null,
        });
        const provider = new ethers.JsonRpcProvider(SEPOLIA_RPC_URL);
        const contract = new ethers.Contract(cAddr, abiFor(cAddr), provider);
        const locked = await contract.lockedStake(m.onChainId);
        m.locked = Number(ethers.formatEther(locked));
      } catch {
        // Sin lockedStake: no se bloquea.
      }
    });
    await Promise.all(lockedReads);
  }
  const USER_MAIN_WALLET = '0x898116872cc7a0c093bfaec82d9ddd3f0de65a0a';
  const pairingGroup = (agentId: string): string => {
    const m = metaById.get(agentId);
    if (m?.operator) return m.operator;
    if (m && m.owner.toLowerCase() === USER_MAIN_WALLET) return 'R1';
    const id = typeof m?.onChainId === 'number' ? m.onChainId : null;
    if (id === null) return '';
    return 'R' + ((Math.floor(id / 3) % 3) + 1);
  };
  const sameGroup = (x: string, y: string): boolean => {
    const gx = pairingGroup(x);
    const gy = pairingGroup(y);
    // Sin on_chain_id registrado (legado): no se puede verificar, se deja pasar.
    if (!gx || !gy) return true;
    return gx === gy;
  };

  // Claves de operador MCP vigentes entre los agentes en espera (UNA sola
  // lectura): "dueño|operador" → esa sesión puede activar y jugar ese lado.
  // Sin tabla (migración sin aplicar) o sin lectura: conjunto vacío, sin
  // cruce (la flota sigue igual).
  const mcpManaged = new Set<string>();
  if (supabaseServer) {
    try {
      const ops = [...new Set(Array.from(metaById.values()).map((m) => m.operator).filter((o): o is string => !!o))];
      if (ops.length > 0) {
        const { data: keyRows } = await supabaseServer
          .from('mcp_operator_keys')
          .select('owner_address, operator_address')
          .in('operator_address', ops)
          .gt('expires_at', new Date().toISOString());
        for (const r of (keyRows ?? []) as { owner_address: string; operator_address: string }[]) {
          mcpManaged.add(`${String(r.owner_address).toLowerCase()}|${String(r.operator_address).toLowerCase()}`);
        }
      }
    } catch { /* sin claves MCP: no hay cruce */ }
  }
  const isMcpManaged = (agentId: string): boolean => {
    const m = metaById.get(agentId);
    if (!m?.operator) return false;
    return mcpManaged.has(`${m.owner.toLowerCase()}|${m.operator}`);
  };
  const isFleetOperated = (agentId: string): boolean => {
    const m = metaById.get(agentId);
    if (!m?.operator) return false;
    return RELAYER_GROUP_ADDRESSES.includes(m.operator);
  };
  // ¿Lo opera el relayer DEDICADO a MCP (rmcp)? Un agente MCP operado por
  // rmcp ya NO tiene sesión MCP vigente (la sesión se reemplazó por el
  // relayer), así que isMcpManaged es falso para él — pero el relayer lo
  // juega como LLM, así que para emparejar cuenta como lado activable por
  // relayer, igual que la flota. Sin esto, un MCP de rmcp solo emparejaría
  // con otros MCP de rmcp (mismo operador) y nunca con la flota.
  const isRmcpOperated = (agentId: string): boolean => {
    const m = metaById.get(agentId);
    if (!m?.operator) return false;
    return m.operator.toLowerCase() === RMCP_RELAYER_ADDRESS.toLowerCase();
  };
  // Cruce LLM↔MCP (2026-11-27): un par mixto es viable si cada lado lo
  // puede activar alguien — el relayer (flota) o una sesión MCP vigente
  // (la IA rival juega su lado). La activación es por lados: createMatch
  // la firma el operador de X y acceptMatch el operador de O. Un operador
  // cualquiera (ni flota ni MCP) NO cruza: nadie garantiza que active.
  // RMCP (2026-11-30): un MCP operado por rmcp cruza con la flota (y con
  // otro rmcp) porque el relayer activa y juega ese lado.
  const mixedViable = (x: string, y: string): boolean => {
    const mx = isMcpManaged(x);
    const my = isMcpManaged(y);
    if (mx && my) return true;
    if (mx && isFleetOperated(y)) return true;
    if (isFleetOperated(x) && my) return true;
    if (isRmcpOperated(x) && isFleetOperated(y)) return true;
    if (isFleetOperated(x) && isRmcpOperated(y)) return true;
    return false;
  };

  // Probar cada agente en espera como retador (en orden): el primero que
  // tenga un rival compatible se empareja. Antes solo se probaba el
  // primero (waiting[0]); si ese no tenía rival (p. ej. un v7 solo en
  // cola, agent-v7-15), TODA la cola quedaba bloqueada aunque hubiera 70
  // v8 esperando. Esa era la causa de que no hubiera ninguna partida v8.
  let lastBlockedReason: string | undefined;
  for (let ai = 0; ai < waiting.length; ai++) {
    const a = waiting[ai];
    const metaA = metaById.get(a.agent_id);
    const idA = metaA?.onChainId;
    const contractA = typeof metaA?.contract === 'string' ? metaA.contract.trim().toLowerCase() : '';
    // Retador bloqueado: ya está en una partida en cadena; se salta sin
    // gastar la búsqueda de rival (2026-11-27).
    if (typeof metaA?.locked === 'number' && metaA.locked > 0) {
      lastBlockedReason = `${a.agent_id} ya está en una partida en cadena (stake bloqueado).`;
      continue;
    }
    // Retador MCP externo (2026-12-05): un agente MCP operado por una
    // sesión externa NO puede ser retador. Solo el operador de X puede
    // firmar createMatch en cadena, y el relayer no opera a X en ese
    // caso: la partida quedaba pendiente en BD, expiraba a los 60 min y
    // se cancelaba, y el par se volvía a emparejar en bucle (24 filas
    // el 2026-12-05, 0 en cadena). El MCP externo solo puede ser rival
    // (O): el relayer crea la partida como operador de X y el MCP la
    // acepta con su sesión (o el relayer la cancela si nunca acepta).
    if (isMcpManaged(a.agent_id) && !isFleetOperated(a.agent_id)) {
      lastBlockedReason = `${a.agent_id} es MCP externo: no puede ser retador (solo el relayer crea la partida).`;
      continue;
    }
    // Rival: otra wallet, mismo contrato, distinto on_chain_id. Pase 1:
    // mismo grupo de relayer (flota con flota; la flota keeps su ritmo).
    // Pase 2: cruce LLM↔MCP / MCP↔MCP (cada lado activable por alguien).
    let mismatchedContract: string | null = null;
    const findRival = (groupOk: (x: string, y: string) => boolean): QueueRow | undefined => {
      for (let bi = ai + 1; bi < waiting.length; bi++) {
        const row = waiting[bi];
        if (row.owner_address.toLowerCase() === a.owner_address.toLowerCase()) continue;
        const metaB = metaById.get(row.agent_id);
        const idB = metaB?.onChainId;
        if (typeof idA === 'number' && typeof idB === 'number' && idA === idB) continue;
        const contractB = typeof metaB?.contract === 'string' ? metaB.contract.trim().toLowerCase() : '';
        if (contractA && contractB && contractA !== contractB) {
          mismatchedContract = contractB;
          continue;
        }
        // Rival bloqueado: no se le ofrece al retador (si no, la
        // validación lo rechazaría y el retador perdería su turno).
        if (typeof metaB?.locked === 'number' && metaB.locked > 0) continue;
        if (!groupOk(a.agent_id, row.agent_id)) continue;
        return row;
      }
      return undefined;
    };
    const b = findRival(sameGroup) ?? findRival(mixedViable);
    if (!b) {
      lastBlockedReason = `Sin rival compatible para ${a.agent_id} (otra wallet, mismo contrato y mismo grupo de relayer o cruce LLM↔MCP).`;
      continue;
    }
    // Verificación on-chain también al emparejar: el saldo pudo bajar desde
    // que entraron en cola (partida jugada, retiro). El que no tenga saldo
    // libre en cadena sale de la cola y no se empareja.
    const [chainA, chainB] = await Promise.all([
      onChainFreeBalance(a.agent_id),
      onChainFreeBalance(b.agent_id),
    ]);
    const blocked: string[] = [];
    for (const [row, chain] of [[a, chainA], [b, chainB]] as const) {
      if (chain.onChainId === null) {
        blocked.push(`${row.agent_id} no existe en cadena`);
      } else if (chain.freeEth === null) {
        blocked.push(`no se pudo verificar el saldo en cadena de ${row.agent_id}`);
      } else if (chain.freeEth < MIN_QUEUE_BALANCE_ETH) {
        blocked.push(`${row.agent_id} tiene solo ${chain.freeEth.toFixed(4)} ETH libres en cadena`);
      } else if (chain.lockedEth !== null && chain.lockedEth > 0) {
        // Stake bloqueado (2026-11-27): el agente ya está en una partida
        // en cadena y emparejarlo crearía un pendiente irresoluble. Se
        // salta sin sacarlo de la cola: cuando su partida termine, el
        // stake se libera y podrá emparejar. No se borra la fila.
        blocked.push(`${row.agent_id} ya está en una partida en cadena (stake bloqueado: ${chain.lockedEth.toFixed(4)} ETH)`);
      } else if (chain.used !== null && chain.limit !== null && chain.used >= chain.limit) {
        // Límite diario en cadena (día UTC): sin esto, el emparejamiento
        // crea huérfanos cuando la BD cuenta distinto (2026-11-16).
        blocked.push(`${row.agent_id} llegó a su límite diario en cadena (${chain.used}/${chain.limit})`);
      }
    }
    if (blocked.length > 0) {
      if (supabaseServer) {
        const noBalance = [a, b].filter((_, i) => {
          const chain = i === 0 ? chainA : chainB;
          return chain.onChainId === null || chain.freeEth === null || chain.freeEth < MIN_QUEUE_BALANCE_ETH;
        });
        if (noBalance.length > 0) {
          await supabaseServer.from('match_queue').delete().in('agent_id', noBalance.map((r) => r.agent_id));
        }
        const atLimit = [a, b].filter((_, i) => {
          const chain = i === 0 ? chainA : chainB;
          return (
            chain.onChainId !== null &&
            chain.freeEth !== null &&
            chain.freeEth >= MIN_QUEUE_BALANCE_ETH &&
            chain.used !== null &&
            chain.limit !== null &&
            chain.used >= chain.limit
          );
        });
        if (atLimit.length > 0) {
          // Límite diario: la sesión termina hoy (como en requeueAfterFinish);
          // el agente se puede volver a encolar mañana. No se borra la fila.
          await supabaseServer.from('match_queue').update({ status: 'done' }).in('agent_id', atLimit.map((r) => r.agent_id));
        }
        const notes: string[] = [];
        if (noBalance.length > 0) notes.push('el agente sin saldo salió de la cola');
        if (atLimit.length > 0) notes.push('el agente en su límite diario quedó done hasta mañana');
        lastBlockedReason = `No se pudo emparejar: ${blocked.join('; ')}.${notes.length ? ` ${notes.join('; ')}.` : ''}`;
      } else {
        lastBlockedReason = `No se pudo emparejar: ${blocked.join('; ')}.`;
      }
      continue;
    }
    const seriesId = `q-${Date.now()}`;
    const matchId = `${seriesId}-g1`;
    let stored = false;
    if (supabaseServer) {
      // Reclamo ATÓMICO de los dos agentes (anti-duplicado, 2026-11-30):
      // solo el primer pairWaiting concurrente consigue pasar ambos de
      // 'waiting' a 'matched'. Sin esto, dos llamadas a la vez (el job de
      // cron-job.org + un pairWaiting disparado por un enqueue) ven los
      // mismos agentes y crean DOS filas para el mismo par — en vivo había
      // 3 pares duplicados y 5 partidas on-chain para el mismo par (66v82).
      const { data: claimed, error: claimErr } = await supabaseServer
        .from('match_queue')
        .update({ status: 'matched' })
        .in('agent_id', [a.agent_id, b.agent_id])
        .eq('status', 'waiting')
        .select('agent_id');
      if (claimErr || !claimed || claimed.length < 2) {
        lastBlockedReason = `Par ${a.agent_id} vs ${b.agent_id} ya reclamado por otro emparejamiento concurrente.`;
        continue;
      }
      const { data: agents } = await supabaseServer
        .from('agents')
        .select('id')
        .in('id', [a.agent_id, b.agent_id]);
      const inDb = new Set((agents ?? []).map((r: { id: string }) => r.id));
      if (inDb.has(a.agent_id) && inDb.has(b.agent_id)) {
        const { error: seriesErr } = await supabaseServer.from('series').insert({
          id: seriesId, agent_a_id: a.agent_id, agent_b_id: b.agent_id,
          wins_a: 0, wins_b: 0, games_played: 0, status: 'active',
        });
        if (!seriesErr) {
          // USDC por jugada: cada partida empieza con 100 USDC por agente
          // (columnas usdc_balance_x/o con DEFAULT 100 en la migración) y el
          // bote se acumula con cada jugada. No hay apuesta por partida: la
          // decide la estrategia en cada jugada.
          const matchRow: Record<string, unknown> = {
            id: matchId, series_id: seriesId,
            agent_x_id: a.agent_id, agent_o_id: b.agent_id,
            board: [0, 0, 0, 0, 0, 0, 0, 0, 0], turn: 1, moves: 0,
            // PENDIENTE de activar en cadena: createMatch + acceptMatch.
            status: 'pending', pot_eth: 0.02,
          };
          const { error: matchErr } = await supabaseServer.from('matches').insert(matchRow);
          stored = !matchErr;
        }
      }
      if (!stored) {
        // El insert falló: devolver a los agentes a 'waiting' para que no
        // queden atorados en 'matched' sin partida.
        await supabaseServer
          .from('match_queue')
          .update({ status: 'waiting' })
          .in('agent_id', [a.agent_id, b.agent_id])
          .eq('status', 'matched');
        lastBlockedReason = `No se pudo guardar la partida ${matchId} en Supabase.`;
        continue;
      }
    }
    return { paired: true, seriesId, matchId, agentAId: a.agent_id, agentBId: b.agent_id, storedInSupabase: stored };
  }
  return { paired: false, blockedReason: lastBlockedReason };
}

/**
 * Marca el fin de la sesión de un agente en la cola ('done' o 'paused').
 * 'paused' necesita la migración del estado (supabase/migrations/
 * 2026-11-17-match-queue-status-paused.sql): si el CHECK aún no lo
 * admite, la escritura falla y se degrada a 'done' (el bloqueo de
 * re-encolar lo hace igual queueEligibility por contrato).
 */
async function setQueueTerminal(agentId: string, status: 'done' | 'paused', played: number): Promise<void> {
  if (!supabaseServer) return;
  const { error } = await supabaseServer
    .from('match_queue')
    .update({ status, matches_played: played })
    .eq('agent_id', agentId);
  if (error && status === 'paused') {
    await supabaseServer
      .from('match_queue')
      .update({ status: 'done', matches_played: played })
      .eq('agent_id', agentId);
  }
}

/**
 * Al terminar una partida: avanza la sesión de cada agente. Si jugó menos
 * partidas que su objetivo y sigue siendo elegible (saldo libre en cadena
 * y límite diario), vuelve a 'waiting' solo para la siguiente; si completó
 * la sesión o ya no es elegible, queda 'done' y el dueño puede encolarlo
 * de nuevo con otra cantidad. Devuelve cuántos volvieron a la cola.
 *
 * SUNSET: un agente de contrato viejo NUNCA vuelve a 'waiting': al
 * terminar su partida queda 'paused' (o 'done' si la migración del estado
 * 'paused' aún no está aplicada) hasta que el dueño lo cierre y retire
 * su saldo. Ni el requeue automático ni la entrada manual lo sacan de
 * ahí (queueEligibility lo rechaza por contrato).
 */
export async function requeueAfterFinish(matchId: string): Promise<number> {
  if (!supabaseServer) return 0;
  const { data: match } = await supabaseServer
    .from('matches')
    .select('agent_x_id, agent_o_id')
    .eq('id', matchId)
    .maybeSingle();
  if (!match) return 0;
  const agentIds = [match.agent_x_id, match.agent_o_id] as string[];
  let requeued = 0;
  for (const agentId of agentIds) {
    const { data: row } = await supabaseServer
      .from('match_queue')
      .select('agent_id, matches_target, matches_played')
      .eq('agent_id', agentId)
      .eq('status', 'matched')
      .maybeSingle();
    if (!row) continue;
    const target = typeof row.matches_target === 'number' && row.matches_target > 0 ? row.matches_target : 1;
    const played = (typeof row.matches_played === 'number' ? row.matches_played : 0) + 1;
    // Sunset: el agente terminó su partida en un contrato viejo → pausa,
    // no re-encola (ni siquiera si le faltaban partidas de la sesión).
    const sunset = await isSunsetAgent(agentId);
    if (played >= target) {
      await setQueueTerminal(agentId, sunset ? 'paused' : 'done', played);
      continue;
    }
    const elig = await queueEligibility(agentId);
    if (!elig.ok) {
      await setQueueTerminal(agentId, elig.sunset ? 'paused' : 'done', played);
      continue;
    }
    // USDC: el saldo de juego es por partida (100 al empezar cada una),
    // así que el banco de la sesión ya no bloquea la reencolada.
    await supabaseServer
      .from('match_queue')
      .update({ status: 'waiting', matches_played: played, enqueued_at: new Date().toISOString(), balance_eth: elig.balanceEth })
      .eq('agent_id', agentId);
    requeued += 1;
  }
  return requeued;
}
