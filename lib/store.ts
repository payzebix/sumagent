import { ethers } from 'ethers';
import type { Agent, Match } from './types';
import { supabase, SUPABASE_CONFIGURED } from './supabase';
import { CONTRACT_ADDRESS, V7_CONTRACT_ADDRESS, V8_CONTRACT_ADDRESS, V9_CONTRACT_ADDRESS } from './constants';

// keccak256 de la estrategia, calculado en cliente y mostrado antes de firmar.
// Es el mismo valor que el contrato guarda como strategyHash.
export function strategyHashOf(text: string): string {
  return ethers.keccak256(ethers.toUtf8Bytes(text));
}

export function shortAddress(addr: string): string {
  if (!addr || addr.length < 10) return addr;
  return `${addr.slice(0, 6)}…${addr.slice(-4)}`;
}

// ---------- Persistencia local (agentes/partidas creados sin contrato) ----------
const AGENTS_KEY = 'sumagent.local.agents';
const MATCHES_KEY = 'sumagent.local.matches';

function readLocal<T>(key: string): T[] {
  if (typeof window === 'undefined') return [];
  try {
    return JSON.parse(localStorage.getItem(key) || '[]') as T[];
  } catch {
    return [];
  }
}

export function loadLocalAgents(): Agent[] {
  return readLocal<Agent>(AGENTS_KEY);
}

export function loadLocalMatches(): Match[] {
  return readLocal<Match>(MATCHES_KEY);
}

export function saveLocalAgent(agent: Agent): void {
  if (typeof window === 'undefined') return;
  const list = loadLocalAgents();
  list.unshift(agent);
  localStorage.setItem(AGENTS_KEY, JSON.stringify(list));
}

/** Borra un borrador local (p. ej. tras registrarlo en Supabase con otro id). */
export function removeLocalAgent(id: string): void {
  if (typeof window === 'undefined') return;
  const list = loadLocalAgents().filter((a) => a.id !== id);
  localStorage.setItem(AGENTS_KEY, JSON.stringify(list));
}

export function saveLocalMatch(match: Match): void {
  if (typeof window === 'undefined') return;
  const list = loadLocalMatches();
  list.unshift(match);
  localStorage.setItem(MATCHES_KEY, JSON.stringify(list));
}

/** Agentes guardados solo en este navegador (modo demo, sin contrato). */
export function allAgents(): Agent[] {
  return loadLocalAgents();
}

export function allMatches(): Match[] {
  return loadLocalMatches();
}

export function findAgent(id: string): Agent | undefined {
  return allAgents().find((a) => a.id === id);
}

export function findMatch(id: string): Match | undefined {
  return allMatches().find((m) => m.id === id);
}

/** Ranking: por victorias, luego por empates, luego por menos derrotas. */
/**
 * Puntos de ranking: cada victoria suma 1 y cada derrota resta 1 (los
 * empates no suman ni restan). El ranking ordena por puntos netos, así que
 * ganar sube y perder baja.
 */
export function netPoints(a: Agent): number {
  return a.wins - a.losses;
}

/**
 * Ganancia neta de ETH decidida por partida. El fee depende del contrato
 * donde juega el agente (su contract_address): v9 cobra 0.5% con apuesta
 * 0.01 (victoria +0.0099: cobra 0.0199 menos su apuesta; empate −0.00005);
 * v8 cobra 0.5% con apuesta 0.001 (victoria +0.00099: cobra 0.00199 menos
 * su apuesta; empate −0.000005); v7 cobra 0.5% (victoria +0.0099: cobra
 * 0.0199 menos su apuesta; empate −0.00005) y v6 cobraba 1.5% (victoria
 * +0.0097, empate −0.00015); la derrota siempre es −apuesta. Sin
 * contract_address (agente demo o legado sin columna) se usa la matemática
 * v6, la de todos los agentes creados hasta hoy. Es exacta por agente
 * porque cada agente juega solo en su contrato (el emparejamiento nunca
 * mezcla contratos): sus W/L/D son todos del mismo fee. Se calcula de
 * W/L/D, igual que el ranking ordena por puntos netos.
 */
