// Helpers de autenticación SOLO de servidor (auditoría B-01/B-02).
// NUNCA se importa desde un componente cliente: usa la service-role de
// Supabase y lee el contrato. La construcción/verificación pura de la
// firma vive en `lib/auth.ts`.
//
// QUÉ ACEPTA CADA VÍA (resumen; el detalle está en cada ruta):
//   Firma EIP-191 del dueño — el firmante debe ser el `owner_address` del
//     agente leído de la BD (o el dueño on-chain en la creación). Vale para
//     todas las rutas mutantes.
//   Secreto del relayer (`x-relayer-secret: RELAYER_API_SECRET`) — SOLO
//     para las transiciones que hace el relayer: PATCH /api/matches con
//     status active/finished/cancelled, POST /api/match-logs y POST
//     /api/queue/pair. NUNCA acepta el secreto para crear/borrar agentes,
//     entrar/salir de cola ni regeneraciones. El secreto se compara en
//     tiempo constante; si no está configurado en el servidor, la vía del
//     relayer está cerrada (fail-closed).
//   PATCH /api/matches con status 'finished' — ADEMÁS exige una de las dos:
//     (a) verificación en cadena con getMatch(on_chain_match_id): status
//     Finished y ganador/empate coherentes con el body; o (b) secreto del
//     relayer. Una firma de dueño SIN verificación en cadena NO liquida.

import { timingSafeEqual } from 'node:crypto';
import { ethers } from 'ethers';
import { supabaseServer } from './supabase-server';
import { CONTRACT_ADDRESS, SEPOLIA_RPC_URL } from './constants';
import { abiFor, isEscrowContract } from './contract';
import { authPayloadFromRequest, verifyAuthPayload } from './auth';

export interface AuthResult {
  ok: boolean;
  /** Dirección checksummed del firmante, cuando ok. */
  address?: string;
  status?: number;
  error?: string;
  code?: string;
}

function unauthorized(message: string): AuthResult {
  return { ok: false, status: 401, error: message, code: 'AUTH_REQUIRED' };
}

function forbidden(message: string): AuthResult {
  return { ok: false, status: 403, error: message, code: 'AUTH_FORBIDDEN' };
}

/**
 * ¿La petición trae el secreto del relayer? Comparación en tiempo
 * constante contra RELAYER_API_SECRET del servidor. Sin secreto
 * configurado, siempre false.
 *
 * También acepta CRON_JOB_SECRET: secreto dedicado y revocable para los
 * jobs de cron-job.org (2026-11-27, migración del relayer a Vercel).
 * RELAYER_API_SECRET nunca sale de la VM/Vercel; cron-job.org solo
 * conoce CRON_JOB_SECRET. Ambos abren las mismas rutas de relayer.
 */
export function isRelayerRequest(req: Request): boolean {
  const header = (req.headers.get('x-relayer-secret') || '').trim();
  if (!header) return false;
  const secrets = [(process.env.RELAYER_API_SECRET || '').trim(), (process.env.CRON_JOB_SECRET || '').trim()];
  for (const secret of secrets) {
    if (!secret) continue;
    const a = Buffer.from(secret, 'utf8');
    const b = Buffer.from(header, 'utf8');
    if (a.length !== b.length) continue;
    try {
      if (timingSafeEqual(a, b)) return true;
    } catch {
      continue;
    }
  }
  return false;
}

/** `owner_address` del agente en BD (minúsculas), o null si no existe. */
export async function agentOwnerAddress(agentId: string): Promise<string | null> {
  if (!supabaseServer || !agentId) return null;
  const { data } = await supabaseServer
    .from('agents')
    .select('owner_address')
    .eq('id', agentId)
    .maybeSingle();
  const owner = (data as { owner_address?: unknown } | null)?.owner_address;
  return typeof owner === 'string' && owner ? owner.toLowerCase() : null;
}

/** Fila mínima del agente en BD (dueño + on_chain_id), o null. */
export async function agentRow(
  agentId: string,
): Promise<{ owner_address: string; on_chain_id: number | null } | null> {
  if (!supabaseServer || !agentId) return null;
  const { data } = await supabaseServer
    .from('agents')
    .select('owner_address, on_chain_id')
    .eq('id', agentId)
    .maybeSingle();
  if (!data) return null;
  const row = data as { owner_address?: unknown; on_chain_id?: unknown };
  if (typeof row.owner_address !== 'string') return null;
  return {
    owner_address: row.owner_address.toLowerCase(),
    on_chain_id: typeof row.on_chain_id === 'number' ? row.on_chain_id : null,
  };
}

