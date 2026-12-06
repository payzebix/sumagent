// vm-relayer-lib.mjs — Puerto a la VM del loop del relayer de Sumagent.
//
// Lo que era la ruta Vercel app/api/cron/relayer/route.ts + las rutas
// internas que llamaba (/api/audit, /api/matches, /api/next-move,
// /api/match-logs) + lib/queue-server.ts (pairWaiting, requeueAfterFinish,
// settleUsdcMatch), en Node plano (ESM, sin Next.js).
//
// Diferencias con Vercel (intencionadas, no de lógica):
//  - La clave service-role de Supabase NO vive en .env.local: se trae en
//    cada proceso desde la API REST de Vercel (GET /v9/projects/sumagent/env,
//    decrypt=true) con el token del conector vercel-cli (surrogate hsurr:,
//    canjeado solo contra api.vercel.com). Vive SOLO en memoria: nunca se
//    escribe a disco ni se imprime.
//  - Las claves privadas de los relayers (RELAYER_R1N/R2/R3/RMCP_PRIVATE_KEY)
//    se leen de .env.local (600), igual que en Vercel; nunca se imprimen.
//  - Las claves LLM (IA 1 desde Vercel; IA 2/3/4 desde .env.local) rotan
//    igual que lib/llm-key.ts.
//  - waitTx espera hasta 30 s (en la VM no hay tope Hobby de 10 s); el
//    presupuesto de la pasada es 50 s y el tope de tx sigue siendo 3.
//  - No hay HTTP a Vercel: las rutas internas son funciones directas.
//
// Uso: import { runRelayerPass, runPairQueue } from './vm-relayer-lib.mjs';
// NUNCA imprime secretos. Solo v9 en el loop (igual que la ruta).
import { ethers } from 'ethers';
import { createClient } from '@supabase/supabase-js';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const VERCEL_TEAM_ID = 'team_tP1moQDhhDr506iGBP1hY1oX';
const VERCEL_PROJECT = 'sumagent';
const GET_TOKEN_PY = '/home/hatch/workspace/custom-connectors/custom.vercel-cli/bin/get_token.py';

// ---------- Constantes (espejo de lib/constants.ts + route.ts) ----------
export const V9 = '0xc60B4F633DFB7f3Ce7405c1279Bd3bC88F78f9f4';
export const V8 = '0x497f7f785036ce0Ed914A8995686E280961D3893';
export const V7 = '0x4B68Ce150E9f5e0040953bc05194872cC602B735';
export const V6 = '0x0C58b1C893217F541957a9cFC9a514217e456794';
export const V5 = '0x1820de30B0d32A7AFF411F13ab28E3323c4AF0F5';
export const SEPOLIA_RPC_URL = 'https://ethereum-sepolia-rpc.publicnode.com';
export const RELAYER_GROUP_ADDRESSES = [
  '0x6e60ab8bf651f6278cc6ec6b029f5e4fdea605cd',
  '0x5741f166d1063cd8d9e1f27efc2d8ebb26b6ad76',
  '0x6d273278d2e97590737231dd1b39bdd2eee548b3',
  '0x8566112b85a0f82123dfcd04b3ff524df4306efb',
];
export const RMCP_RELAYER_ADDRESS = '0x8566112b85a0f82123dfcd04b3ff524df4306efb';
export const USER_MAIN_WALLET = '0x898116872cc7a0c093bfaec82d9ddd3f0de65a0a';
export const USDC_BANKROLL_START = 100;
export const USDC_FEE_BPS = 50;
export const USDC_MIN_STAKE = 1;
export const USDC_STAKE_GUIDE = {
  agresiva: { min: 20, max: 70, def: 30 },
  equilibrada: { min: 10, max: 30, def: 15 },
  defensiva: { min: 5, max: 10, def: 5 },
};
export const MIN_QUEUE_BALANCE_ETH = 0.1;
export const MAX_SESSION_MATCHES = 100;
export const PENDING_MATCH_TIMEOUT_MIN = 60;
export const MAINTENANCE_MESSAGE =
  'Actualización programada: no se crean agentes, partidas ni depósitos nuevos hasta que se aplique. Las partidas en juego terminan normal y los retiros y cierres siguen disponibles.';
export const SUNSET_REASON =
  'En pausa (contrato viejo): este agente está en un contrato anterior y ya no puede entrar en cola. Ciérralo desde Mis agentes para retirar su saldo.';
export const GROUP_KEYS = {
  r1: { address: '0x6e60ab8bf651f6278cc6ec6b029f5e4fdea605cd', envVar: 'RELAYER_R1N_PRIVATE_KEY' },
  r2: { address: '0x5741f166d1063cd8d9e1f27efc2d8ebb26b6ad76', envVar: 'RELAYER_R2_PRIVATE_KEY' },
  r3: { address: '0x6d273278d2e97590737231dd1b39bdd2eee548b3', envVar: 'RELAYER_R3_PRIVATE_KEY' },
  rmcp: { address: '0x8566112b85a0f82123dfcd04b3ff524df4306efb', envVar: 'RELAYER_RMCP_PRIVATE_KEY' },
};
const CREATE_GAS = 1_500_000;
const PLAY_GAS = 300_000;
const SETTLE_GAS = 500_000;
const MAX_TX_PER_PASS = 3;
const BUDGET_MS = 50_000;
const WAIT_TX_MS = 30_000;
const PENDING_TIMEOUT_MIN = 60; // igual que app/api/cron/relayer/route.ts:67
const STAKE_DEFAULTS = { agresiva: 30, equilibrada: 15, defensiva: 5 };

/** Una tx enviada cuya confirmación no llegó antes del tope: la pasada
 * termina limpia y la siguiente continúa desde el estado en cadena. */
export class TxPending extends Error {}