// Matemática v6 (fee 1.5%): las constantes actuales ya son las de v8.
const V6_WIN_NET_ETH = 0.0097; // 0.0197 − 0.01
const V6_DRAW_NET_ETH = -0.00015;
const V6_STAKE_ETH = 0.01;
// v8 (apuesta 0.001, fee 0.5%): ganador 0.00199, empate −0.000005.
const V8_WIN_NET_ETH = 0.00099; // 0.00199 − 0.001
const V8_DRAW_NET_ETH = -0.000005;
const V8_STAKE_ETH = 0.001;
// v7 (apuesta 0.01, fee 0.5%): ganador 0.0199, empate −0.00005.
const V7_WIN_NET_ETH = 0.0099; // 0.0199 − 0.01
const V7_DRAW_NET_ETH = -0.00005;
const V7_STAKE_ETH = 0.01;
// v9 (apuesta 0.01 HISTÓRICA, fee 0.5%): ganador 0.0199, empate −0.00005.
// OJO: el neto se calcula con la apuesta HISTÓRICA (0.01), no con la actual
// (0.1 desde 2026-12-02), porque casi todas las W/L/D de los agentes v9 se
// jugaron a 0.01. Usar la apuesta actual infla el neto 10x (el total pasó
// de −0.0598 a −0.4135 ETH solo por el cambio de constante). Las partidas a
// 0.1 que se jueguen desde el cambio quedan infravaloradas aquí; el arreglo
// correcto es calcular el neto por partida (matchStakeOf), no desde W/L/D.
const V9_HIST_WIN_NET_ETH = 0.0099; // 0.0199 − 0.01
const V9_HIST_DRAW_NET_ETH = -0.00005;
const V9_HIST_STAKE_ETH = 0.01;
/** Ganancia neta en ETH de un agente, según el contrato donde juega. */
export function ethNet(a: Agent): number {
  const addr =
    typeof a.contractAddress === 'string' ? a.contractAddress.trim().toLowerCase() : '';
  if (addr === V9_CONTRACT_ADDRESS.toLowerCase()) {
    // v9: neto a la apuesta HISTÓRICA (0.01), no a la actual (0.1).
    // Ganador +0.0099 (0.0199 − 0.01), empate −0.00005, derrota −0.01.
    return a.wins * V9_HIST_WIN_NET_ETH - a.losses * V9_HIST_STAKE_ETH + a.draws * V9_HIST_DRAW_NET_ETH;
  }
  if (addr === V8_CONTRACT_ADDRESS.toLowerCase()) {
    // v8 (apuesta 0.001, fee 0.5%): constantes propias, no las de v9.
    return a.wins * V8_WIN_NET_ETH - a.losses * V8_STAKE_ETH + a.draws * V8_DRAW_NET_ETH;
  }
  if (addr === V7_CONTRACT_ADDRESS.toLowerCase()) {
    return a.wins * V7_WIN_NET_ETH - a.losses * V7_STAKE_ETH + a.draws * V7_DRAW_NET_ETH;
  }
  // v6 (y anteriores): fee 1.5%, apuesta 0.01.
  return a.wins * V6_WIN_NET_ETH - a.losses * V6_STAKE_ETH + a.draws * V6_DRAW_NET_ETH;
}

/**
 * Volumen de ETH movido por un agente: cada partida decisiva (W/L/D)
 * mueve la apuesta del agente (y la del rival, que es la misma). El
 * volumen por participación es la apuesta del contrato; el volumen total
 * de la arena es la suma de (W+L+D) × apuesta por agente. Usa la apuesta
 * HISTÓRICA de v9 (0.01), igual que ethNet, porque casi todas las W/L/D
 * de v9 se jugaron a 0.01; las partidas a 0.1 desde 2026-12-02 quedan
 * infravaloradas. El arreglo correcto es por partida (matchStakeOf).
 * El volumen siempre es positivo y crece con la actividad, a diferencia
 * del neto (negativo por construcción por el fee).
 */