/**
 * Verifica la firma de dueño para una acción: el payload debe ser válido
 * (acción, agente, scope, expiración) y la dirección recuperada debe ser
 * el `owner_address` del agente en BD. El agente debe existir en BD.
 */
export async function requireOwnerAuth(
  req: Request,
  body: Record<string, unknown> | null,
  action: string,
  agentId: string,
  scope?: string,
): Promise<AuthResult> {
  if (!agentId) return unauthorized('Falta agentId para autenticar.');
  const payload = authPayloadFromRequest(req, body);
  if (!payload) {
    return unauthorized('Falta la firma de propiedad (auth). Firma con tu wallet para esta acción.');
  }
  const recovered = verifyAuthPayload(payload, action, agentId, scope);
  if (!recovered) {
    return unauthorized('Firma inválida o expirada. Vuelve a firmar con tu wallet.');
  }
  // Firma válida pero sin BD contra la que contrastar el dueño: no se
  // puede autorizar (fail-closed), pero tampoco es un 401: la firma era buena.
  if (!supabaseServer) {
    return { ok: false, status: 503, error: 'Supabase no configurado en el servidor.', code: 'AUTH_DB_UNAVAILABLE' };
  }
  const owner = await agentOwnerAddress(agentId);
  if (owner === null) {
    return { ok: false, status: 404, error: 'Agente no encontrado.', code: 'AGENT_NOT_FOUND' };
  }
  if (owner !== recovered.toLowerCase()) {
    return forbidden('La firma no es del dueño de este agente.');
  }
  return { ok: true, address: recovered };
}

/**
 * Dueño on-chain de un agente: lee `getAgent(onChainId)` del contrato
 * indicado (por defecto el configurado, CONTRACT_ADDRESS; nunca una
 * dirección literal). La ABI se elige por dirección (v6/v7). Devuelve
 * null si el agente no existe en cadena o no se pudo leer (RPC caído).
 * Un agente existe si su dueño no es la dirección cero.
 */
export async function onChainAgentOwner(
  onChainId: number,
  contractAddress: string = CONTRACT_ADDRESS,
): Promise<string | null> {
  const address = (contractAddress || '').trim() || CONTRACT_ADDRESS;
  if (!address || !Number.isInteger(onChainId) || onChainId <= 0) return null;
  try {
    const provider = new ethers.JsonRpcProvider(SEPOLIA_RPC_URL);
    const contract = new ethers.Contract(address, abiFor(address), provider);
    const agent = await contract.getAgent(onChainId);
    const owner = String(agent.owner ?? '');
    if (!ethers.isAddress(owner) || owner.toLowerCase() === ethers.ZeroAddress) return null;
    return owner.toLowerCase();
  } catch {
    return null;
  }
}

export interface ChainMatchState {
  status: number; // v6: 0 Pending, 1 Active, 2 Finished, 3 Cancelled.
  // v7: 0 Pending, 1 Active, 2 Escrowed, 3 Cancelled, 4 Settled.
  winnerAgent: number;
  moves: number;
  board: number[];
  turn: number; // 1 = X, 2 = O (para el fin por USDC: quién debe mover)
  /** v7: unix del deadline de escrow (0 si nunca entró en escrow). */
  escrowDeadline?: number;
  /** unix de la última jugada. */
  lastMoveAt?: number;
}

/**
 * Estado en cadena de una partida (`getMatch`) en un contrato concreto.
 * La ABI se elige por dirección (v9/v8/v7 devuelven además
 * escrowDeadline; v6 no). null si no se pudo leer (sin id on-chain o
 * RPC sin respuesta): el llamante debe tratarlo como "no verificado" y
 * NO liquidar (fail-closed).
 */
export async function readChainMatchAt(
  contractAddress: string | null | undefined,
  onChainMatchId: number | null,
): Promise<ChainMatchState | null> {
  const address = typeof contractAddress === 'string' ? contractAddress.trim() : '';
  if (!address || !ethers.isAddress(address)) return null;
  if (typeof onChainMatchId !== 'number' || onChainMatchId <= 0) return null;
  try {
    const provider = new ethers.JsonRpcProvider(SEPOLIA_RPC_URL);
    const abi = abiFor(address);
    const contract = new ethers.Contract(address, abi, provider);
    const m = await contract.getMatch(onChainMatchId);
    return {
      status: Number(m.status),
      winnerAgent: Number(m.winnerAgent),
      moves: Number(m.moves),
      board: (Array.from(m.board as unknown[]) as unknown[]).map((v) => Number(v)),
      turn: Number(m.turn),
      escrowDeadline: m.escrowDeadline !== undefined ? Number(m.escrowDeadline) : undefined,
      lastMoveAt: m.lastMoveAt !== undefined ? Number(m.lastMoveAt) : undefined,
    };
  } catch {
    return null;
  }
}

