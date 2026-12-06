// Sumagent MCP — helpers SOLO de servidor para el servidor MCP (v9) y el
// sweeper de respaldo Gemini (5 min). NUNCA se importa desde un componente
// cliente: genera claves de operador, las cifra con AES-256-GCM y las lee
// de Supabase con la service-role.
//
// MODELO DE SEGURIDAD
// - El servidor MCP NUNCA guarda claves del dueño. Las tx que necesitan
//   firma del dueño (createAgent, topUp, setAgentOperator) se devuelven
//   PREPARADAS (to/data/value/chainId) para que el usuario las firme en su
//   wallet; el servidor solo verifica el recibo on-chain y luego escribe
//   la fila en BD.
// - Cada sesión MCP tiene su propia clave de OPERADOR efímera
//   (ethers.Wallet.createRandom), que solo puede operar partidas
//   (createMatch/acceptMatch/playMove/cancelMatch/claimTimeout) de los
//   agentes cuyo dueño la nombró operador on-chain con setAgentOperator.
//   Nunca puede retirar, recargar ni cerrar agentes (eso es solo del
//   dueño). La clave privada se guarda CIFRADA (AES-256-GCM,
//   clave en MCP_OPERATOR_ENCRYPTION_KEY) y solo se guarda el HASH del
//   token de sesión (SHA-256): el token en claro solo se muestra una vez,
//   al crear la sesión.
// - El contrato vigente es v9: V9_CONTRACT_ADDRESS vive en lib/constants.ts
//   (y se re-exporta aquí para que las rutas MCP lo importen de un solo sitio).

import {
  createCipheriv, createDecipheriv, createHash, randomBytes,
} from 'node:crypto';
import { ethers } from 'ethers';
import { supabaseServer } from './supabase-server';
import { SEPOLIA_RPC_URL, V9_CONTRACT_ADDRESS, usdcDefaultStake } from './constants';
import { SUMAGENT_V9_ABI } from './abi-v9';

export { V9_CONTRACT_ADDRESS };

/** Contrato v9 (Sepolia). Auditor = R1N 0x6E60…; owner/feeRecipient = deployer 0x1aA5…. */
export const V9_CHAIN_ID = 11155111;
/** Límite de gas para playMove con la clave de operador (medido ≤ ~167k). */
export const MCP_PLAYMOVE_GAS_LIMIT = 500_000;
/** Límite de gas para createMatch/acceptMatch con la clave de operador (igual que el relayer). */
export const MCP_ACTIVATE_GAS_LIMIT = 1_500_000;
/** Vida del token de sesión MCP. */
export const MCP_SESSION_TTL_MS = 24 * 60 * 60 * 1000;
/** Turno sin mover a partir del cual el sweeper juega el respaldo (5 min). */
export const MCP_FALLBACK_IDLE_SECONDS = 300;
/** Fee USDC extra por jugada de respaldo (además del stake de la jugada). */
export const MCP_FALLBACK_FEE_USDC = 1;

/** Status on-chain v9: Pending=0, Active=1, Escrowed=2, Cancelled=3, Settled=4. */
export const V9_STATUS_LABELS = ['Pending', 'Active', 'Escrowed', 'Cancelled', 'Settled'] as const;

/** ABI v9 completa (lib/abi-v9.ts): incluye createMatch/acceptMatch para activar. */
export const V9_ABI = SUMAGENT_V9_ABI;

export function v9Provider(): ethers.JsonRpcProvider {
  return new ethers.JsonRpcProvider(SEPOLIA_RPC_URL);
}

export function v9ReadContract(): ethers.Contract {
  return new ethers.Contract(V9_CONTRACT_ADDRESS, V9_ABI, v9Provider());
}

export function v9Interface(): ethers.Interface {
  return new ethers.Interface(V9_ABI);
}

// ---------------------------------------------------------------- errores

export interface McpFailure {
  ok: false;
  error: string;
  code: string;
  status: number;
}