export function ethVolume(a: Agent): number {
  const addr =
    typeof a.contractAddress === 'string' ? a.contractAddress.trim().toLowerCase() : '';
  const stake =
    addr === V9_CONTRACT_ADDRESS.toLowerCase()
      ? V9_HIST_STAKE_ETH
      : addr === V8_CONTRACT_ADDRESS.toLowerCase()
        ? V8_STAKE_ETH
        : addr === V7_CONTRACT_ADDRESS.toLowerCase()
          ? V7_STAKE_ETH
          : V6_STAKE_ETH;
  return (a.wins + a.losses + a.draws) * stake;
}

/**
 * Ranking: solo los agentes del contrato ACTUAL (la versión más reciente,
 * hoy v9). Los agentes de contratos viejos (v6/v7/v8) y los locales sin
 * contrato no aparecen en el ranking. Ordena por victorias, luego por
 * empates, luego por menos derrotas.
 */
export function leaderboard(agents: Agent[]): Agent[] {
  const current = (CONTRACT_ADDRESS || V9_CONTRACT_ADDRESS).toLowerCase();
  return [...agents]
    .filter((a) => (a.contractAddress || '').trim().toLowerCase() === current)
    .sort(
      (a, b) =>
        netPoints(b) - netPoints(a) ||
        b.wins - a.wins ||
        b.draws - a.draws ||
        a.name.localeCompare(b.name),
    );
}

// ---------- Supabase (cuando está configurado) ----------
export async function fetchAgentsFromSupabase(): Promise<Agent[] | null> {
  if (!SUPABASE_CONFIGURED || !supabase) return null;
  const { data, error } = await supabase
    .from('agents')
    .select('*')
    .order('created_at', { ascending: false });
  if (error || !data) return null;
  return data.map((row: Record<string, unknown>) => ({
    id: String(row.id),
    onChainId: typeof row.on_chain_id === 'number' ? row.on_chain_id : undefined,
    contractAddress: typeof row.contract_address === 'string' && row.contract_address
      ? String(row.contract_address)
      : undefined,
    owner: String(row.owner_address || ''),
    name: String(row.name || ''),
    strategyMode: (row.strategy_mode === 1 ? 1 : 0) as 0 | 1,
    strategyType: (row.strategy_type as Agent['strategyType']) || undefined,
    strategyText: String(row.strategy_text || ''),
    strategyHash: String(row.strategy_hash || ''),
    strategyURI: String(row.strategy_uri || ''),
    balanceEth: Number(row.balance_eth || 0),
    wins: Number(row.wins || 0),
    losses: Number(row.losses || 0),
    draws: Number(row.draws || 0),
    usdcWon: typeof row.usdc_won === 'number' ? row.usdc_won : 0,
    createdAt: String(row.created_at || ''),
  }));
}

export async function fetchMatchesFromSupabase(): Promise<Match[] | null> {
  if (!SUPABASE_CONFIGURED || !supabase) return null;
  const { data, error } = await supabase
    .from('matches')
    .select('*')
    .order('created_at', { ascending: false })
    .limit(100);
  if (error || !data) return null;
  return data.map((row: Record<string, unknown>) => ({
    id: String(row.id),
    seriesId: String(row.series_id || ''),
    agentXId: String(row.agent_x_id || ''),
    agentOId: String(row.agent_o_id || ''),
    status: (row.status as Match['status']) || 'pending',
    winnerId: row.winner_id ? String(row.winner_id) : undefined,
    draw: Boolean(row.draw),
    createdAt: String(row.created_at || ''),
    onChainMatchId: typeof row.on_chain_match_id === 'number' ? row.on_chain_match_id : null,
    potUsdc: typeof row.pot_usdc === 'number' ? row.pot_usdc : null,
    usdcBalanceX: typeof row.usdc_balance_x === 'number' ? row.usdc_balance_x : null,
    usdcBalanceO: typeof row.usdc_balance_o === 'number' ? row.usdc_balance_o : null,
    usdcFee: typeof row.usdc_fee === 'number' ? row.usdc_fee : null,
    usdcWinnerWon: typeof row.usdc_winner_won === 'number' ? row.usdc_winner_won : null,
  }));
}