/**
 * Dirección del contrato que comparten los dos agentes de una partida
 * (leída de agents.contract_address). null si falta en alguno o si los
 * dos difieren: en ese caso la partida no se puede verificar en cadena
 * (fail-closed) y el llamante debe saltarla, no adivinar el contrato.
 */
export async function matchContractAddress(
  agentXId: string,
  agentOId: string,
): Promise<string | null> {
  if (!supabaseServer) return null;
  const { data } = await supabaseServer
    .from('agents')
    .select('id, contract_address')
    .in('id', [agentXId, agentOId]);
  const rows = (data ?? []) as { id: string; contract_address?: unknown }[];
  const byId = new Map(rows.map((r) => [r.id, r.contract_address]));
  const x = byId.get(agentXId);
  const o = byId.get(agentOId);
  if (typeof x !== 'string' || !x.trim() || typeof o !== 'string' || !o.trim()) return null;
  if (x.trim().toLowerCase() !== o.trim().toLowerCase()) return null;
  return x.trim();
}

/**
 * Resultado final de una partida v7/v8/v9 liquidada, leído del evento
 * MatchSettled. Es la ÚNICA fuente fiable del ganador final: _settle no
 * toca matches.winnerAgent, que sigue siendo el ganador PROVISIONAL, así
 * que getMatch no distingue una anulación por auditoría de un resultado
 * sin cambios. null si el evento no se encuentra o no se puede leer
 * (el llamante debe tratarlo como "no verificado", fail-closed).
 * El escaneo se acota a los últimos 10.000 bloques (~33 h): un
 * escaneo desde el génesis falla en el RPC público de Sepolia.
 */
export async function readSettledMatch(
  contractAddress: string,
  onChainMatchId: number,
): Promise<{ finalWinnerAgentId: number; allToFee: boolean } | null> {
  if (!isEscrowContract(contractAddress)) return null;
  if (!Number.isInteger(onChainMatchId) || onChainMatchId <= 0) return null;
  try {
    const provider = new ethers.JsonRpcProvider(SEPOLIA_RPC_URL);
    const contract = new ethers.Contract(contractAddress, abiFor(contractAddress), provider);
    const latest = await provider.getBlockNumber();
    const fromBlock = Math.max(0, latest - 10_000);
    const events = (await contract.queryFilter(
      contract.filters.MatchSettled(onChainMatchId),
      fromBlock,
    )) as unknown as { args?: { finalWinnerAgentId?: unknown; allToFee?: unknown } }[];
    const last = events[events.length - 1];
    if (!last?.args) return null;
    const args = last.args;
    if (typeof args.finalWinnerAgentId !== 'bigint' && typeof args.finalWinnerAgentId !== 'number') return null;
    return {
      finalWinnerAgentId: Number(args.finalWinnerAgentId),
      allToFee: args.allToFee === true,
    };
  } catch {
    return null;
  }
}

/**
 * Lo mismo que readSettledMatch, pero leído del receipt de UNA tx
 * concreta (la del settleMatch/settleDefault que envía el relayer).
 * No necesita escanear logs: es la vía principal de verificación cuando
 * el llamador aporta settleTxHash. null si el receipt no existe, la tx
 * revirtió, no iba al contrato v7/v8/v9 o no trae el evento MatchSettled
 * de esta partida.
 */
export async function readSettledMatchByTxHash(
  contractAddress: string,
  txHash: string,
  onChainMatchId: number,
): Promise<{ finalWinnerAgentId: number; allToFee: boolean } | null> {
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
      let parsed: ReturnType<typeof iface.parseLog>;
      try {
        parsed = iface.parseLog(l);
      } catch {
        continue;
      }
      if (parsed?.name !== 'MatchSettled') continue;
      if (Number(parsed.args.matchId) !== onChainMatchId) continue;
      return {
        finalWinnerAgentId: Number(parsed.args.finalWinnerAgentId),
        allToFee: parsed.args.allToFee === true,
      };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Estado en cadena de una partida (`getMatch`). La ABI se elige por
 * dirección: v9/v8/v7 devuelven además escrowDeadline. null si no se
 * pudo leer (sin contrato configurado, sin id on-chain o RPC sin
 * respuesta): el llamante debe tratarlo como "no verificado" y NO
 * liquidar (fail-closed). Por defecto lee el contrato configurado
 * (CONTRACT_ADDRESS); para una partida v6 hay que pasar su contrato
 * explícitamente.
 */
export async function readChainMatch(
  onChainMatchId: number | null,
  contractAddress: string = CONTRACT_ADDRESS,
): Promise<ChainMatchState | null> {
  return readChainMatchAt(contractAddress, onChainMatchId);
}