export function mcpFail(error: string, code: string, status = 400): McpFailure {
  return { ok: false, error, code, status };
}

/** ¿El error de Supabase es "tabla no existe" (migración sin aplicar)? */
export function isMissingTableError(err: unknown): boolean {
  const msg = String((err as { message?: unknown } | null)?.message ?? err ?? '');
  const code = String((err as { code?: unknown } | null)?.code ?? '');
  return (
    code === 'PGRST205'
    || code === '42P01'
    || /Could not find the table|relation .* does not exist|mcp_operator_keys/i.test(msg)
  );
}

// ------------------------------------------------------- cifrado AES-GCM

/**
 * Clave de cifrado de 32 bytes desde MCP_OPERATOR_ENCRYPTION_KEY: se acepta
 * hex de 64 caracteres o base64 de 44. Cualquier otro formato → null (el
 * llamante degrada a 503 con mensaje claro, nunca cifra con una clave
 * débil ni derivada de un valor corto). Generar con:
 *   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
 */
export function getOperatorEncryptionKey(): Buffer | null {
  const raw = (process.env.MCP_OPERATOR_ENCRYPTION_KEY || '').trim();
  if (!raw) return null;
  if (/^[0-9a-fA-F]{64}$/.test(raw)) return Buffer.from(raw, 'hex');
  try {
    const b = Buffer.from(raw, 'base64');
    if (b.length === 32) return b;
  } catch { /* cae a null */ }
  return null;
}

/**
 * Cifra una clave privada con AES-256-GCM. Formato almacenado (base64):
 * iv(12) || authTag(16) || ciphertext. null si no hay clave configurada.
 */
export function encryptOperatorKey(privateKey: string): string | null {
  const key = getOperatorEncryptionKey();
  if (!key) return null;
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(privateKey, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, ct]).toString('base64');
}