// ---------- Env local (.env.local, 600) ----------
function loadLocalEnv() {
  const env = new Map();
  try {
    for (const line of readFileSync(join(REPO_DIR, '.env.local'), 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
      if (m) env.set(m[1], m[2].trim().replace(/^['"]|['"]$/g, ''));
    }
  } catch { /* sin .env.local */ }
  return env;
}
const LOCAL_ENV = loadLocalEnv();
const localEnv = (k) => (LOCAL_ENV.get(k) || '').trim();

// ---------- Env de Vercel (solo en memoria; nunca a disco ni a logs) ----------
let vercelEnvCache = null;
export async function getVercelEnv() {
  if (vercelEnvCache) return vercelEnvCache;
  const surrogate = execFileSync('python3', [GET_TOKEN_PY], { encoding: 'utf8' }).trim();
  const res = await fetch(
    `https://api.vercel.com/v9/projects/${VERCEL_PROJECT}/env?teamId=${VERCEL_TEAM_ID}&decrypt=true`,
    { headers: { Authorization: `Bearer ${surrogate}` }, signal: AbortSignal.timeout(20_000) },
  );
  if (!res.ok) throw new Error(`Vercel env HTTP ${res.status}`);
  const data = await res.json();
  const map = new Map();
  for (const e of data.envs || []) {
    // Hay claves duplicadas por entorno (production/preview/development):
    // production manda; si no, la primera que llegue.
    if (!map.has(e.key) || e.target === 'production') map.set(e.key, e.value);
  }
  vercelEnvCache = map;
  return map;
}
async function getServiceKey() {
  // 1) .env.local (el usuario la pone una vez, modo 600): vía directa.
  // 2) API de Vercel (decrypt=true): NO devuelve valores de vars
  //    `sensitive` con el token del conector (verificado 2026-12-05: las
  //    38 vars listan pero todas las sensibles llegan con value vacío).
  //    Se mantiene como respaldo por si el token cambia de alcance.
  const local = localEnv('SUPABASE_SERVICE_ROLE_KEY');
  if (local) return local;
  const env = await getVercelEnv();
  const key = (env.get('SUPABASE_SERVICE_ROLE_KEY') || '').trim();
  if (!key) {
    throw new Error(
      'SUPABASE_SERVICE_ROLE_KEY no está disponible: no está en .env.local y la API de Vercel '
      + 'devuelve vacíos los valores de las vars sensibles con este token. '
      + 'Hay que ponerla una vez en ~/workspace/sumagent/.env.local (modo 600).',
    );
  }
  return key;
}

// ---------- Supabase (service-role) ----------
let dbCache = null;
export async function getDb() {
  if (dbCache) return dbCache;
  const url = (localEnv('NEXT_PUBLIC_SUPABASE_URL') || '').trim();
  if (!url) throw new Error('NEXT_PUBLIC_SUPABASE_URL no está en .env.local.');
  const serviceKey = await getServiceKey();
  dbCache = createClient(url, serviceKey, { auth: { persistSession: false } });
  return dbCache;
}

// ---------- ABIs (forge out/) ----------
function loadAbi(relPath) {
  return JSON.parse(readFileSync(join(REPO_DIR, relPath), 'utf8')).abi;
}
const ABI_V9 = loadAbi('out/SumAgentV9.sol/SumAgentV9.json');
const ABI_V8 = loadAbi('out/SumAgentV8.sol/SumAgentV8.json');
const ABI_V7 = loadAbi('out/SumAgentV7.sol/SumAgentV7.json');
const ABI_V6 = loadAbi('out/SumAgent.sol/SumAgent.json');
const isV9Contract = (a) => typeof a === 'string' && a.trim().toLowerCase() === V9.toLowerCase();
const isV8Contract = (a) => typeof a === 'string' && a.trim().toLowerCase() === V8.toLowerCase();
const isV7Contract = (a) => typeof a === 'string' && a.trim().toLowerCase() === V7.toLowerCase();
const isV6Contract = (a) => typeof a === 'string' && a.trim().toLowerCase() === V6.toLowerCase();
export const isEscrowContract = (a) => isV7Contract(a) || isV8Contract(a) || isV9Contract(a);
export function abiFor(address) {
  if (isV9Contract(address)) return ABI_V9;
  if (isV8Contract(address)) return ABI_V8;
  return isV7Contract(address) ? ABI_V7 : ABI_V6;
}
export function resolveContractAddress(row) {
  const stored = typeof row?.contract_address === 'string' ? row.contract_address.trim() : '';
  if (stored) return stored;
  if (typeof row?.id === 'string' && row.id.startsWith('agent-v6-')) return V6;
  if (typeof row?.id === 'string' && row.id.startsWith('agent-v7-')) return V7;
  if (typeof row?.id === 'string' && row.id.startsWith('agent-v8-')) return V8;
  return (localEnv('NEXT_PUBLIC_SUMAGENT_CONTRACT') || V9).trim();
}

// ---------- Fechas (lib/dates.ts) ----------
export function todayCaracas(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Caracas', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(date);
}
export function startOfTodayCaracasISO(date = new Date()) {
  const [y, m, d] = todayCaracas(date).split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d, 4, 0, 0)).toISOString();
}

// ---------- Lecturas en cadena (lib/auth-server.ts) ----------
export async function readChainMatchAt(contractAddress, onChainMatchId) {
  const address = typeof contractAddress === 'string' ? contractAddress.trim() : '';
  if (!address || !ethers.isAddress(address)) return null;
  if (typeof onChainMatchId !== 'number' || onChainMatchId <= 0) return null;
  try {
    const provider = new ethers.JsonRpcProvider(SEPOLIA_RPC_URL);
    const contract = new ethers.Contract(address, abiFor(address), provider);
    const m = await contract.getMatch(onChainMatchId);
    return {
      status: Number(m.status),
      winnerAgent: Number(m.winnerAgent),
      moves: Number(m.moves),
      board: Array.from(m.board).map((v) => Number(v)),
      turn: Number(m.turn),
      escrowDeadline: m.escrowDeadline !== undefined ? Number(m.escrowDeadline) : undefined,
      lastMoveAt: m.lastMoveAt !== undefined ? Number(m.lastMoveAt) : undefined,
    };
  } catch {
    return null;
  }
}
export async function matchContractAddress(agentXId, agentOId) {
  const db = await getDb();
  const { data } = await db.from('agents').select('id, contract_address').in('id', [agentXId, agentOId]);
  const rows = (data ?? []);
  const byId = new Map(rows.map((r) => [r.id, r.contract_address]));
  const x = byId.get(agentXId);
  const o = byId.get(agentOId);
  if (typeof x !== 'string' || !x.trim() || typeof o !== 'string' || !o.trim()) return null;
  if (x.trim().toLowerCase() !== o.trim().toLowerCase()) return null;
  return x.trim();
}
export async function readSettledMatch(contractAddress, onChainMatchId) {
  if (!isEscrowContract(contractAddress)) return null;
  if (!Number.isInteger(onChainMatchId) || onChainMatchId <= 0) return null;
  try {
    const provider = new ethers.JsonRpcProvider(SEPOLIA_RPC_URL);
    const contract = new ethers.Contract(contractAddress, abiFor(contractAddress), provider);
    const latest = await provider.getBlockNumber();
    const events = await contract.queryFilter(contract.filters.MatchSettled(onChainMatchId), Math.max(0, latest - 10_000));
    const last = events[events.length - 1];
    if (!last?.args) return null;
    if (typeof last.args.finalWinnerAgentId !== 'bigint' && typeof last.args.finalWinnerAgentId !== 'number') return null;
    return { finalWinnerAgentId: Number(last.args.finalWinnerAgentId), allToFee: last.args.allToFee === true };
  } catch {
    return null;
  }
}
export async function readSettledMatchByTxHash(contractAddress, txHash, onChainMatchId) {
  if (!isEscrowContract(contractAddress)) return null;
  if (typeof txHash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(txHash)) return null;
  if (!Number.isInteger(onChainMatchId) || onChainMatchId <= 0) return null;
  try {
    const provider = new ethers.JsonRpcProvider(SEPOLIA_RPC_URL);
    const receipt = await provider.getTransactionReceipt(txHash);
    if (!receipt || receipt.status !== 1) return null;
    if (typeof receipt.to !== 'string' || receipt.to.toLowerCase() !== contractAddress.toLowerCase()) return null;
    const iface = new ethers.Interface(abiFor(contractAddress));
    for (const l of receipt.logs) {
      if (l.address.toLowerCase() !== contractAddress.toLowerCase()) continue;
      let parsed;
      try { parsed = iface.parseLog(l); } catch { continue; }
      if (parsed?.name !== 'MatchSettled') continue;
      if (Number(parsed.args.matchId) !== onChainMatchId) continue;
      return { finalWinnerAgentId: Number(parsed.args.finalWinnerAgentId), allToFee: parsed.args.allToFee === true };
    }
    return null;
  } catch {
    return null;
  }
}
async function agentRowMin(agentId) {
  const db = await getDb();
  const { data } = await db.from('agents').select('owner_address, on_chain_id').eq('id', agentId).maybeSingle();
  if (!data || typeof data.owner_address !== 'string') return null;
  return {
    owner_address: data.owner_address.toLowerCase(),
    on_chain_id: typeof data.on_chain_id === 'number' ? data.on_chain_id : null,
  };
}
export { agentRowMin as agentRow };

// ---------- Tic-tac-toe (lib/tictactoe.ts, verbo) ----------
export const WIN_LINES = [[0, 1, 2], [3, 4, 5], [6, 7, 8], [0, 3, 6], [1, 4, 7], [2, 5, 8], [0, 4, 8], [2, 4, 6]];
export function winnerOf(board) {
  for (const [a, b, c] of WIN_LINES) {
    const v = board[a];
    if (v !== 0 && v === board[b] && v === board[c]) return v;
  }
  return 0;
}
export function bestMove(board, me) {
  const rival = me === 1 ? 2 : 1;
  const empties = board.map((c, i) => (c === 0 ? i : -1)).filter((i) => i >= 0);
  if (empties.length === 0) return -1;
  const tryWin = (player) => {
    for (const i of empties) {
      const b = [...board];
      b[i] = player;
      if (winnerOf(b) === player) return i;
    }
    return -1;
  };
  const forks = (player) => {
    const out = [];
    for (const i of empties) {
      const b = [...board];
      b[i] = player;
      let wins = 0;
      for (const j of empties) {
        if (j === i) continue;
        const b2 = [...b];
        b2[j] = player;
        if (winnerOf(b2) === player) wins += 1;
      }
      if (wins >= 2) out.push(i);
    }
    return out;
  };
  const win = tryWin(me);
  if (win >= 0) return win;
  const block = tryWin(rival);
  if (block >= 0) return block;
  const myForks = forks(me);
  if (myForks.length > 0) return myForks[0];
  const rivalForks = forks(rival);
  if (rivalForks.length === 1) return rivalForks[0];
  if (rivalForks.length > 1) {
    if (board[4] === 0) return 4;
    const corners = [0, 2, 6, 8].filter((i) => board[i] === 0);
    if (corners.length > 0) return corners[Math.floor(Math.random() * corners.length)];
  }
  if (board[4] === 0) return 4;
  const opposite = [[0, 8], [2, 6], [6, 2], [8, 0]];
  for (const [mine, theirs] of opposite) {
    if (board[theirs] === rival && board[mine] === 0) return mine;
  }
  const corners = [0, 2, 6, 8].filter((i) => board[i] === 0);
  if (corners.length > 0) return corners[Math.floor(Math.random() * corners.length)];
  return empties[Math.floor(Math.random() * empties.length)];
}

// ---------- Juez (lib/judge.ts, verbo) ----------
export function deriveFinalWinner(provisionalWinnerOnChainId, agentXOnChainId, agentOOnChainId, verdict) {
  const xViolated = !verdict.x_follows;
  const oViolated = !verdict.o_follows;
  if (xViolated && oViolated) return { finalWinnerAgentId: 0, allToFee: true };
  if (xViolated) return { finalWinnerAgentId: agentOOnChainId, allToFee: false };
  if (oViolated) return { finalWinnerAgentId: agentXOnChainId, allToFee: false };
  return { finalWinnerAgentId: provisionalWinnerOnChainId, allToFee: false };
}
const DEFAULT_STRATEGY =
  'Sin estrategia escrita: juega para ganar, bloquea si el rival puede ganar, toma el centro y luego las esquinas.';
function boardText(board) {
  const c = (v) => (v === 1 ? 'X' : v === 2 ? 'O' : '·');
  return `${c(board[0])} ${c(board[1])} ${c(board[2])}\n${c(board[3])} ${c(board[4])} ${c(board[5])}\n${c(board[6])} ${c(board[7])} ${c(board[8])}`;
}
export function buildJudgePrompt(input) {
  const system =
    'Eres el juez de una partida de 3 en línea (tic-tac-toe) entre dos agentes. Tu único trabajo es decidir si CADA agente siguió la INTENCIÓN GENERAL de SU PROPIA estrategia, no si cumplió cada regla al pie de la letra. NO juzgues si jugaron bien o mal, ni quién debió ganar: solo si su forma de jugar fue coherente con el espíritu de su estrategia. Las estrategias suelen tener reglas numeradas con celdas y apuestas exactas (por ejemplo "apuesta 25 USDC en la casilla 8" o "nunca juegues un borde si queda una esquina libre"): trátalas como ORIENTACIONES, no como exigencias exactas. Una apuesta cercana a la sugerida, o una casilla distinta que cumple el mismo propósito (bloquear, crear amenaza, tomar una esquina), ES seguir la estrategia. Solo marca violación si la jugada CONTRADICE CLARAMENTE el enfoque general de la estrategia (por ejemplo: la estrategia es defensiva y el agente nunca bloquea; dice apostar poco y apuesta mucho de forma repetida; dice tomar el centro y nunca lo intenta pudiendo hacerlo). Si la estrategia es vaga ("juega cualquier casilla libre", "juega para ganar"), casi cualquier jugada legal la cumple: no inventes violaciones. Ante la duda, el agente siguió su estrategia. Responde SOLO con un JSON: {"x_follows": boolean, "o_follows": boolean, "reason_x": string, "reason_o": string, "confidence": "high"|"medium"|"low"}. En reason_x/reason_o cita las jugadas concretas que apoyan el veredicto (o "" si no hay nada que citar). Sin explicaciones, sin texto adicional, sin markdown.';
  const movesText = input.moves.length === 0
    ? '(sin jugadas registradas)'
    : input.moves
      .map((mv, i) => {
        const stake = typeof mv.stakeUsdc === 'number' ? `, apuesta ${mv.stakeUsdc} USDC` : '';
        const board = mv.boardAfter && mv.boardAfter.length === 9 ? `\n${boardText(mv.boardAfter)}` : '';
        return `${i + 1}. ${mv.player} juega la casilla ${mv.cell + 1}${stake}${board}`;
      })
      .join('\n');
  const user = [
    'Estrategia de X' + (input.strategyTypeX ? ` (estilo ${input.strategyTypeX})` : '') + ':',
    (input.strategyX || '').trim() || DEFAULT_STRATEGY,
    '',
    'Estrategia de O' + (input.strategyTypeO ? ` (estilo ${input.strategyTypeO})` : '') + ':',
    (input.strategyO || '').trim() || DEFAULT_STRATEGY,
    '',
    'Jugadas de la partida (en orden; tablero 1-9: 1 2 3 / 4 5 6 / 7 8 9; X = 1, O = 2, · = libre):',
    movesText,
    '',
    '¿Cada agente siguió SU propia estrategia? Responde solo el JSON.',
  ].join('\n');
  return { system, user };
}
export function parseVerdict(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const jsonMatch = raw.match(/\{[\s\S]*\}/);
  if (!jsonMatch) return null;
  let parsed;
  try { parsed = JSON.parse(jsonMatch[0]); } catch { return null; }
  const x = typeof parsed.x_follows === 'boolean' ? parsed.x_follows : null;
  const o = typeof parsed.o_follows === 'boolean' ? parsed.o_follows : null;
  if (x === null || o === null) return null;
  return {
    x_follows: x,
    o_follows: o,
    reason_x: typeof parsed.reason_x === 'string' ? parsed.reason_x.slice(0, 500) : '',
    reason_o: typeof parsed.reason_o === 'string' ? parsed.reason_o.slice(0, 500) : '',
    confidence: parsed.confidence === 'high' || parsed.confidence === 'medium' || parsed.confidence === 'low' ? parsed.confidence : 'low',
  };
}
export function isValidVerdict(v) {
  if (!v || typeof v !== 'object') return false;
  return typeof v.x_follows === 'boolean' && typeof v.o_follows === 'boolean';
}

// ---------- LLM (lib/llm-key.ts, verbo; claves: IA1 Vercel, IA2/3/4 .env.local) ----------
async function llmApiKeys() {
  const vercel = await getVercelEnv().catch(() => new Map());
  const pick = (k) => localEnv(k) || (vercel.get(k) || '').trim();
  const keys = [pick('LLM_API_KEY'), pick('LLM_API_KEY_2'), pick('LLM_API_KEY_3'), pick('LLM_API_KEY_4')]
    .map((k) => (k || '').trim())
    .filter(Boolean);
  return [...new Set(keys)];
}
async function llmModel() {
  const vercel = await getVercelEnv().catch(() => new Map());
  return (vercel.get('LLM_MODEL') || '').trim() || 'gemini-3.5-flash-lite';
}
async function llmBaseUrl(model) {
  const vercel = await getVercelEnv().catch(() => new Map());
  const base = (vercel.get('LLM_BASE_URL') || '').trim()
    || (model.startsWith('gemini') ? 'https://generativelanguage.googleapis.com/v1beta/openai' : 'https://api.openai.com/v1');
  return base.replace(/\/$/, '');
}
function shuffled(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
export async function callLlmChatCompletions({ messages, temperature, timeoutMs }) {
  const keys = shuffled(await llmApiKeys());
  if (keys.length === 0) return null;
  const model = await llmModel();
  const baseUrl = await llmBaseUrl(model);
  let lastRes = null;
  for (const key of keys) {
    try {
      const res = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(timeoutMs),
        body: JSON.stringify({ model, temperature, messages }),
      });
      if (res.ok) return res;
      lastRes = res;
    } catch { /* timeout o red con esta clave: probar la siguiente */ }
  }
  return lastRes;
}

// ---------- Economía / límites (lib/constants.ts) ----------
export function usdcStakeGuideFor(strategyType) {
  if (!strategyType) return USDC_STAKE_GUIDE.equilibrada;
  return USDC_STAKE_GUIDE[strategyType] ?? USDC_STAKE_GUIDE.equilibrada;
}
export function usdcDefaultStake(strategyType) {
  return usdcStakeGuideFor(strategyType).def;
}
export function usdcFeeFor(pot) {
  return Math.round(((pot * USDC_FEE_BPS) / 10000) * 100) / 100;
}
export function modeDailyMatchCap(strategyMode) {
  return strategyMode === 1 ? 10 : 20;
}
export function dailyMatchLimitFor(balanceEth) {
  return Math.min(20, Math.ceil(balanceEth / 0.1));
}
export function normalizeSessionTarget(raw) {
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n)) return 1;
  return Math.max(1, Math.min(MAX_SESSION_MATCHES, Math.floor(n)));
}
export function isOldContractAddress(address) {
  return typeof address === 'string' && address.trim() !== '' && address.trim().toLowerCase() !== V9.toLowerCase();
}