/** Descifra lo que produjo encryptOperatorKey. null si el blob es inválido. */
export function decryptOperatorKey(blob: string): string | null {
  const key = getOperatorEncryptionKey();
  if (!key) return null;
  try {
    const buf = Buffer.from(blob, 'base64');
    if (buf.length < 12 + 16 + 1) return null;
    const iv = buf.subarray(0, 12);
    const tag = buf.subarray(12, 28);
    const ct = buf.subarray(28);
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

export function hashSessionToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

// ------------------------------------------------------------- sesiones

export interface McpSession {
  ownerAddress: string; // checksummed
  operatorAddress: string; // checksummed
  operatorWallet: ethers.Wallet;
  expiresAt: string; // ISO
}

interface OperatorKeyRow {
  session_token_hash: string;
  owner_address: string;
  agent_id: string | null;
  operator_address: string;
  encrypted_key: string;
  expires_at: string;
}

function sessionFromRow(row: OperatorKeyRow): McpSession | McpFailure {
  if (new Date(row.expires_at).getTime() <= Date.now()) {
    return mcpFail('Sesión MCP expirada. Establece una sesión nueva.', 'MCP_SESSION_EXPIRED', 401);
  }
  const privateKey = decryptOperatorKey(row.encrypted_key);
  if (!privateKey) {
    return mcpFail(
      'No se pudo descifrar la clave de operador (MCP_OPERATOR_ENCRYPTION_KEY ausente o distinta a la de creación).',
      'MCP_OPERATOR_KEY_UNDECRYPTABLE',
      503,
    );
  }
  try {
    const wallet = new ethers.Wallet(privateKey, v9Provider());
    return {
      ownerAddress: ethers.getAddress(row.owner_address),
      operatorAddress: ethers.getAddress(row.operator_address),
      operatorWallet: wallet,
      expiresAt: row.expires_at,
    };
  } catch {
    return mcpFail('Clave de operador corrupta.', 'MCP_OPERATOR_KEY_INVALID', 503);
  }
}

/**
 * Crea una sesión MCP: genera la clave de operador efímera, la cifra y
 * guarda SOLO el hash del token. Devuelve el token en claro UNA sola vez.
 * Falla 503 (sin crash) si falta Supabase, falta la clave de cifrado o la
 * tabla mcp_operator_keys aún no existe.
 */
export async function createMcpSession(
  ownerAddress: string,
): Promise<{ sessionToken: string; operatorAddress: string; expiresAt: string } | McpFailure> {
  if (!supabaseServer) {
    return mcpFail('Supabase no configurado en el servidor.', 'MCP_DB_UNAVAILABLE', 503);
  }
  if (!getOperatorEncryptionKey()) {
    return mcpFail(
      'MCP_OPERATOR_ENCRYPTION_KEY no configurada en el servidor: no se pueden crear sesiones MCP.',
      'MCP_ENCRYPTION_KEY_MISSING',
      503,
    );
  }
  const operatorWallet = ethers.Wallet.createRandom();
  const encryptedKey = encryptOperatorKey(operatorWallet.privateKey);
  if (!encryptedKey) {
    return mcpFail('No se pudo cifrar la clave de operador.', 'MCP_ENCRYPTION_FAILED', 503);
  }
  const sessionToken = randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + MCP_SESSION_TTL_MS).toISOString();
  const { error } = await supabaseServer.from('mcp_operator_keys').insert({
    session_token_hash: hashSessionToken(sessionToken),
    owner_address: ownerAddress.toLowerCase(),
    agent_id: null, // clave a nivel de sesión: sirve para todos los agentes del dueño
    operator_address: operatorWallet.address.toLowerCase(),
    encrypted_key: encryptedKey,
    expires_at: expiresAt,
  });
  if (error) {
    if (isMissingTableError(error)) {
      return mcpFail(
        'Tabla mcp_operator_keys no existe aún: aplica supabase/mcp_operator_keys.sql en el SQL Editor de Supabase.',
        'MCP_OPERATOR_KEYS_MISSING',
        503,
      );
    }
    return mcpFail(`No se pudo crear la sesión MCP: ${error.message}`, 'MCP_SESSION_CREATE_FAILED', 500);
  }
  return { sessionToken, operatorAddress: operatorWallet.address, expiresAt };
}

/**
 * Valida un token de sesión: busca su hash, verifica expiración y
 * descifra la clave de operador. Devuelve la sesión lista para firmar
 * playMove, o un McpFailure (401 expirado/inválido, 503 tabla/clave).
 */
export async function validateMcpSession(token: string): Promise<McpSession | McpFailure> {
  if (!token || typeof token !== 'string' || token.trim().length < 32) {
    return mcpFail('Falta sessionToken: establece una sesión con establish_session.', 'MCP_SESSION_REQUIRED', 401);
  }
  if (!supabaseServer) {
    return mcpFail('Supabase no configurado en el servidor.', 'MCP_DB_UNAVAILABLE', 503);
  }
  const { data, error } = await supabaseServer
    .from('mcp_operator_keys')
    .select('session_token_hash, owner_address, agent_id, operator_address, encrypted_key, expires_at')
    .eq('session_token_hash', hashSessionToken(token.trim()))
    .maybeSingle();
  if (error) {
    if (isMissingTableError(error)) {
      return mcpFail(
        'Tabla mcp_operator_keys no existe aún: aplica supabase/mcp_operator_keys.sql en el SQL Editor de Supabase.',
        'MCP_OPERATOR_KEYS_MISSING',
        503,
      );
    }
    return mcpFail(`No se pudo validar la sesión MCP: ${error.message}`, 'MCP_SESSION_VALIDATE_FAILED', 500);
  }
  if (!data) {
    return mcpFail('Token de sesión MCP inválido o desconocido.', 'MCP_SESSION_INVALID', 401);
  }
  return sessionFromRow(data as OperatorKeyRow);
}

/**
 * ¿Ese operador es una clave MCP vigente de ese dueño? Se usa en get_match
 * (isMcpTurn) y en el sweeper. Si la tabla no existe, false (no es error).
 */
export async function isMcpManagedOperator(ownerAddress: string, operatorAddress: string): Promise<boolean> {
  if (!supabaseServer || !ownerAddress || !operatorAddress) return false;
  try {
    const { data, error } = await supabaseServer
      .from('mcp_operator_keys')
      .select('session_token_hash')
      .eq('owner_address', ownerAddress.toLowerCase())
      .eq('operator_address', operatorAddress.toLowerCase())
      .gt('expires_at', new Date().toISOString())
      .limit(1);
    if (error || !data) return false;
    return data.length > 0;
  } catch {
    return false;
  }
}

// ------------------------------------------------------- lectura en cadena

export interface V9AgentState {
  owner: string;
  name: string;
  balanceEth: number;
  strategyMode: number;
  active: boolean;
  closed: boolean;
  wins: number;
  losses: number;
  draws: number;
}

export async function readV9Agent(onChainId: number): Promise<V9AgentState | null> {
  if (!Number.isInteger(onChainId) || onChainId <= 0) return null;
  try {
    const a = await v9ReadContract().getAgent(onChainId);
    const owner = String(a.owner ?? '');
    if (!ethers.isAddress(owner) || owner.toLowerCase() === ethers.ZeroAddress) return null;
    return {
      owner: owner.toLowerCase(),
      name: String(a.name ?? ''),
      balanceEth: Number(ethers.formatEther(a.balance ?? BigInt(0))),
      strategyMode: Number(a.strategyMode ?? 0),
      active: Boolean(a.active),
      closed: Boolean(a.closed),
      wins: Number(a.wins ?? 0),
      losses: Number(a.losses ?? 0),
      draws: Number(a.draws ?? 0),
    };
  } catch {
    return null;
  }
}

export interface V9MatchState {
  agentX: number;
  agentO: number;
  turn: number; // 1 = X, 2 = O
  moves: number;
  status: number; // 0 Pending, 1 Active, 2 Escrowed, 3 Cancelled, 4 Settled
  statusLabel: string;
  winnerAgent: number;
  lastMoveAt: number; // unix segundos
  escrowDeadline: number;
  board: number[];
}

export async function readV9Match(onChainMatchId: number): Promise<V9MatchState | null> {
  if (!Number.isInteger(onChainMatchId) || onChainMatchId <= 0) return null;
  try {
    const m = await v9ReadContract().getMatch(onChainMatchId);
    const status = Number(m.status);
    return {
      agentX: Number(m.agentX),
      agentO: Number(m.agentO),
      turn: Number(m.turn),
      moves: Number(m.moves),
      status,
      statusLabel: V9_STATUS_LABELS[status] ?? `unknown(${status})`,
      winnerAgent: Number(m.winnerAgent),
      lastMoveAt: Number(m.lastMoveAt),
      escrowDeadline: Number(m.escrowDeadline),
      board: (Array.from(m.board as unknown[]) as unknown[]).map((v) => Number(v)),
    };
  } catch {
    return null;
  }
}

export async function readV9Operator(onChainAgentId: number): Promise<string | null> {
  if (!Number.isInteger(onChainAgentId) || onChainAgentId <= 0) return null;
  try {
    const op = String(await v9ReadContract().agentOperator(onChainAgentId));
    return ethers.isAddress(op) ? op.toLowerCase() : null;
  } catch {
    return null;
  }
}

// ------------------------------------------------------------- filas en BD

export interface AgentDbRow {
  id: string;
  on_chain_id: number | null;
  contract_address: string | null;
  owner_address: string;
  name: string;
  strategy_type: string | null;
  strategy_text: string;
  strategy_hash: string;
  balance_eth: number;
}

export async function agentDbRow(agentId: string): Promise<AgentDbRow | null> {
  if (!supabaseServer || !agentId) return null;
  const { data } = await supabaseServer
    .from('agents')
    .select('id, on_chain_id, contract_address, owner_address, name, strategy_type, strategy_text, strategy_hash, balance_eth')
    .eq('id', agentId)
    .maybeSingle();
  if (!data) return null;
  const r = data as Record<string, unknown>;
  return {
    id: String(r.id),
    on_chain_id: typeof r.on_chain_id === 'number' ? r.on_chain_id : null,
    contract_address: typeof r.contract_address === 'string' ? r.contract_address : null,
    owner_address: String(r.owner_address ?? '').toLowerCase(),
    name: String(r.name ?? ''),
    strategy_type: typeof r.strategy_type === 'string' ? r.strategy_type : null,
    strategy_text: typeof r.strategy_text === 'string' ? r.strategy_text : '',
    strategy_hash: typeof r.strategy_hash === 'string' ? r.strategy_hash : '',
    balance_eth: typeof r.balance_eth === 'number' ? r.balance_eth : 0,
  };
}

/** Agente en BD que pertenece a la sesión (dueño == sesión). null si no. */
export async function sessionAgentRow(session: McpSession, agentId: string): Promise<AgentDbRow | McpFailure> {
  const row = await agentDbRow(agentId);
  if (!row) return mcpFail(`Agente ${agentId} no encontrado.`, 'AGENT_NOT_FOUND', 404);
  if (row.owner_address !== session.ownerAddress.toLowerCase()) {
    return mcpFail('Ese agente no pertenece al dueño de esta sesión MCP.', 'AGENT_NOT_OWNED', 403);
  }
  return row;
}

export interface MatchDbRow {
  id: string;
  series_id: string;
  agent_x_id: string;
  agent_o_id: string;
  status: string;
  on_chain_match_id: number | null;
  board: number[];
  turn: number;
  moves: number;
  pot_usdc: number;
  usdc_balance_x: number | null;
  usdc_balance_o: number | null;
}

export async function matchDbRow(matchId: string): Promise<MatchDbRow | null> {
  if (!supabaseServer || !matchId) return null;
  const { data } = await supabaseServer
    .from('matches')
    .select('id, series_id, agent_x_id, agent_o_id, status, on_chain_match_id, board, turn, moves, pot_usdc, usdc_balance_x, usdc_balance_o')
    .eq('id', matchId)
    .maybeSingle();
  if (!data) return null;
  const r = data as Record<string, unknown>;
  return {
    id: String(r.id),
    series_id: String(r.series_id ?? ''),
    agent_x_id: String(r.agent_x_id ?? ''),
    agent_o_id: String(r.agent_o_id ?? ''),
    status: String(r.status ?? ''),
    on_chain_match_id: typeof r.on_chain_match_id === 'number' ? r.on_chain_match_id : null,
    board: Array.isArray(r.board) ? (r.board as unknown[]).map((v) => Number(v)) : [0, 0, 0, 0, 0, 0, 0, 0, 0],
    turn: typeof r.turn === 'number' ? r.turn : 1,
    moves: typeof r.moves === 'number' ? r.moves : 0,
    pot_usdc: typeof r.pot_usdc === 'number' ? r.pot_usdc : 0,
    usdc_balance_x: typeof r.usdc_balance_x === 'number' ? r.usdc_balance_x : null,
    usdc_balance_o: typeof r.usdc_balance_o === 'number' ? r.usdc_balance_o : null,
  };
}

// ------------------------------------------------- tx preparadas (el dueño firma)

export interface PreparedTx {
  to: string;
  data: string;
  value: string; // hex wei (0x...)
  valueEth: string;
  chainId: number;
  contractAddress: string;
}

function prepared(data: string, valueWei: bigint): PreparedTx {
  return {
    to: V9_CONTRACT_ADDRESS,
    data,
    value: `0x${valueWei.toString(16)}`,
    valueEth: ethers.formatEther(valueWei),
    chainId: V9_CHAIN_ID,
    contractAddress: V9_CONTRACT_ADDRESS,
  };
}

export function buildCreateAgentTx(
  name: string,
  strategyText: string,
  depositEth: number,
): { tx: PreparedTx; strategyHash: string } {
  const strategyHash = ethers.keccak256(ethers.toUtf8Bytes(strategyText || ''));
  // Agentes creados por MCP: strategyMode 0 = MCP (los juega la IA por MCP,
  // no el LLM de la plataforma). La etiqueta es solo metadata: nada funcional
  // filtra por strategyMode (relayer y fallback se guían por el operador).
  const data = v9Interface().encodeFunctionData('createAgent', [name, '', strategyHash, 0]);
  return { tx: prepared(data, ethers.parseEther(String(depositEth))), strategyHash };
}

export function buildTopUpTx(onChainAgentId: number, amountEth: number): PreparedTx {
  const data = v9Interface().encodeFunctionData('topUp', [onChainAgentId]);
  return prepared(data, ethers.parseEther(String(amountEth)));
}

export function buildSetOperatorTx(onChainAgentId: number, operatorAddress: string): PreparedTx {
  const data = v9Interface().encodeFunctionData('setAgentOperator', [onChainAgentId, operatorAddress]);
  return prepared(data, BigInt(0));
}

// ------------------------------------------- activación con la clave de operador

/**
 * Crea la partida en cadena con la clave de operador (la llama el operador
 * del retador X). Devuelve el txHash y el id on-chain de la partida
 * (evento MatchCreated; respaldo nextMatchId − 1). La partida queda
 * Pending hasta que el operador de O la acepte.
 */
export async function createMatchAsOperator(
  operatorWallet: ethers.Wallet,
  challengerId: number,
  opponentId: number,
): Promise<{ txHash: string; onChainMatchId: number }> {
  const contract = new ethers.Contract(V9_CONTRACT_ADDRESS, V9_ABI, operatorWallet);
  const tx = await contract.createMatch(challengerId, opponentId, {
    gasLimit: MCP_ACTIVATE_GAS_LIMIT,
  });
  const receipt = await tx.wait();
  if (!receipt || receipt.status !== 1) {
    throw new Error(`createMatch revirtió on-chain (tx ${tx.hash}).`);
  }
  let onChainMatchId: number | null = null;
  for (const log of receipt.logs) {
    try {
      const parsed = v9Interface().parseLog({ topics: [...log.topics], data: log.data });
      if (parsed && parsed.name === 'MatchCreated') {
        onChainMatchId = Number(parsed.args.matchId);
        break;
      }
    } catch { /* log de otro contrato/evento */ }
  }
  if (onChainMatchId === null) {
    const next = Number(await v9ReadContract().nextMatchId());
    onChainMatchId = next - 1;
  }
  return { txHash: tx.hash, onChainMatchId };
}

/**
 * Acepta la partida en cadena con la clave de operador (la llama el
 * operador del retado O). La partida pasa a Active.
 */
export async function acceptMatchAsOperator(
  operatorWallet: ethers.Wallet,
  onChainMatchId: number,
): Promise<{ txHash: string }> {
  const contract = new ethers.Contract(V9_CONTRACT_ADDRESS, V9_ABI, operatorWallet);
  const tx = await contract.acceptMatch(onChainMatchId, {
    gasLimit: MCP_ACTIVATE_GAS_LIMIT,
  });
  const receipt = await tx.wait();
  if (!receipt || receipt.status !== 1) {
    throw new Error(`acceptMatch revirtió on-chain (tx ${tx.hash}).`);
  }
  return { txHash: tx.hash };
}

// ------------------------------------------- verificación de recibos on-chain

export interface VerifiedReceipt {
  status: 'confirmed' | 'pending' | 'not-found' | 'reverted';
  receipt: ethers.TransactionReceipt | null;
}

/** Recibo de una tx ya emitida: pending si aún no está minada (reintentar). */
export async function fetchReceipt(txHash: string): Promise<VerifiedReceipt> {
  if (!/^0x[0-9a-fA-F]{64}$/.test(txHash)) {
    return { status: 'not-found', receipt: null };
  }
  try {
    const provider = v9Provider();
    const receipt = await provider.getTransactionReceipt(txHash);
    if (receipt) {
      if (receipt.status !== 1) return { status: 'reverted', receipt };
      return { status: 'confirmed', receipt };
    }
    // Sin recibo: ¿la tx existe (pendiente) o nunca existió? getTransaction
    // distingue ambas: null en las dos = hash desconocido, no "pendiente".
    const tx = await provider.getTransaction(txHash);
    if (!tx) return { status: 'not-found', receipt: null };
    return { status: 'pending', receipt: null };
  } catch {
    return { status: 'not-found', receipt: null };
  }
}

/** Primer evento con ese nombre en el recibo (o null). */
export function findEvent(
  receipt: ethers.TransactionReceipt,
  eventName: string,
): ethers.LogDescription | null {
  const iface = v9Interface();
  for (const log of receipt.logs) {
    try {
      const parsed = iface.parseLog({ topics: [...log.topics], data: log.data });
      if (parsed && parsed.name === eventName) return parsed;
    } catch { /* log de otro contrato/evento */ }
  }
  return null;
}

// ------------------------------------------- jugada con la clave de operador

export interface OperatorMoveInput {
  operatorWallet: ethers.Wallet;
  onChainMatchId: number;
  cell: number; // 0-8
  /** Fila de la partida en BD (si existe): para el registro USDC + logs. */
  dbMatch?: MatchDbRow | null;
  agentDbId: string;
  /** Apuesta USDC de esta jugada (0 = sin contabilidad USDC en BD). */
  stakeUsdc: number;
  /** Fee USDC extra (respaldo): 1 en el sweeper, 0 en play_move. */
  fallbackFeeUsdc?: number;
  isFallback?: boolean;
}

export interface OperatorMoveResult {
  txHash: string;
  board: number[];
  turn: number;
  moves: number;
  status: number;
  statusLabel: string;
  winnerAgent: number;
  stakeUsdc: number;
  fallbackFeeUsdc: number;
  warnings: string[];
}

/**
 * Juega una jugada on-chain con la clave de operador y registra la jugada
 * en BD (moves + matches + match_logs) con el MEJOR ESFUERZO: si el registro
 * en BD falla, la jugada on-chain YA es válida y se devuelve con warnings,
 * nunca se revierte ni se marca como error.
 */
export async function executeOperatorMove(input: OperatorMoveInput): Promise<OperatorMoveResult> {
  const contract = new ethers.Contract(
    V9_CONTRACT_ADDRESS,
    V9_ABI,
    input.operatorWallet,
  );
  const tx = await contract.playMove(input.onChainMatchId, input.cell, {
    gasLimit: MCP_PLAYMOVE_GAS_LIMIT,
  });
  const receipt = await tx.wait();
  if (!receipt || receipt.status !== 1) {
    throw new Error(`playMove revirtió on-chain (tx ${tx.hash}).`);
  }
  const chain = await readV9Match(input.onChainMatchId);
  const board = chain?.board ?? [];
  const warnings: string[] = [];
  if (input.dbMatch) {
    // Quién movió: si la partida sigue activa el turno ya cambió (el que
    // movió es el otro); si terminó (Escrowed) el turno quedó en el que
    // movió, porque _finish no lo cambia.
    const moverPlayer = !chain
      ? input.dbMatch.turn
      : chain.status === 1
        ? (chain.turn === 1 ? 2 : 1)
        : chain.turn;
    try {
      await recordMcpMoveInDb({
        dbMatch: input.dbMatch,
        agentDbId: input.agentDbId,
        cell: input.cell,
        player: moverPlayer,
        board,
        turn: chain?.turn ?? input.dbMatch.turn,
        moves: chain?.moves ?? input.dbMatch.moves + 1,
        stakeUsdc: input.stakeUsdc,
        fallbackFeeUsdc: input.fallbackFeeUsdc ?? 0,
        isFallback: input.isFallback ?? false,
        txHash: tx.hash,
      });
    } catch (e) {
      warnings.push(`Registro en BD falló (la jugada on-chain es válida): ${String((e as Error)?.message ?? e)}`);
    }
  } else {
    warnings.push('Sin fila en BD para esta partida: jugada on-chain válida, sin registro USDC/logs.');
  }
  return {
    txHash: tx.hash,
    board,
    turn: chain?.turn ?? 0,
    moves: chain?.moves ?? 0,
    status: chain?.status ?? -1,
    statusLabel: chain?.statusLabel ?? 'unknown',
    winnerAgent: chain?.winnerAgent ?? 0,
    stakeUsdc: input.stakeUsdc,
    fallbackFeeUsdc: input.fallbackFeeUsdc ?? 0,
    warnings,
  };
}

interface RecordMoveInput {
  dbMatch: MatchDbRow;
  agentDbId: string;
  cell: number;
  player: number; // 1 = X, 2 = O (el que movió)
  board: number[];
  turn: number;
  moves: number;
  stakeUsdc: number;
  fallbackFeeUsdc: number;
  isFallback: boolean;
  txHash: string;
}

/**
 * Registro en BD de una jugada MCP (mismo modelo que POST /api/match-logs
 * con kind=move): inserta en `moves` con su apuesta, descuenta la apuesta
 * (+ fee de respaldo, si lo hay) del saldo USDC de esa partida, suma la
 * apuesta al bote y escribe el log. kind es siempre 'move' (el CHECK de
 * match_logs no admite otro tipo para jugadas); el respaldo se marca en
 * `detail`. Todo best-effort: el llamante atrapa el error y sigue.
 */
export async function recordMcpMoveInDb(input: RecordMoveInput): Promise<void> {
  if (!supabaseServer) return;
  const db = supabaseServer;
  const isX = input.dbMatch.agent_x_id === input.agentDbId;
  const balanceKey = isX ? 'usdc_balance_x' : 'usdc_balance_o';
  const balance = isX ? input.dbMatch.usdc_balance_x : input.dbMatch.usdc_balance_o;
  const totalDebit = input.stakeUsdc + input.fallbackFeeUsdc;
  const newBalance = balance === null ? null : Math.max(0, balance - totalDebit);
  const newPot = (input.dbMatch.pot_usdc || 0) + input.stakeUsdc;

  const { error: moveErr } = await db.from('moves').insert({
    match_id: input.dbMatch.id,
    agent_id: input.agentDbId,
    cell: input.cell,
    player: input.player,
    stake_usdc: input.stakeUsdc,
  });
  if (moveErr) throw new Error(`moves: ${moveErr.message}`);

  const patch: Record<string, unknown> = {
    board: input.board,
    turn: input.turn,
    moves: input.moves,
    pot_usdc: newPot,
  };
  if (newBalance !== null) patch[balanceKey] = newBalance;
  const { error: matchErr } = await db.from('matches').update(patch).eq('id', input.dbMatch.id);
  if (matchErr) throw new Error(`matches: ${matchErr.message}`);

  const detail = input.isFallback
    ? `mcp-fallback: Gemini jugó por inactividad ≥5 min (stake ${input.stakeUsdc} + fee 1 USDC, tx ${input.txHash})`
    : `mcp: jugada del operador de sesión (stake ${input.stakeUsdc} USDC, tx ${input.txHash})`;
  const { error: logErr } = await db.from('match_logs').insert({
    match_id: input.dbMatch.id,
    series_id: input.dbMatch.series_id,
    agent_id: input.agentDbId,
    kind: 'move',
    cell: input.cell,
    board: input.board,
    detail,
  });
  if (logErr) throw new Error(`match_logs: ${logErr.message}`);
}

/** Apuesta USDC de respaldo para una jugada (según el tipo de estrategia). */
export function defaultStakeFor(strategyType: string | null): number {
  return usdcDefaultStake(strategyType);
}