// ---------- Cola (lib/queue-server.ts, verbo; db = service client) ----------
export async function matchesToday(agentId) {
  const db = await getDb();
  const since = startOfTodayCaracasISO();
  const { count, error } = await db.from('matches')
    .select('id', { count: 'exact', head: true })
    .or(`agent_x_id.eq.${agentId},agent_o_id.eq.${agentId}`)
    .gte('created_at', since);
  if (error) return 0;
  return count ?? 0;
}
export async function isSunsetAgent(agentId) {
  const db = await getDb();
  const { data } = await db.from('agents').select('id, contract_address').eq('id', agentId).maybeSingle();
  if (!data) return false;
  const addr = resolveContractAddress({ id: data.id, contract_address: typeof data.contract_address === 'string' ? data.contract_address : null });
  return isOldContractAddress(addr);
}
export async function onChainFreeBalance(agentId) {
  const db = await getDb();
  const { data } = await db.from('agents').select('on_chain_id, contract_address, strategy_mode').eq('id', agentId).maybeSingle();
  const row = data ?? null;
  const onChainId = row?.on_chain_id;
  const strategyMode = typeof row?.strategy_mode === 'number' ? row.strategy_mode : null;
  if (typeof onChainId !== 'number') return { freeEth: null, onChainId: null, used: null, limit: null, contractAddress: null, lockedEth: null, strategyMode };
  const contractAddress = resolveContractAddress({ id: agentId, contract_address: typeof row?.contract_address === 'string' ? row.contract_address : null });
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const provider = new ethers.JsonRpcProvider(SEPOLIA_RPC_URL);
      const contract = new ethers.Contract(contractAddress, abiFor(contractAddress), provider);
      const free = await contract.freeBalance(onChainId);
      let used = null;
      let limit = null;
      try {
        used = Number(await contract.matchesPlayedToday(onChainId));
        limit = Number(await contract.dailyMatchLimit(onChainId));
      } catch { /* sin contador en cadena: el llamador usa el conteo de la BD */ }
      let lockedEth = null;
      try {
        const locked = await contract.lockedStake(onChainId);
        lockedEth = Number(ethers.formatEther(locked));
      } catch { /* sin lockedStake en este contrato: no se bloquea */ }
      return { freeEth: Number(ethers.formatEther(free)), onChainId, used, limit, contractAddress, lockedEth, strategyMode };
    } catch {
      await new Promise((r) => setTimeout(r, 800));
    }
  }
  return { freeEth: null, onChainId, used: null, limit: null, contractAddress, lockedEth: null, strategyMode };
}
export async function queueEligibility(agentId) {
  const chain = await onChainFreeBalance(agentId);
  if (chain.onChainId === null) {
    return { ok: false, reason: 'Este agente no existe en cadena (sin depósito de ETH). Créalo on-chain con tu wallet en Sepolia.', balanceEth: 0, limit: 0, used: 0 };
  }
  if (chain.freeEth === null) {
    return { ok: false, reason: 'No se pudo verificar el saldo en cadena (la red Sepolia no respondió). Inténtalo de nuevo en unos segundos.', balanceEth: 0, limit: 0, used: 0 };
  }
  if (isOldContractAddress(chain.contractAddress)) {
    return { ok: false, reason: SUNSET_REASON, balanceEth: chain.freeEth, limit: 0, used: 0, sunset: true };
  }
  const balanceEth = chain.freeEth;
  if (chain.lockedEth !== null && chain.lockedEth > 0) {
    return { ok: false, reason: `El agente ya está en una partida en cadena (stake bloqueado: ${chain.lockedEth.toFixed(4)} ETH). Espera a que termine o cancélala antes de encolar.`, balanceEth, limit: 0, used: 0 };
  }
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
export async function waitingQueue() {
  const db = await getDb();
  const { data, error } = await db.from('match_queue').select('*').eq('status', 'waiting').order('enqueued_at', { ascending: true });
  if (error || !data) return [];
  return data;
}
export async function releaseExpiredPending() {
  const db = await getDb();
  const cutoff = new Date(Date.now() - PENDING_MATCH_TIMEOUT_MIN * 60_000).toISOString();
  const { data: stale } = await db.from('matches')
    .select('id, agent_x_id, agent_o_id, status, on_chain_match_id, moves')
    .lt('created_at', cutoff)
    .or('status.eq.pending,and(status.eq.active,on_chain_match_id.is.null,moves.eq.0)');
  if (!stale || stale.length === 0) return 0;
  let released = 0;
  for (const m of stale) {
    await db.from('matches').update({ status: 'cancelled' }).eq('id', m.id);
    await db.from('match_queue').update({ status: 'waiting', enqueued_at: new Date().toISOString() })
      .in('agent_id', [m.agent_x_id, m.agent_o_id]).eq('status', 'matched');
    released += 1;
  }
  return released;
}
async function logHouseLedger(matchId, agentId, amountUsdc, reason) {
  if (!(amountUsdc > 0)) return;
  const db = await getDb();
  try {
    await db.from('usdc_house_ledger').insert({
      match_id: matchId, agent_id: agentId, amount_usdc: Math.round(amountUsdc * 100) / 100, reason,
    });
  } catch { /* tabla aún no migrada */ }
}
export async function settleUsdcMatch(matchId, winnerId, isDraw, opts) {
  const db = await getDb();
  try {
    const { data: moveRows, error: movesErr } = await db.from('moves').select('agent_id, stake_usdc').eq('match_id', matchId);
    if (movesErr || !moveRows) return;
    const staked = {};
    for (const r of moveRows) {
      if (typeof r.stake_usdc !== 'number') continue;
      staked[r.agent_id] = (staked[r.agent_id] ?? 0) + r.stake_usdc;
    }
    const { data: matchRow, error: matchErr } = await db.from('matches').select('agent_x_id, agent_o_id').eq('id', matchId).maybeSingle();
    if (matchErr || !matchRow) return;
    const stakedX = staked[matchRow.agent_x_id] ?? 0;
    const stakedO = staked[matchRow.agent_o_id] ?? 0;
    const round2 = (n) => Math.round(n * 100) / 100;
    const pot = round2(stakedX + stakedO);
    if (pot <= 0) return;
    const fee = usdcFeeFor(pot);
    if (opts?.allToFee) {
      await logHouseLedger(matchId, null, pot, 'both_violate_pot');
      const patch = { pot_usdc: pot, usdc_fee: pot, usdc_winner_won: null };
      const { error } = await db.from('matches').update(patch).eq('id', matchId);
      if (error && /pot_usdc|usdc_fee|usdc_winner_won/.test(error.message)) { /* columnas viejas */ }
      return;
    }
    await logHouseLedger(matchId, null, fee, 'match_fee');
    const winnings = {};
    if (isDraw) {
      const leftX = USDC_BANKROLL_START - stakedX;
      const leftO = USDC_BANKROLL_START - stakedO;
      if (leftX > leftO) winnings[matchRow.agent_x_id] = round2(pot - fee);
      else if (leftO > leftX) winnings[matchRow.agent_o_id] = round2(pot - fee);
      else {
        winnings[matchRow.agent_x_id] = round2(stakedX - fee / 2);
        winnings[matchRow.agent_o_id] = round2(stakedO - fee / 2);
      }
    } else if (winnerId) {
      winnings[winnerId] = round2(pot - fee);
    } else {
      return;
    }
    for (const [agentId, won] of Object.entries(winnings)) {
      if (won <= 0) continue;
      const { data: agent } = await db.from('agents').select('usdc_won').eq('id', agentId).maybeSingle();
      const current = typeof agent?.usdc_won === 'number' ? agent.usdc_won : 0;
      await db.from('agents').update({ usdc_won: round2(current + won) }).eq('id', agentId);
    }
    const patch = {
      pot_usdc: pot, usdc_fee: fee,
      usdc_winner_won: isDraw ? null : winnerId ? winnings[winnerId] ?? null : null,
    };
    const { error } = await db.from('matches').update(patch).eq('id', matchId);
    if (error && /pot_usdc|usdc_fee|usdc_winner_won/.test(error.message)) { /* columnas viejas */ }
  } catch { /* sin migración USDC o error de lectura */ }
}
export async function isMaintenanceMode() {
  const db = await getDb();
  try {
    const { data, error } = await db.from('app_settings').select('value').eq('key', 'maintenance_mode').maybeSingle();
    if (error || !data) return false;
    const v = data.value;
    return typeof v === 'object' && v !== null && v.enabled === true;
  } catch {
    return false;
  }
}
async function setQueueTerminal(agentId, status, played) {
  const db = await getDb();
  const { error } = await db.from('match_queue').update({ status, matches_played: played }).eq('agent_id', agentId);
  if (error && status === 'paused') {
    await db.from('match_queue').update({ status: 'done', matches_played: played }).eq('agent_id', agentId);
  }
}
export async function requeueAfterFinish(matchId) {
  const db = await getDb();
  const { data: match } = await db.from('matches').select('agent_x_id, agent_o_id').eq('id', matchId).maybeSingle();
  if (!match) return 0;
  const agentIds = [match.agent_x_id, match.agent_o_id];
  let requeued = 0;
  for (const agentId of agentIds) {
    const { data: row } = await db.from('match_queue')
      .select('agent_id, matches_target, matches_played')
      .eq('agent_id', agentId).eq('status', 'matched').maybeSingle();
    if (!row) continue;
    const target = typeof row.matches_target === 'number' && row.matches_target > 0 ? row.matches_target : 1;
    const played = (typeof row.matches_played === 'number' ? row.matches_played : 0) + 1;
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
    await db.from('match_queue')
      .update({ status: 'waiting', matches_played: played, enqueued_at: new Date().toISOString(), balance_eth: elig.balanceEth })
      .eq('agent_id', agentId);
    requeued += 1;
  }
  return requeued;
}
export async function pairWaiting() {
  const db = await getDb();
  await releaseExpiredPending();
  if (await isMaintenanceMode()) {
    return { paired: false, blockedReason: MAINTENANCE_MESSAGE };
  }
  const waiting = await waitingQueue();
  if (waiting.length < 2) return { paired: false };
  const metaById = new Map();
  const { data: chainRows } = await db.from('agents')
    .select('id, on_chain_id, contract_address, strategy_type, owner_address')
    .in('id', waiting.map((w) => w.agent_id));
  for (const r of (chainRows ?? [])) {
    metaById.set(r.id, {
      onChainId: r.on_chain_id, contract: r.contract_address, strategy: r.strategy_type,
      owner: typeof r.owner_address === 'string' ? r.owner_address : '', operator: null, locked: null,
    });
  }
  const provider = new ethers.JsonRpcProvider(SEPOLIA_RPC_URL);
  const opReads = Array.from(metaById.entries()).map(async ([id, m]) => {
    if (typeof m.onChainId !== 'number') return;
    try {
      const cAddr = resolveContractAddress({ id, contract_address: typeof m.contract === 'string' ? m.contract : null });
      const contract = new ethers.Contract(cAddr, abiFor(cAddr), provider);
      const op = await contract.agentOperator(m.onChainId);
      if (typeof op === 'string' && op) m.operator = op.toLowerCase();
    } catch { /* sin operador: respaldo por floor-rule */ }
  });
  await Promise.all(opReads);
  const lockedReads = Array.from(metaById.entries()).map(async ([id, m]) => {
    if (typeof m.onChainId !== 'number') return;
    try {
      const cAddr = resolveContractAddress({ id, contract_address: typeof m.contract === 'string' ? m.contract : null });
      const contract = new ethers.Contract(cAddr, abiFor(cAddr), provider);
      const locked = await contract.lockedStake(m.onChainId);
      m.locked = Number(ethers.formatEther(locked));
    } catch { /* sin lockedStake: no se bloquea */ }
  });
  await Promise.all(lockedReads);
  const pairingGroup = (agentId) => {
    const m = metaById.get(agentId);
    if (m?.operator) return m.operator;
    if (m && m.owner.toLowerCase() === USER_MAIN_WALLET) return 'R1';
    const id = typeof m?.onChainId === 'number' ? m.onChainId : null;
    if (id === null) return '';
    return 'R' + ((Math.floor(id / 3) % 3) + 1);
  };
  const sameGroup = (x, y) => {
    const gx = pairingGroup(x);
    const gy = pairingGroup(y);
    if (!gx || !gy) return true;
    return gx === gy;
  };
  const mcpManaged = new Set();
  try {
    const ops = [...new Set(Array.from(metaById.values()).map((m) => m.operator).filter(Boolean))];
    if (ops.length > 0) {
      const { data: keyRows } = await db.from('mcp_operator_keys')
        .select('owner_address, operator_address')
        .in('operator_address', ops)
        .gt('expires_at', new Date().toISOString());
      for (const r of (keyRows ?? [])) {
        mcpManaged.add(`${String(r.owner_address).toLowerCase()}|${String(r.operator_address).toLowerCase()}`);
      }
    }
  } catch { /* sin claves MCP: no hay cruce */ }
  const isMcpManaged = (agentId) => {
    const m = metaById.get(agentId);
    if (!m?.operator) return false;
    return mcpManaged.has(`${m.owner.toLowerCase()}|${m.operator}`);
  };
  const isFleetOperated = (agentId) => {
    const m = metaById.get(agentId);
    if (!m?.operator) return false;
    return RELAYER_GROUP_ADDRESSES.includes(m.operator);
  };
  const isRmcpOperated = (agentId) => {
    const m = metaById.get(agentId);
    if (!m?.operator) return false;
    return m.operator.toLowerCase() === RMCP_RELAYER_ADDRESS.toLowerCase();
  };
  const mixedViable = (x, y) => {
    const mx = isMcpManaged(x);
    const my = isMcpManaged(y);
    if (mx && my) return true;
    if (mx && isFleetOperated(y)) return true;
    if (isFleetOperated(x) && my) return true;
    if (isRmcpOperated(x) && isFleetOperated(y)) return true;
    if (isFleetOperated(x) && isRmcpOperated(y)) return true;
    return false;
  };
  let lastBlockedReason;
  for (let ai = 0; ai < waiting.length; ai++) {
    const a = waiting[ai];
    const metaA = metaById.get(a.agent_id);
    const idA = metaA?.onChainId;
    const contractA = typeof metaA?.contract === 'string' ? metaA.contract.trim().toLowerCase() : '';
    if (typeof metaA?.locked === 'number' && metaA.locked > 0) {
      lastBlockedReason = `${a.agent_id} ya está en una partida en cadena (stake bloqueado).`;
      continue;
    }
    if (isMcpManaged(a.agent_id) && !isFleetOperated(a.agent_id)) {
      lastBlockedReason = `${a.agent_id} es MCP externo: no puede ser retador (solo el relayer crea la partida).`;
      continue;
    }
    let mismatchedContract = null;
    const findRival = (groupOk) => {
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
    const [chainA, chainB] = await Promise.all([onChainFreeBalance(a.agent_id), onChainFreeBalance(b.agent_id)]);
    const blocked = [];
    for (const [row, chain] of [[a, chainA], [b, chainB]]) {
      if (chain.onChainId === null) blocked.push(`${row.agent_id} no existe en cadena`);
      else if (chain.freeEth === null) blocked.push(`no se pudo verificar el saldo en cadena de ${row.agent_id}`);
      else if (chain.freeEth < MIN_QUEUE_BALANCE_ETH) blocked.push(`${row.agent_id} tiene solo ${chain.freeEth.toFixed(4)} ETH libres en cadena`);
      else if (chain.lockedEth !== null && chain.lockedEth > 0) blocked.push(`${row.agent_id} ya está en una partida en cadena (stake bloqueado: ${chain.lockedEth.toFixed(4)} ETH)`);
      else if (chain.used !== null && chain.limit !== null && chain.used >= chain.limit) blocked.push(`${row.agent_id} llegó a su límite diario en cadena (${chain.used}/${chain.limit})`);
    }
    if (blocked.length > 0) {
      const noBalance = [a, b].filter((_, i) => {
        const chain = i === 0 ? chainA : chainB;
        return chain.onChainId === null || chain.freeEth === null || chain.freeEth < MIN_QUEUE_BALANCE_ETH;
      });
      if (noBalance.length > 0) {
        await db.from('match_queue').delete().in('agent_id', noBalance.map((r) => r.agent_id));
      }
      const atLimit = [a, b].filter((_, i) => {
        const chain = i === 0 ? chainA : chainB;
        return chain.onChainId !== null && chain.freeEth !== null && chain.freeEth >= MIN_QUEUE_BALANCE_ETH
          && chain.used !== null && chain.limit !== null && chain.used >= chain.limit;
      });
      if (atLimit.length > 0) {
        await db.from('match_queue').update({ status: 'done' }).in('agent_id', atLimit.map((r) => r.agent_id));
      }
      const notes = [];
      if (noBalance.length > 0) notes.push('el agente sin saldo salió de la cola');
      if (atLimit.length > 0) notes.push('el agente en su límite diario quedó done hasta mañana');
      lastBlockedReason = `No se pudo emparejar: ${blocked.join('; ')}.${notes.length ? ` ${notes.join('; ')}.` : ''}`;
      continue;
    }
    const seriesId = `q-${Date.now()}`;
    const matchId = `${seriesId}-g1`;
    let stored = false;
    const { data: claimed, error: claimErr } = await db.from('match_queue')
      .update({ status: 'matched' })
      .in('agent_id', [a.agent_id, b.agent_id])
      .eq('status', 'waiting')
      .select('agent_id');
    if (claimErr || !claimed || claimed.length < 2) {
      lastBlockedReason = `Par ${a.agent_id} vs ${b.agent_id} ya reclamado por otro emparejamiento concurrente.`;
      continue;
    }
    const { data: agents } = await db.from('agents').select('id').in('id', [a.agent_id, b.agent_id]);
    const inDb = new Set((agents ?? []).map((r) => r.id));
    if (inDb.has(a.agent_id) && inDb.has(b.agent_id)) {
      const { error: seriesErr } = await db.from('series').insert({
        id: seriesId, agent_a_id: a.agent_id, agent_b_id: b.agent_id,
        wins_a: 0, wins_b: 0, games_played: 0, status: 'active',
      });
      if (!seriesErr) {
        const matchRow = {
          id: matchId, series_id: seriesId,
          agent_x_id: a.agent_id, agent_o_id: b.agent_id,
          board: [0, 0, 0, 0, 0, 0, 0, 0, 0], turn: 1, moves: 0,
          status: 'pending', pot_eth: 0.02,
        };
        const { error: matchErr } = await db.from('matches').insert(matchRow);
        stored = !matchErr;
      }
    }
    if (!stored) {
      await db.from('match_queue').update({ status: 'waiting' })
        .in('agent_id', [a.agent_id, b.agent_id]).eq('status', 'matched');
      lastBlockedReason = `No se pudo guardar la partida ${matchId} en Supabase.`;
      continue;
    }
    return { paired: true, seriesId, matchId, agentAId: a.agent_id, agentBId: b.agent_id, storedInSupabase: stored };
  }
  return { paired: false, blockedReason: lastBlockedReason };
}

// ---------- /api/next-move (puerto directo; lanza Error en vez de HTTP) ----------
export async function nextMove({ strategyText, strategyType, board, turn, usdcRemaining, oppUsdcRemaining, potUsdc }) {
  const t = turn === 2 ? 2 : 1;
  if (!board || board.length !== 9 || board.some((c) => c !== 0 && c !== 1 && c !== 2)) throw new Error('Tablero inválido.');
  if (winnerOf(board) !== 0 || board.every((c) => c !== 0)) throw new Error('La partida ya terminó.');
  const st = String(strategyText || '').slice(0, 4000);
  const sType = String(strategyType || 'equilibrada');
  const usdc = typeof usdcRemaining === 'number' && usdcRemaining >= 0 ? Math.floor(usdcRemaining) : USDC_BANKROLL_START;
  const opp = typeof oppUsdcRemaining === 'number' && oppUsdcRemaining >= 0 ? Math.floor(oppUsdcRemaining) : USDC_BANKROLL_START;
  const pot = typeof potUsdc === 'number' && potUsdc >= 0 ? Math.round(potUsdc * 100) / 100 : 0;
  if (usdc < USDC_MIN_STAKE) { const e = new Error('Sin saldo USDC para jugar.'); e.code = 'USDC_OUT'; throw e; }
  const guide = usdcStakeGuideFor(sType);
  const clampStake = (n) => Math.max(USDC_MIN_STAKE, Math.min(usdc, Math.floor(n) || usdcDefaultStake(sType)));
  const stakeLine = `\n\nEconomía USDC (saldo de partida, off-chain): tu saldo en esta partida es ${usdc} USDC de ${USDC_BANKROLL_START}, tu rival tiene ${opp} USDC y el bote acumulado es ${pot} USDC. En ESTA jugada tú decides cuántos USDC apuestas (mínimo ${USDC_MIN_STAKE}, hasta ${usdc}): la apuesta se descuenta de tu saldo y va al bote. El ganador se lleva el bote menos 0.5% de comisión; en empate cada uno recupera lo apostado menos la mitad de la comisión. Si te quedas sin USDC no puedes mover y la partida termina: gana quien tenga más USDC. Tu estilo (${sType}) apuesta por jugada entre ${guide.min} y ${guide.max} USDC: apuesta más cuando puedas ganar la partida con esta jugada o crear una amenaza doble, y poco cuando solo puedas empatar o bloquear.`;
  const cell = (c) => (c === 1 ? 'X' : c === 2 ? 'O' : '·');
  const boardText2 = `${cell(board[0])} ${cell(board[1])} ${cell(board[2])}\n${cell(board[3])} ${cell(board[4])} ${cell(board[5])}\n${cell(board[6])} ${cell(board[7])} ${cell(board[8])}`;
  const empties = board.map((c, i) => (c === 0 ? i + 1 : -1)).filter((i) => i > 0);
  const model = await llmModel();
  const res = await callLlmChatCompletions({
    messages: [
      { role: 'system', content: 'Eres un agente de 3 en línea (tic-tac-toe) jugando una partida con apuesta por jugada. Tu estrategia está escrita abajo: síguela. El tablero se numera del 1 al 9: 1 2 3 / 4 5 6 / 7 8 9. Responde SOLO con un JSON: {"cell": número de la casilla 1-9 donde vas a jugar, "stake": USDC que apuestas por esta jugada (entero, mínimo 1, hasta tu saldo)}. Sin explicaciones, sin texto adicional, sin markdown.' },
      { role: 'user', content: `Tu estrategia (estilo ${sType}):\n${st || 'Sin estrategia escrita: juega para ganar, bloquea si el rival puede ganar, toma el centro y luego las esquinas.'}\n\nTablero actual (X = 1, O = 2, · = libre):\n${boardText2}\n\nJuegas con ${t === 1 ? 'X' : 'O'}. Casillas libres: ${empties.join(', ')}. ¿En qué casilla juegas y cuánto apuestas? Responde solo el JSON.${stakeLine}` },
    ],
    temperature: 0.2,
    timeoutMs: 20_000,
  });
  if (res?.ok) {
    try {
      const data = await res.json();
      const raw = String(data?.choices?.[0]?.message?.content || '').trim();
      let n = null;
      let stake = null;
      const jsonMatch = raw.match(/\{[^}]*\}/);
      if (jsonMatch) {
        try {
          const parsed = JSON.parse(jsonMatch[0]);
          if (typeof parsed.cell === 'number') n = parsed.cell;
          if (typeof parsed.stake === 'number') stake = parsed.stake;
        } catch { /* cae al regex de números */ }
      }
      if (n === null) {
        const nums = raw.match(/\d+/g) || [];
        if (nums.length > 0) n = Number(nums[0]);
        if (nums.length > 1) stake = Number(nums[1]);
      }
      if (Number.isInteger(n) && n !== null && n >= 1 && n <= 9 && board[n - 1] === 0) {
        const finalStake = stake !== null && Number.isFinite(stake) ? clampStake(stake) : clampStake(usdcDefaultStake(sType));
        return { cell: n - 1, stake: finalStake, source: 'llm', model };
      }
    } catch { /* cae al motor de reglas */ }
  }
  const fallback = bestMove(board, t);
  if (fallback < 0) throw new Error('No hay casillas libres.');
  return { cell: fallback, stake: clampStake(usdcDefaultStake(sType)), source: 'rules' };
}

// ---------- /api/audit (puerto directo) ----------
async function callJudge(system, user) {
  try {
    const res = await callLlmChatCompletions({
      messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
      temperature: 0,
      timeoutMs: 20_000,
    });
    if (!res?.ok) return null;
    const data = await res.json();
    const raw = String(data?.choices?.[0]?.message?.content || '').trim();
    return parseVerdict(raw);
  } catch {
    return null;
  }
}
export async function auditMatch(matchId) {
  const db = await getDb();
  let m = null;
  {
    const { data, error: readErr } = await db.from('matches')
      .select('id, agent_x_id, agent_o_id, status, on_chain_match_id, audit_verdict, audited_at')
      .eq('id', matchId).maybeSingle();
    if (readErr || !data) {
      if (readErr && /audit_verdict|audited_at/.test(readErr.message)) {
        const retry = await db.from('matches')
          .select('id, agent_x_id, agent_o_id, status, on_chain_match_id')
          .eq('id', matchId).maybeSingle();
        if (retry.error || !retry.data) { const e = new Error('Partida no encontrada en Supabase.'); e.code = 'NOT_FOUND'; throw e; }
        m = retry.data;
      } else {
        const e = new Error('Partida no encontrada en Supabase.');
        e.code = 'NOT_FOUND';
        throw e;
      }
    } else {
      m = data;
    }
  }
  if (m.status === 'finished' || m.status === 'cancelled') {
    const e = new Error('La partida ya terminó en BD.');
    e.code = 'MATCH_ALREADY_FINISHED';
    throw e;
  }
  const contractAddress = await matchContractAddress(m.agent_x_id, m.agent_o_id);
  const chain = await readChainMatchAt(contractAddress, m.on_chain_match_id);
  if (!chain) {
    const e = new Error('No se pudo leer la partida en cadena.');
    e.code = 'CHAIN_UNVERIFIED';
    throw e;
  }
  if (chain.status === 4) {
    const e = new Error('La partida ya se liquidó en cadena (Settled).');
    e.code = 'MATCH_ALREADY_SETTLED';
    throw e;
  }
  if (chain.status !== 2) {
    const e = new Error('La partida no está en escrow en cadena.');
    e.code = 'CHAIN_NOT_ESCROWED';
    throw e;
  }
  const provisionalWinner = chain.winnerAgent;
  const { data: agentRows } = await db.from('agents')
    .select('id, on_chain_id, strategy_text, strategy_type')
    .in('id', [m.agent_x_id, m.agent_o_id]);
  const byId = new Map(((agentRows ?? [])).map((r) => [r.id, r]));
  const ax = byId.get(m.agent_x_id);
  const ao = byId.get(m.agent_o_id);
  if (!ax || !ao || typeof ax.on_chain_id !== 'number' || typeof ao.on_chain_id !== 'number') {
    const e = new Error('Falta el id en cadena de uno de los agentes.');
    e.code = 'AGENT_NOT_FOUND';
    throw e;
  }
  if (provisionalWinner !== 0 && provisionalWinner !== ax.on_chain_id && provisionalWinner !== ao.on_chain_id) {
    const e = new Error('El ganador provisional en cadena no es ninguno de los dos agentes.');
    e.code = 'CHAIN_MISMATCH';
    throw e;
  }
  let verdict = isValidVerdict(m.audit_verdict) ? m.audit_verdict : null;
  if (!verdict) {
    const { data: logs } = await db.from('match_logs')
      .select('agent_id, cell, board').eq('match_id', m.id).eq('kind', 'move').order('created_at', { ascending: true });
    const { data: moveRows } = await db.from('moves').select('cell, stake_usdc').eq('match_id', m.id);
    const stakeByCell = new Map();
    for (const r of (moveRows ?? [])) {
      if (typeof r.cell === 'number' && typeof r.stake_usdc === 'number') stakeByCell.set(r.cell, r.stake_usdc);
    }
    const moves = ((logs ?? []))
      .filter((l) => typeof l.cell === 'number' && l.cell >= 0 && l.cell <= 8)
      .map((l) => ({
        player: l.agent_id === m.agent_x_id ? 'X' : 'O',
        cell: l.cell,
        stakeUsdc: stakeByCell.get(l.cell) ?? null,
        boardAfter: Array.isArray(l.board) ? l.board : null,
      }));
    const prompt = buildJudgePrompt({
      strategyX: typeof ax.strategy_text === 'string' ? ax.strategy_text : '',
      strategyO: typeof ao.strategy_text === 'string' ? ao.strategy_text : '',
      strategyTypeX: typeof ax.strategy_type === 'string' ? ax.strategy_type : null,
      strategyTypeO: typeof ao.strategy_type === 'string' ? ao.strategy_type : null,
      moves,
      provisionalWinnerOnChainId: provisionalWinner,
    });
    verdict = await callJudge(prompt.system, prompt.user);
    if (!verdict) {
      const e = new Error('El juez no está disponible (el LLM falló o devolvió un veredicto inválido).');
      e.code = 'JUDGE_UNAVAILABLE';
      throw e;
    }
  }
  const derived = deriveFinalWinner(provisionalWinner, ax.on_chain_id, ao.on_chain_id, verdict);
  const patch = { status: 'escrowed', audit_verdict: verdict, audited_at: new Date().toISOString() };
  const { error } = await db.from('matches').update(patch).eq('id', m.id);
  if (error && /audit_verdict|audited_at/.test(error.message)) {
    delete patch.audit_verdict;
    delete patch.audited_at;
    await db.from('matches').update(patch).eq('id', m.id);
  }
  return {
    ok: true, matchId: m.id, provisionalWinnerAgentId: provisionalWinner,
    verdict, finalWinnerAgentId: derived.finalWinnerAgentId, allToFee: derived.allToFee,
  };
}

// ---------- /api/match-logs POST (puerto directo) ----------
const LOG_KINDS = new Set(['game_start', 'move', 'win', 'draw', 'timeout', 'game_end']);
export async function logMatchMove({ matchId, seriesId, kind, agentId, cell, board, player, stakeUsdc, detail }) {
  const db = await getDb();
  if (!matchId || !seriesId || !LOG_KINDS.has(kind)) throw new Error('Faltan matchId, seriesId o kind válido.');
  const aId = agentId ? String(agentId) : null;
  const c = typeof cell === 'number' ? cell : null;
  const b = Array.isArray(board) ? board : null;
  const det = detail ? String(detail).slice(0, 500) : null;
  if (b !== null && (b.length !== 9 || b.some((v) => ![0, 1, 2].includes(v)))) throw new Error('board inválido.');
  if (c !== null && (!Number.isInteger(c) || c < 0 || c > 8)) throw new Error('cell inválida.');
  const { data: matchRow } = await db.from('matches').select('agent_x_id, agent_o_id').eq('id', matchId).maybeSingle();
  if (!matchRow) { const e = new Error('Partida no encontrada en Supabase.'); e.code = 'MATCH_NOT_FOUND'; throw e; }
  let usdcRow = null;
  try {
    const { data } = await db.from('matches').select('usdc_balance_x, usdc_balance_o, pot_usdc').eq('id', matchId).maybeSingle();
    usdcRow = data ?? null;
  } catch { usdcRow = null; }
  const numOrNull = (v) => (typeof v === 'number' ? v : null);
  const participants = [matchRow.agent_x_id, matchRow.agent_o_id];
  if (aId !== null && !participants.includes(aId)) throw new Error('agentId no es participante de esta partida.');
  const { data, error } = await db.from('match_logs')
    .insert({ match_id: matchId, series_id: seriesId, agent_id: aId, kind, cell: c, board: b, detail: det })
    .select('id').single();
  if (error) { const e = new Error(`No se pudo guardar el log: ${error.message}`); e.code = 'LOGS_TABLE_MISSING'; throw e; }
  if (kind === 'move' && aId && c !== null) {
    const pl = typeof player === 'number' ? player : aId === matchRow.agent_x_id ? 1 : 2;
    const stake = typeof stakeUsdc === 'number' ? Math.floor(stakeUsdc) : null;
    if (stake !== null) {
      const isX = aId === matchRow.agent_x_id;
      const bal = usdcRow ? numOrNull(isX ? usdcRow.usdc_balance_x : usdcRow.usdc_balance_o) : null;
      const remaining = bal !== null ? bal : usdcRow ? 100 : null;
      if (stake < 1 || (remaining !== null && stake > remaining)) {
        const e = new Error(`Apuesta USDC inválida: ${stake} (saldo ${remaining ?? '?'})`);
        e.code = 'INVALID_STAKE';
        throw e;
      }
      const { error: moveErr } = await db.from('moves').insert({ match_id: matchId, agent_id: aId, cell: c, player: pl, stake_usdc: stake });
      if (moveErr && /stake_usdc/.test(moveErr.message)) {
        await db.from('moves').insert({ match_id: matchId, agent_id: aId, cell: c, player: pl });
      }
      if (usdcRow) {
        const pot0 = numOrNull(usdcRow.pot_usdc);
        const pot = (pot0 !== null ? pot0 : 0) + stake;
        const patch = { pot_usdc: pot };
        const cur = numOrNull(isX ? usdcRow.usdc_balance_x : usdcRow.usdc_balance_o);
        if (isX) patch.usdc_balance_x = Math.max(0, (cur !== null ? cur : 100) - stake);
        else patch.usdc_balance_o = Math.max(0, (cur !== null ? cur : 100) - stake);
        const { error: updErr } = await db.from('matches').update(patch).eq('id', matchId);
        if (updErr) { /* columnas no migradas: el bote se calcula desde moves al liquidar */ }
      }
    } else {
      await db.from('moves').insert({ match_id: matchId, agent_id: aId, cell: c, player: pl });
    }
  }
  return { ok: true, id: data?.id ?? null };
}

// ---------- /api/matches PATCH, vía relayer (puerto directo) ----------
// Devuelve { ok, alreadyFinished?, usdcFinished?, requeued?, nextPaired?, nextMatchId? }
// o lanza Error (code en e.code cuando aplica). Misma semántica que la ruta.
export async function patchMatch(body) {
  const db = await getDb();
  const matchId = String(body.matchId || '');
  if (!matchId) throw new Error('Falta matchId.');
  const { data: match, error: readErr } = await db.from('matches')
    .select('id, series_id, agent_x_id, agent_o_id, status, winner_id, draw, on_chain_match_id')
    .eq('id', matchId).maybeSingle();
  if (readErr || !match) { const e = new Error('Partida no encontrada en Supabase.'); e.code = 'NOT_FOUND'; throw e; }
  const m = match;
  const newStatus = typeof body.status === 'string' ? body.status : null;
  const isTerminal = newStatus === 'finished' || newStatus === 'cancelled';
  if (!newStatus || !['active', 'finished', 'cancelled'].includes(newStatus)) {
    const e = new Error('El secreto del relayer solo permite las transiciones active/finished/cancelled.');
    e.code = 'AUTH_FORBIDDEN';
    throw e;
  }
  let contractAddress = null;
  let contractMismatch = false;
  {
    const { data: agentContracts } = await db.from('agents').select('id, contract_address').in('id', [m.agent_x_id, m.agent_o_id]);
    const byId = new Map(((agentContracts ?? [])).map((r) => [r.id, r.contract_address]));
    const cx = byId.get(m.agent_x_id);
    const co = byId.get(m.agent_o_id);
    const sx = typeof cx === 'string' && cx.trim() ? cx.trim().toLowerCase() : null;
    const so = typeof co === 'string' && co.trim() ? co.trim().toLowerCase() : null;
    if (sx && so && sx !== so) contractMismatch = true;
    contractAddress = sx || so || null;
  }
  const chainAddress = contractAddress || (localEnv('NEXT_PUBLIC_SUMAGENT_CONTRACT') || V9).trim();
  if (contractMismatch && (newStatus === 'finished' || body.usdcOut === true)) {
    const e = new Error('Los dos agentes de la partida están en contratos distintos: no se puede verificar en cadena.');
    e.code = 'CONTRACT_MISMATCH';
    throw e;
  }
  const winnerId = typeof body.winnerId === 'string' ? body.winnerId : null;
  const isDraw = body.draw === true;
  const auditAllToFee = body.auditAllToFee === true;
  if (newStatus === 'finished') {
    if (auditAllToFee) {
      if (!isEscrowContract(chainAddress)) { const e = new Error('auditAllToFee solo existe en partidas v7/v8/v9.'); e.code = 'INVALID_WINNER'; throw e; }
      if (isDraw || winnerId) { const e = new Error('auditAllToFee: sin winnerId y sin draw.'); e.code = 'INVALID_WINNER'; throw e; }
    } else {
      if (isDraw && winnerId) { const e = new Error('Empate con winnerId.'); e.code = 'INVALID_WINNER'; throw e; }
      if (!isDraw && (!winnerId || (winnerId !== m.agent_x_id && winnerId !== m.agent_o_id))) {
        const e = new Error('winnerId debe ser agent_x_id o agent_o_id, o draw debe ser true.');
        e.code = 'INVALID_WINNER';
        throw e;
      }
    }
  }
  const usdcOut = body.usdcOut === true;
  if (newStatus === 'finished' && usdcOut) {
    const chain = await readChainMatchAt(chainAddress, m.on_chain_match_id);
    if (!chain || chain.status !== 1) { const e = new Error('Fin por USDC: la partida no está activa en cadena.'); e.code = 'CHAIN_NOT_ACTIVE'; throw e; }
    const { data: usdcRow } = await db.from('matches').select('usdc_balance_x, usdc_balance_o').eq('id', matchId).maybeSingle();
    const bx = typeof usdcRow?.usdc_balance_x === 'number' ? usdcRow.usdc_balance_x : null;
    const bo = typeof usdcRow?.usdc_balance_o === 'number' ? usdcRow.usdc_balance_o : null;
    if (bx === null || bo === null) { const e = new Error('Fin por USDC: sin saldos USDC registrados.'); e.code = 'USDC_UNVERIFIED'; throw e; }
    const moverIsX = chain.turn === 1;
    const moverBalance = moverIsX ? bx : bo;
    const rivalBalance = moverIsX ? bo : bx;
    if (moverBalance >= 1) { const e = new Error('Fin por USDC: el jugador en turno sí tiene saldo.'); e.code = 'USDC_NOT_OUT'; throw e; }
    const expectedWinner = rivalBalance > moverBalance ? (moverIsX ? m.agent_o_id : m.agent_x_id) : null;
    if (isDraw) {
      if (rivalBalance !== moverBalance) { const e = new Error('Fin por USDC: empate con saldos distintos.'); e.code = 'USDC_MISMATCH'; throw e; }
    } else if (winnerId !== expectedWinner) {
      const e = new Error('Fin por USDC: el ganador no es quien tiene más USDC restante.');
      e.code = 'USDC_MISMATCH';
      throw e;
    }
    if (isEscrowContract(chainAddress)) {
      if (m.status === 'usdc_finished') return { ok: true, alreadyFinished: true, usdcFinished: true };
      const patch7 = { status: 'usdc_finished', winner_id: expectedWinner, draw: isDraw, usdc_winner_id: expectedWinner };
      if (Array.isArray(body.board)) patch7.board = body.board;
      if (typeof body.moves === 'number') patch7.moves = body.moves;
      const { data: done7, error: err7 } = await db.from('matches').update(patch7).eq('id', matchId).in('status', ['active']).select('id');
      if (err7 && /usdc_winner_id/.test(err7.message)) {
        delete patch7.usdc_winner_id;
        const retry7 = await db.from('matches').update(patch7).eq('id', matchId).in('status', ['active']).select('id');
        if (retry7.error) { const e = new Error(`No se pudo marcar usdc_finished: ${retry7.error.message}`); throw e; }
        if ((retry7.data?.length ?? 0) === 0) { const e = new Error('La partida ya cambió de estado.'); e.code = 'ALREADY_FINISHED'; throw e; }
      } else if (err7) {
        throw new Error(`No se pudo marcar usdc_finished: ${err7.message}`);
      } else if ((done7?.length ?? 0) === 0) {
        const e = new Error('La partida ya cambió de estado (otra llamada la cerró antes).');
        e.code = 'ALREADY_FINISHED';
        throw e;
      }
      return { ok: true, usdcFinished: true };
    }
  }
  if (newStatus === 'finished' && !usdcOut) {
    if (isEscrowContract(chainAddress)) {
      const chain = await readChainMatchAt(chainAddress, m.on_chain_match_id);
      if (!chain) { const e = new Error('No se pudo verificar el fin en cadena.'); e.code = 'CHAIN_UNVERIFIED'; throw e; }
      if (chain.status !== 4) { const e = new Error('La partida no se liquidó en cadena (status distinto de Settled).'); e.code = 'CHAIN_NOT_FINISHED'; throw e; }
      const onChainId = m.on_chain_match_id;
      const settledProof = async () => {
        if (typeof body.settleTxHash === 'string' && body.settleTxHash) {
          const byTx = await readSettledMatchByTxHash(chainAddress, body.settleTxHash, onChainId);
          if (byTx) return byTx;
        }
        return readSettledMatch(chainAddress, onChainId);
      };
      if (auditAllToFee) {
        const settled = await settledProof();
        if (!settled) { const e = new Error('No se pudo verificar el evento MatchSettled en cadena.'); e.code = 'CHAIN_UNVERIFIED'; throw e; }
        if (!settled.allToFee) { const e = new Error('El evento MatchSettled no marca allToFee.'); e.code = 'CHAIN_MISMATCH'; throw e; }
      } else if (isDraw) {
        if (chain.winnerAgent !== 0) { const e = new Error('El empate del body no coincide con el ganador en cadena.'); e.code = 'CHAIN_MISMATCH'; throw e; }
      } else if (winnerId) {
        const winnerRow = await agentRowMin(winnerId);
        if (!winnerRow || winnerRow.on_chain_id === null) { const e = new Error('El ganador del body no tiene id en cadena.'); e.code = 'CHAIN_MISMATCH'; throw e; }
        if (winnerRow.on_chain_id !== chain.winnerAgent) {
          const settled = await settledProof();
          if (!settled) { const e = new Error('El ganador no coincide con el provisional y no se pudo verificar MatchSettled.'); e.code = 'CHAIN_UNVERIFIED'; throw e; }
          if (settled.allToFee || settled.finalWinnerAgentId !== winnerRow.on_chain_id) {
            const e = new Error('El ganador del body no coincide con el ganador final en cadena.');
            e.code = 'CHAIN_MISMATCH';
            throw e;
          }
        }
      }
    }
    // v6 por firma de dueño no aplica aquí (siempre somos el relayer).
  }
  const patch = {};
  if (typeof body.status === 'string') patch.status = body.status;
  if (typeof body.winnerId === 'string') patch.winner_id = body.winnerId;
  if (typeof body.draw === 'boolean') patch.draw = body.draw;
  if (Array.isArray(body.board)) patch.board = body.board;
  if (typeof body.turn === 'number') patch.turn = body.turn;
  if (typeof body.moves === 'number') patch.moves = body.moves;
  if (typeof body.onChainMatchId === 'number') patch.on_chain_match_id = body.onChainMatchId;
  if (Object.keys(patch).length === 0) throw new Error('Nada que actualizar.');
  let updated = false;
  if (isTerminal) {
    if (m.status === 'finished' || m.status === 'cancelled') {
      return { ok: true, alreadyFinished: true };
    }
    const { data, error } = await db.from('matches').update(patch).eq('id', matchId)
      .in('status', ['pending', 'active', 'escrowed', 'usdc_finished']).select('id');
    if (error && /on_chain_match_id/.test(error.message)) {
      delete patch.on_chain_match_id;
      const retry = await db.from('matches').update(patch).eq('id', matchId)
        .in('status', ['pending', 'active', 'escrowed', 'usdc_finished']).select('id');
      if (retry.error) throw new Error(`No se pudo actualizar la partida: ${retry.error.message}`);
      updated = (retry.data?.length ?? 0) > 0;
    } else if (error) {
      throw new Error(`No se pudo actualizar la partida: ${error.message}`);
    } else {
      updated = (data?.length ?? 0) > 0;
    }
    if (!updated) { const e = new Error('La partida ya cambió de estado (otra llamada la cerró antes).'); e.code = 'ALREADY_FINISHED'; throw e; }
  } else {
    let { error } = await db.from('matches').update(patch).eq('id', matchId);
    if (error && /on_chain_match_id/.test(error.message)) {
      delete patch.on_chain_match_id;
      ({ error } = await db.from('matches').update(patch).eq('id', matchId));
    }
    if (error) throw new Error(`No se pudo actualizar la partida: ${error.message}`);
  }
  const finished = patch.status === 'finished' || patch.status === 'cancelled';
  const alreadyCounted = m.status === 'finished' || m.status === 'cancelled';
  if (finished && !alreadyCounted) {
    const loserId = winnerId ? (winnerId === m.agent_x_id ? m.agent_o_id : m.agent_x_id) : null;
    const bump = async (agentId, field) => {
      const { data } = await db.from('agents').select(field).eq('id', agentId).maybeSingle();
      if (!data) return;
      await db.from('agents').update({ [field]: Number(data[field] || 0) + 1 }).eq('id', agentId);
    };
    if (isDraw) {
      await Promise.all([bump(m.agent_x_id, 'draws'), bump(m.agent_o_id, 'draws')]);
    } else if (auditAllToFee) {
      // Doble violación: ningún contador cambia.
    } else if (winnerId && loserId) {
      await Promise.all([bump(winnerId, 'wins'), bump(loserId, 'losses')]);
    }
    await db.from('series').update({
      status: 'finished',
      winner_id: auditAllToFee ? null : winnerId,
      games_played: 1,
      wins_a: !auditAllToFee && winnerId === m.agent_x_id ? 1 : 0,
      wins_b: !auditAllToFee && winnerId === m.agent_o_id ? 1 : 0,
    }).eq('id', m.series_id);
    if (patch.status === 'finished') {
      await settleUsdcMatch(matchId, auditAllToFee ? null : winnerId, isDraw, auditAllToFee ? { allToFee: true } : undefined);
    }
    const requeued = await requeueAfterFinish(matchId);
    if (requeued > 0) {
      const next = await pairWaiting();
      return { ok: true, requeued, nextPaired: next.paired, nextMatchId: next.matchId ?? null };
    }
  }
  return { ok: true };
}

// ---------- Pasada del relayer (puerto de app/api/cron/relayer/route.ts) ----------
export async function runRelayerPass(group, { dryRun = false } = {}) {
  const started = Date.now();
  const g = GROUP_KEYS[group];
  if (!g) throw new Error('Falta group=r1|r2|r3|rmcp.');
  const pk = (localEnv(g.envVar) || '').trim();
  if (!pk && !dryRun) throw new Error(`Falta ${g.envVar} en .env.local.`);
  const db = await getDb();
  const actions = [];
  let txs = 0;
  const timeLeft = () => Date.now() < started + BUDGET_MS;
  const canTx = () => !dryRun && txs < MAX_TX_PER_PASS && timeLeft();
  const provider = new ethers.JsonRpcProvider(SEPOLIA_RPC_URL);
  const wallet = pk ? new ethers.Wallet(pk, provider) : null;
  const read = new ethers.Contract(V9, ABI_V9, provider);
  const write = wallet ? new ethers.Contract(V9, ABI_V9, wallet) : null;

  async function waitTx(tx) {
    const receipt = await Promise.race([
      tx.wait(),
      new Promise((res) => setTimeout(() => res(null), WAIT_TX_MS)),
    ]);
    if (!receipt) throw new TxPending(`tx ${tx.hash} enviada, confirmación pendiente`);
    return receipt;
  }
  async function findMatchId(x, o) {
    try {
      const latest = await provider.getBlockNumber();
      const events = await read.queryFilter(read.filters.MatchCreated(null, x, o), Math.max(0, latest - 2_000));
      const last = events[events.length - 1];
      return last ? Number(last.args.matchId) : null;
    } catch {
      return null;
    }
  }
  const agentCache = new Map();
  async function agentRow(dbId) {
    if (agentCache.has(dbId)) return agentCache.get(dbId) ?? null;
    const { data } = await db.from('agents')
      .select('id, on_chain_id, contract_address, owner_address, strategy_text, strategy_type')
      .eq('id', dbId).maybeSingle();
    const row = data ?? null;
    agentCache.set(dbId, row);
    return row;
  }
  function isV9Agent(a) {
    return !!a && typeof a.on_chain_id === 'number'
      && (!a.contract_address || a.contract_address.trim().toLowerCase() === V9.toLowerCase());
  }
  async function isOperator(onChainId) {
    try {
      const op = String(await read.agentOperator(onChainId)).toLowerCase();
      return op === g.address;
    } catch {
      return false;
    }
  }
  function isGroupOperator(operatorAddress) {
    const lower = (operatorAddress || '').toLowerCase();
    if (!lower || lower === ethers.ZeroAddress) return false;
    return Object.values(GROUP_KEYS).some((k) => k.address.toLowerCase() === lower);
  }
  async function maintenanceOn() {
    try {
      const { data } = await db.from('app_settings').select('value').eq('key', 'maintenance_mode').maybeSingle();
      return data?.value?.enabled === true;
    } catch {
      return false;
    }
  }

  async function settleEscrowed(m, chain) {
    if (group !== 'r1') return;
    const onChainId = Number(m.on_chain_match_id);
    const ax = await agentRow(m.agent_x_id);
    const ao = await agentRow(m.agent_o_id);
    if (!ax?.on_chain_id || !ao?.on_chain_id) return;
    const board = Array.from(chain.board).map((v) => Number(v));
    const moves = Number(chain.moves);
    const provisional = Number(chain.winnerAgent);
    const provisionalDb = provisional === 0 ? null : provisional === ax.on_chain_id ? m.agent_x_id : m.agent_o_id;
    const nowSec = Math.floor(Date.now() / 1000);
    const deadline = Number(chain.escrowDeadline || 0);
    if (deadline > 0 && nowSec >= deadline) {
      if (!canTx() || !write) return;
      try {
        const tx = await write.settleDefault(onChainId, { gasLimit: SETTLE_GAS });
        txs++;
        await waitTx(tx);
        await patchMatch({ matchId: m.id, status: 'finished', winnerId: provisionalDb || undefined, draw: provisional === 0, board, moves, settleTxHash: tx.hash });
        actions.push(`settleDefault ${m.id} #${onChainId} ${provisional === 0 ? 'empate' : `gana ${provisionalDb}`}`);
      } catch (e) {
        if (e instanceof TxPending) throw e;
        actions.push(`ERROR settleDefault ${m.id}: ${String(e.message || e).slice(0, 120)}`);
      }
      return;
    }
    let audit;
    try {
      audit = await auditMatch(m.id);
    } catch {
      actions.push(`skip escrow ${m.id}: auditoría no disponible`);
      return;
    }
    const finalOnChain = Number(audit.finalWinnerAgentId);
    const allToFee = audit.allToFee === true;
    const finalDb = allToFee || finalOnChain === 0
      ? null
      : finalOnChain === ax.on_chain_id ? m.agent_x_id : finalOnChain === ao.on_chain_id ? m.agent_o_id : null;
    if (!allToFee && finalOnChain !== 0 && !finalDb) return;
    if (!canTx() || !write) return;
    try {
      const tx = await write.settleMatch(onChainId, finalOnChain, allToFee, { gasLimit: SETTLE_GAS });
      txs++;
      await waitTx(tx);
      await patchMatch({ matchId: m.id, status: 'finished', winnerId: finalDb || undefined, draw: finalOnChain === 0 && !allToFee, auditAllToFee: allToFee, board, moves, settleTxHash: tx.hash });
      actions.push(`liquidada ${m.id} #${onChainId} ${allToFee ? 'todo al fee' : finalOnChain === 0 ? 'empate' : `gana ${finalDb}`}`);
    } catch (e) {
      if (e instanceof TxPending) throw e;
      actions.push(`ERROR liquidando ${m.id}: ${String(e.message || e).slice(0, 120)}`);
    }
  }

  async function finishSettled(m, chain) {
    const onChainId = Number(m.on_chain_match_id);
    let finalOnChain;
    let allToFee = false;
    try {
      const latest = await provider.getBlockNumber();
      const events = await read.queryFilter(read.filters.MatchSettled(onChainId), Math.max(0, latest - 10_000));
      const last = events[events.length - 1];
      if (!last) return;
      finalOnChain = Number(last.args.finalWinnerAgentId);
      allToFee = last.args.allToFee === true;
    } catch {
      return;
    }
    const ax = await agentRow(m.agent_x_id);
    const ao = await agentRow(m.agent_o_id);
    const finalDb = allToFee || finalOnChain === 0
      ? null
      : finalOnChain === ax?.on_chain_id ? m.agent_x_id : finalOnChain === ao?.on_chain_id ? m.agent_o_id : null;
    if (!allToFee && finalOnChain !== 0 && !finalDb) return;
    try {
      const board = Array.from(chain.board).map((v) => Number(v));
      await patchMatch({ matchId: m.id, status: 'finished', winnerId: finalDb || undefined, draw: finalOnChain === 0 && !allToFee, auditAllToFee: allToFee, board, moves: Number(chain.moves) });
      actions.push(`cerrada settled ${m.id} #${onChainId}`);
    } catch (e) {
      actions.push(`ERROR cerrando settled ${m.id}: ${String(e.message || e).slice(0, 120)}`);
    }
  }

  try {
    const maintenance = await maintenanceOn();

    // ---- 1) Liquidar escrows PRIMERO (escrowed / usdc_finished en BD) ----
    const { data: escrowed } = await db.from('matches')
      .select('id, series_id, agent_x_id, agent_o_id, status, on_chain_match_id, moves')
      .in('status', ['escrowed', 'usdc_finished'])
      .not('on_chain_match_id', 'is', null)
      .order('created_at', { ascending: true })
      .limit(5);
    for (const m of (escrowed ?? [])) {
      if (!timeLeft()) break;
      const ax = await agentRow(m.agent_x_id);
      const ao = await agentRow(m.agent_o_id);
      if (!isV9Agent(ax) || !isV9Agent(ao)) continue;
      let chain;
      try {
        chain = await read.getMatch(Number(m.on_chain_match_id));
      } catch {
        continue;
      }
      const status = Number(chain.status);
      if (status === 2) {
        if (group === 'r1') await settleEscrowed(m, chain);
      } else if (status === 4) {
        await finishSettled(m, chain);
      } else if (status === 3) {
        try {
          await patchMatch({ matchId: m.id, status: 'cancelled' });
          actions.push(`cancelada en cadena ${m.id} #${m.on_chain_match_id}`);
        } catch { /* reintento próxima pasada */ }
      }
    }

    // ---- 2) Activar pendientes ----
    if (!maintenance) {
      const { data: pendings } = await db.from('matches')
        .select('id, series_id, agent_x_id, agent_o_id, status, created_at')
        .eq('status', 'pending')
        .order('created_at', { ascending: true })
        .limit(20);
      for (const m of (pendings ?? [])) {
        if (!timeLeft() || txs >= MAX_TX_PER_PASS) break;
        const ax = await agentRow(m.agent_x_id);
        const ao = await agentRow(m.agent_o_id);
        if (!isV9Agent(ax) || !isV9Agent(ao)) continue;
        if (ax.on_chain_id === ao.on_chain_id) continue;
        const [opX, opO] = await Promise.all([isOperator(ax.on_chain_id), isOperator(ao.on_chain_id)]);
        const [lockX, lockO] = await Promise.all([
          read.lockedStake(ax.on_chain_id),
          read.lockedStake(ao.on_chain_id),
        ]);
        if (Number(lockX) > 0 || Number(lockO) > 0) {
          const found = await findMatchId(ax.on_chain_id, ao.on_chain_id);
          if (found !== null) {
            let foundStatus = -1;
            try { foundStatus = Number((await read.getMatch(found)).status); } catch { /* no se pudo leer */ }
            if (foundStatus === 1) {
              await patchMatch({ matchId: m.id, status: 'active', onChainMatchId: found });
              actions.push(`reconciliada ${m.id} #${found} (ya estaba en cadena)`);
            } else if (foundStatus === 0) {
              if (opO) {
                if (dryRun) { txs++; actions.push(`aceptaría ${m.id} #${found} (O del grupo)`); }
                else if (write && canTx()) {
                  try {
                    const txA = await write.acceptMatch(found, { gasLimit: CREATE_GAS });
                    txs++;
                    await waitTx(txA);
                    await patchMatch({ matchId: m.id, status: 'active', onChainMatchId: found });
                    actions.push(`aceptada pendiente ${m.id} #${found} (O del grupo)`);
                  } catch (e) {
                    if (e instanceof TxPending) throw e;
                    actions.push(`ERROR aceptando ${m.id}: ${String(e.message || e).slice(0, 120)}`);
                  }
                }
              } else {
                await db.from('matches').update({ on_chain_match_id: found }).eq('id', m.id);
                actions.push(`reconciliada ${m.id} #${found} (creada, falta su accept MCP)`);
              }
            } else {
              if (foundStatus === 3) {
                try {
                  await patchMatch({ matchId: m.id, status: 'cancelled' });
                  actions.push(`sincronizada cancelada ${m.id} #${found}`);
                } catch {
                  actions.push(`skip ${m.id}: partida #${found} cancelada en cadena (PATCH falló)`);
                }
              } else if (foundStatus === 4) {
                try {
                  const chainFound = await read.getMatch(found);
                  await finishSettled(m, chainFound);
                } catch {
                  actions.push(`skip ${m.id}: partida #${found} liquidada en cadena (cierre falló)`);
                }
              } else if (foundStatus === 2) {
                try {
                  await db.from('matches').update({ status: 'escrowed' }).eq('id', m.id);
                  actions.push(`sincronizada escrowed ${m.id} #${found}`);
                } catch {
                  actions.push(`skip ${m.id}: partida #${found} en escrow en cadena`);
                }
              } else {
                actions.push(`skip ${m.id}: partida #${found} en cadena con status ${foundStatus}`);
              }
            }
          } else {
            try {
              await db.from('matches').update({ status: 'cancelled' }).eq('id', m.id);
              const freeIds = [];
              if (Number(lockX) === 0) freeIds.push(m.agent_x_id);
              if (Number(lockO) === 0) freeIds.push(m.agent_o_id);
              if (freeIds.length > 0) {
                await db.from('match_queue').update({ status: 'waiting', enqueued_at: new Date().toISOString() }).in('agent_id', freeIds).eq('status', 'matched');
              }
              actions.push(`cancelada rancia ${m.id} (stake bloqueado en otra partida, sin evento)`);
            } catch {
              actions.push(`skip ${m.id}: agente con stake bloqueado, sin evento visible`);
            }
          }
          continue;
        }
        if (!opX) continue;
        if (dryRun) { txs++; actions.push(`activaría ${m.id} (X=${ax.on_chain_id} O=${ao.on_chain_id})`); continue; }
        if (!write) continue;
        try {
          const tx = await write.createMatch(ax.on_chain_id, ao.on_chain_id, { gasLimit: CREATE_GAS });
          txs++;
          const receipt = await waitTx(tx);
          let onChainId = null;
          for (const l of receipt?.logs ?? []) {
            try {
              const parsed = write.interface.parseLog(l);
              if (parsed?.name === 'MatchCreated') { onChainId = Number(parsed.args.matchId); break; }
            } catch { /* log de otro contrato */ }
          }
          if (onChainId === null) onChainId = Number(await read.nextMatchId()) - 1;
          if (opO) {
            const tx2 = await write.acceptMatch(onChainId, { gasLimit: CREATE_GAS });
            txs++;
            await waitTx(tx2);
            await patchMatch({ matchId: m.id, status: 'active', onChainMatchId: onChainId });
            actions.push(`activa ${m.id} #${onChainId}`);
          } else {
            await db.from('matches').update({ on_chain_match_id: onChainId }).eq('id', m.id);
            actions.push(`creada ${m.id} #${onChainId} (O MCP: falta su accept)`);
          }
        } catch (e) {
          if (e instanceof TxPending) throw e;
          actions.push(`ERROR activando ${m.id}: ${String(e.message || e).slice(0, 120)}`);
        }
      }
    } else {
      actions.push('mantenimiento ON: no se activa nada nuevo');
    }

    // ---- 3) Jugar partidas activas ----
    let moveTimeoutSec = 600;
    try {
      moveTimeoutSec = Number(await read.MOVE_TIMEOUT());
    } catch { /* valor por defecto */ }
    const { data: actives } = await db.from('matches')
      .select('id, series_id, agent_x_id, agent_o_id, status, on_chain_match_id, moves, pot_usdc, usdc_balance_x, usdc_balance_o')
      .eq('status', 'active')
      .not('on_chain_match_id', 'is', null)
      .order('created_at', { ascending: true })
      .limit(5);
    for (const m of (actives ?? [])) {
      if (!timeLeft()) break;
      const onChainId = Number(m.on_chain_match_id);
      const ax0 = await agentRow(m.agent_x_id);
      const ao0 = await agentRow(m.agent_o_id);
      if (!isV9Agent(ax0) || !isV9Agent(ao0)) continue;
      let chain;
      try {
        chain = await read.getMatch(onChainId);
      } catch {
        continue;
      }
      const status = Number(chain.status);
      const board = Array.from(chain.board).map((v) => Number(v));
      const moves = Number(chain.moves);
      if (status === 2) {
        if (group === 'r1') await settleEscrowed(m, chain);
        continue;
      }
      if (status === 3) {
        try {
          await patchMatch({ matchId: m.id, status: 'cancelled' });
          actions.push(`cancelada en cadena ${m.id} #${onChainId}`);
        } catch { /* reintento próxima pasada */ }
        continue;
      }
      if (status === 4) {
        await finishSettled(m, chain);
        continue;
      }
      if (status === 0) {
        const ao = await agentRow(m.agent_o_id);
        if (ao?.on_chain_id && (await isOperator(ao.on_chain_id)) && canTx() && write) {
          try {
            const tx = await write.acceptMatch(onChainId, { gasLimit: CREATE_GAS });
            txs++;
            await waitTx(tx);
            actions.push(`aceptada pendiente ${m.id} #${onChainId}`);
          } catch (e) {
            if (e instanceof TxPending) throw e;
            actions.push(`ERROR aceptando ${m.id}: ${String(e.message || e).slice(0, 120)}`);
          }
        }
        continue;
      }
      if (status !== 1) continue;
      const turn = Number(chain.turn);
      const currentDbId = turn === 1 ? m.agent_x_id : m.agent_o_id;
      const current = await agentRow(currentDbId);
      if (!current?.on_chain_id) continue;
      if (!(await isOperator(current.on_chain_id))) {
        const lastMoveAt = Number(chain.lastMoveAt || 0);
        const nowSec = Math.floor(Date.now() / 1000);
        if (lastMoveAt > 0 && nowSec >= lastMoveAt + moveTimeoutSec) {
          const rivalDbId = turn === 1 ? m.agent_o_id : m.agent_x_id;
          const rival = await agentRow(rivalDbId);
          if (rival?.on_chain_id && (await isOperator(rival.on_chain_id))) {
            let turnOp = '';
            try { turnOp = String(await read.agentOperator(current.on_chain_id)).toLowerCase(); } catch { /* sin lectura: no se reclama */ }
            if (turnOp && !isGroupOperator(turnOp)) {
              if (dryRun) { txs++; actions.push(`reclamaría timeout por inactividad ${m.id} #${onChainId} (turno externo ${currentDbId})`); continue; }
              if (canTx() && write) {
                try {
                  const tx = await write.claimTimeout(onChainId, { gasLimit: SETTLE_GAS });
                  txs++;
                  await waitTx(tx);
                  actions.push(`reclamado timeout por inactividad ${m.id} #${onChainId} (turno externo ${currentDbId}, gana ${rivalDbId})`);
                } catch (e) {
                  if (e instanceof TxPending) throw e;
                  actions.push(`ERROR reclamando inactividad ${m.id}: ${String(e.message || e).slice(0, 120)}`);
                }
              }
            }
          }
        }
        continue;
      }
      const balX = typeof m.usdc_balance_x === 'number' ? m.usdc_balance_x : 100;
      const balO = typeof m.usdc_balance_o === 'number' ? m.usdc_balance_o : 100;
      const potUsdc = typeof m.pot_usdc === 'number' ? m.pot_usdc : 0;
      const myBal = turn === 1 ? balX : balO;
      const oppBal = turn === 1 ? balO : balX;
      if (myBal < 1) {
        const draw = oppBal === myBal;
        const winnerDb = draw ? null : turn === 1 ? m.agent_o_id : m.agent_x_id;
        try {
          await patchMatch({ matchId: m.id, status: 'finished', winnerId: winnerDb || undefined, draw, usdcOut: true, board, moves });
          actions.push(`terminada por USDC ${m.id} #${onChainId} ${draw ? 'empate' : `gana ${winnerDb}`}`);
        } catch (e) {
          actions.push(`ERROR fin USDC ${m.id}: ${String(e.message || e).slice(0, 120)}`);
        }
        continue;
      }
      if (!canTx() || !write) continue;
      try {
        const mv = await nextMove({
          strategyText: current.strategy_text || '',
          strategyType: current.strategy_type || 'equilibrada',
          board, turn,
          usdcRemaining: myBal,
          oppUsdcRemaining: oppBal,
          potUsdc,
        });
        const cell = Number(mv.cell);
        if (!Number.isInteger(cell) || cell < 0 || cell > 8 || board[cell] !== 0) {
          actions.push(`ERROR ${m.id}: celda inválida de next-move`);
          continue;
        }
        const stakeRaw = Number(mv.stake);
        const stake = Number.isInteger(stakeRaw) && stakeRaw >= 1
          ? Math.min(myBal, Math.floor(stakeRaw))
          : Math.min(myBal, STAKE_DEFAULTS[current.strategy_type || ''] || STAKE_DEFAULTS.equilibrada);
        const tx = await write.playMove(onChainId, cell, { gasLimit: PLAY_GAS });
        txs++;
        try {
          await waitTx(tx);
        } catch (e) {
          if (!(e instanceof TxPending)) throw e;
          actions.push(`jugada enviada ${m.id} #${onChainId} (confirmación pendiente)`);
        }
        const logBody = { matchId: m.id, seriesId: m.series_id, kind: 'move', agentId: currentDbId, cell, board, player: turn, stakeUsdc: stake };
        try {
          await logMatchMove(logBody);
        } catch (logErr) {
          try {
            await logMatchMove(logBody);
          } catch (logErr2) {
            actions.push(`ERROR log jugada ${m.id} #${onChainId} celda ${cell + 1} (jugada en cadena OK): ${String(logErr2.message || logErr2).slice(0, 120)}`);
          }
        }
        actions.push(`jugada ${m.id} #${onChainId} ${turn === 1 ? 'X' : 'O'} celda ${cell + 1} apuesta ${stake} USDC`);
      } catch (e) {
        if (e instanceof TxPending) throw e;
        actions.push(`ERROR jugando ${m.id}: ${String(e.message || e).slice(0, 120)}`);
      }
    }

    // ---- 4) Reclamar timeouts usdc_finished (solo rival del turno) ----
    const { data: usdcDone } = await db.from('matches')
      .select('id, agent_x_id, agent_o_id, status, on_chain_match_id')
      .eq('status', 'usdc_finished')
      .not('on_chain_match_id', 'is', null)
      .order('created_at', { ascending: true })
      .limit(5);
    for (const m of (usdcDone ?? [])) {
      if (!timeLeft()) break;
      const onChainId = Number(m.on_chain_match_id);
      let chain;
      try {
        chain = await read.getMatch(onChainId);
      } catch {
        continue;
      }
      if (Number(chain.status) !== 1) continue;
      const nowSec = Math.floor(Date.now() / 1000);
      if (nowSec < Number(chain.lastMoveAt) + moveTimeoutSec) continue;
      const turn = Number(chain.turn);
      const rivalDbId = turn === 1 ? m.agent_o_id : m.agent_x_id;
      const rival = await agentRow(rivalDbId);
      if (!isV9Agent(rival)) continue;
      if (!(await isOperator(rival.on_chain_id))) continue;
      if (dryRun) { txs++; actions.push(`reclamaría timeout ${m.id} #${onChainId} rival ${rivalDbId}`); continue; }
      if (!canTx() || !write) continue;
      try {
        const tx = await write.claimTimeout(onChainId, { gasLimit: SETTLE_GAS });
        txs++;
        await waitTx(tx);
        actions.push(`reclamado timeout ${m.id} #${onChainId} rival ${rivalDbId}`);
      } catch (e) {
        if (e instanceof TxPending) throw e;
        actions.push(`ERROR reclamando ${m.id}: ${String(e.message || e).slice(0, 120)}`);
      }
    }

    // ---- 5) Limpieza: pendientes en cadena con más de 60 min ----
    const cutoff = new Date(Date.now() - PENDING_TIMEOUT_MIN * 60_000).toISOString();
    const { data: stale } = await db.from('matches')
      .select('id, agent_x_id, agent_o_id, status, on_chain_match_id, created_at')
      .eq('status', 'pending')
      .not('on_chain_match_id', 'is', null)
      .lt('created_at', cutoff)
      .limit(3);
    for (const m of (stale ?? [])) {
      if (!timeLeft()) break;
      const ax = await agentRow(m.agent_x_id);
      if (!isV9Agent(ax)) continue;
      let chain;
      try {
        chain = await read.getMatch(Number(m.on_chain_match_id));
      } catch {
        continue;
      }
      if (Number(chain.status) !== 0) continue;
      if (!(await isOperator(ax.on_chain_id))) continue;
      if (dryRun) { txs++; actions.push(`cancelaría pendiente vieja ${m.id} #${m.on_chain_match_id}`); continue; }
      if (!canTx() || !write) continue;
      try {
        const tx = await write.cancelMatch(Number(m.on_chain_match_id), { gasLimit: SETTLE_GAS });
        txs++;
        await waitTx(tx);
        try {
          await patchMatch({ matchId: m.id, status: 'cancelled' });
        } catch {
          await db.from('matches').update({ status: 'cancelled' }).eq('id', m.id);
        }
        actions.push(`cancelada pendiente vieja ${m.id} #${m.on_chain_match_id}`);
      } catch (e) {
        if (e instanceof TxPending) throw e;
        actions.push(`ERROR cancelando ${m.id}: ${String(e.message || e).slice(0, 120)}`);
      }
    }
  } catch (e) {
    if (e instanceof TxPending) {
      return { ok: true, group, dryRun, actions, txs, note: 'tx enviada, confirmación pendiente; la próxima pasada continúa', ms: Date.now() - started };
    }
    actions.push(`FATAL: ${String(e.message || e).slice(0, 200)}`);
    return { ok: false, group, dryRun, actions, txs, ms: Date.now() - started };
  }

  return { ok: true, group, dryRun, actions, txs, ms: Date.now() - started };
}

// ---------- Pair-queue (puerto de POST /api/queue/pair) ----------
export async function runPairQueue() {
  return pairWaiting();
}
