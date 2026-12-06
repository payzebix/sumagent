import { NextResponse } from 'next/server';
import { ethers } from 'ethers';
import { supabaseServer, SUPABASE_SERVER_CONFIGURED } from '@/lib/supabase-server';
import { authPayloadFromRequest, verifyAuthPayload } from '@/lib/auth';
import { CONTRACT_ADDRESS, MIN_CREATE_DEPOSIT_ETH, SEPOLIA_RPC_URL } from '@/lib/constants';
import { abiFor, resolveContractAddress } from '@/lib/contract';
import { isMaintenanceMode, MAINTENANCE_CODE, MAINTENANCE_MESSAGE } from '@/lib/maintenance';
import {
  agentRow, onChainAgentOwner, requireOwnerAuth,
} from '@/lib/auth-server';

// POST /api/agents { agent, auth } — registra en Supabase un agente recién
// creado on-chain. AUTH (B-01/B-05): firma EIP-191 `create-agent` del dueño,
// verificada contra el dueño ON-CHAIN de `on_chain_id` (el agente debe
// existir en el contrato y su owner debe ser el firmante). Nunca se confía
// en `agent.owner` del body. Si el id ya existe, solo su dueño puede
// actualizarlo y NUNCA se resetean los contadores (wins/losses/draws).
// PUT /api/agents { agent, auth } — actualiza nombre/estrategia del dueño.
// DELETE /api/agents { agentId, auth } — borra el agente del dueño.
// PATCH /api/agents { agentId } — sincroniza la BD tras un cierre
// on-chain: si el agente está cerrado en cadena, pone balance_eth a 0
// (la BD quedaba obsoleta y el agente parecía tener saldo). Sin auth:
// la única escritura es poner a 0 el saldo de un agente YA cerrado en
// cadena (verificado por el servidor); un agente activo devuelve 409
// sin escribir nada, así que no hay nada que un tercero pueda alterar.

const STRATEGY_TYPES = new Set(['agresiva', 'defensiva', 'equilibrada']);

function bad(message: string, status = 400) {
  return NextResponse.json({ error: message }, { status });
}

export async function POST(req: Request) {
  let body: Record<string, unknown> = {};
  try {
    body = await req.json();
  } catch {
    return bad('Cuerpo JSON inválido.');
  }
  const agent = (body?.agent || {}) as Record<string, unknown>;
  const agentId = String(agent.id || '');
  const onChainId = typeof agent.onChainId === 'number' ? agent.onChainId : null;
  if (!agentId || !agent.name) {
    return bad('Faltan id o name del agente.');
  }
  if (typeof agent.name === 'string' && (agent.name.trim().length < 1 || agent.name.trim().length > 32)) {
    return bad('El nombre del agente debe tener entre 1 y 32 caracteres.');
  }
  if (typeof agent.strategyType === 'string' && agent.strategyType && !STRATEGY_TYPES.has(agent.strategyType)) {
    return bad('strategyType inválido.');
  }
  if (onChainId === null || !Number.isInteger(onChainId) || onChainId <= 0) {
    return bad('Falta onChainId válido: el agente debe existir en el contrato.');
  }
  // Mantenimiento: no se crean agentes nuevos hasta que se aplique la
  // actualización programada. (El registro de un agente ya creado en
  // cadena también espera: se re-registra igual después, sin perder nada.)
  if (await isMaintenanceMode()) {
    return NextResponse.json(
      { error: MAINTENANCE_MESSAGE, code: MAINTENANCE_CODE },
      { status: 409 },
    );
  }
  // 1) Firma: el firmante es quien dice ser el dueño (sin tocar la BD aún).
  const payload = authPayloadFromRequest(req, body);
  if (!payload) {
    return NextResponse.json(
      { error: 'Falta la firma de propiedad (auth). Firma con tu wallet para registrar el agente.', code: 'AUTH_REQUIRED' },
      { status: 401 },
    );
  }
  const recovered = verifyAuthPayload(payload, 'create-agent', agentId);
  if (!recovered) {
    return NextResponse.json(
      { error: 'Firma inválida o expirada. Vuelve a firmar con tu wallet.', code: 'AUTH_REQUIRED' },
      { status: 401 },
    );
  }
  // 2) Dueño on-chain: el agente debe existir en EL CONTRATO del agente
  // (el que manda el cliente o, por defecto, el configurado) y su owner
  // debe ser el firmante. Sin esto, cualquiera registraría el agente de
  // otro (B-05) o inventaría on_chain_id (B-03). Antes se verificaba
  // siempre en el contrato configurado aunque el body trajera otro: un
  // agente v6 se verificaba en v7 (o al revés) y el registro fallaba o,
  // peor, validaba al dueño de OTRO agente con el mismo id numérico.
  const contractAddress =
    typeof agent.contractAddress === 'string' && agent.contractAddress.trim()
      ? agent.contractAddress.trim().toLowerCase()
      : CONTRACT_ADDRESS.toLowerCase();
  const chainOwner = await onChainAgentOwner(onChainId, contractAddress);
  if (chainOwner === null) {
    return NextResponse.json(
      { error: 'El agente no existe en el contrato o no se pudo verificar en cadena. Inténtalo de nuevo.', code: 'CHAIN_UNVERIFIED' },
      { status: 409 },
    );
  }
  if (chainOwner !== recovered.toLowerCase()) {
    return NextResponse.json(
      { error: 'La firma no es del dueño on-chain de este agente.', code: 'AUTH_FORBIDDEN' },
      { status: 403 },
    );
  }
  if (!SUPABASE_SERVER_CONFIGURED || !supabaseServer) {
    return NextResponse.json({ error: 'Supabase no configurado en el servidor.', code: 'AGENTS_NOT_CONFIGURED' }, { status: 503 });
  }
  // 3) Colisión de on_chain_id (B-03/D-01): otro agente con el mismo id
  // on-chain EN EL MISMO CONTRATO. El on_chain_id se reinicia en 1 con
  // cada contrato, así que el agente 1 de v6 no colisiona con el de v5.
  const { data: collision } = await supabaseServer
    .from('agents')
    .select('id')
    .eq('on_chain_id', onChainId)
    .eq('contract_address', contractAddress)
    .neq('id', agentId)
    .maybeSingle();
  if (collision) {
    return NextResponse.json(
      { error: 'Ese on_chain_id ya pertenece a otro agente registrado.', code: 'ON_CHAIN_ID_TAKEN' },
      { status: 409 },
    );
  }
  const existing = await agentRow(agentId);
  if (existing) {
    if (existing.owner_address !== recovered.toLowerCase()) {
      return NextResponse.json(
        { error: 'La firma no es del dueño de este agente.', code: 'AUTH_FORBIDDEN' },
        { status: 403 },
      );
    }
    // Actualización del dueño: solo campos mutables, sin tocar contadores
    // ni saldo (B-05: un re-POST no resetea el historial).
    const { error } = await supabaseServer.from('agents').update({
      on_chain_id: onChainId,
      contract_address: contractAddress,
      name: String(agent.name),
      strategy_mode: agent.strategyMode === 1 ? 1 : 0,
      strategy_type: typeof agent.strategyType === 'string' ? agent.strategyType : null,
      strategy_text: String(agent.strategyText || ''),
      strategy_hash: String(agent.strategyHash || ''),
      strategy_uri: String(agent.strategyURI || ''),
    }).eq('id', agentId);
    if (error) {
      return NextResponse.json({ error: `No se pudo actualizar el agente: ${error.message}` }, { status: 500 });
    }
    return NextResponse.json({ ok: true, updated: true });
  }
  const { error } = await supabaseServer.from('agents').insert(
    {
      id: agentId,
      on_chain_id: onChainId,
      contract_address: contractAddress,
      owner_address: recovered.toLowerCase(),
      name: String(agent.name),
      strategy_mode: agent.strategyMode === 1 ? 1 : 0,
      strategy_type: typeof agent.strategyType === 'string' ? agent.strategyType : null,
      strategy_text: String(agent.strategyText || ''),
      strategy_hash: String(agent.strategyHash || ''),
      strategy_uri: String(agent.strategyURI || ''),
      balance_eth: Number(agent.balanceEth || MIN_CREATE_DEPOSIT_ETH),
      wins: 0, losses: 0, draws: 0, series_wins: 0, series_losses: 0,
    },
  );
  if (error) {
    return NextResponse.json({ error: `No se pudo registrar el agente: ${error.message}` }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}

export async function PUT(req: Request) {
  let body: Record<string, unknown> = {};
  try {
    body = await req.json();
  } catch {
    return bad('Cuerpo JSON inválido.');
  }
  const agent = (body?.agent || {}) as Record<string, unknown>;
  const agentId = String(agent.id || '');
  if (!agentId) return bad('Falta id del agente.');
  const auth = await requireOwnerAuth(req, body, 'create-agent', agentId);
  if (!auth.ok) {
    return NextResponse.json({ error: auth.error, code: auth.code }, { status: auth.status ?? 401 });
  }
  if (!SUPABASE_SERVER_CONFIGURED || !supabaseServer) {
    return NextResponse.json({ error: 'Supabase no configurado en el servidor.', code: 'AGENTS_NOT_CONFIGURED' }, { status: 503 });
  }
  if (typeof agent.strategyType === 'string' && agent.strategyType && !STRATEGY_TYPES.has(agent.strategyType)) {
    return bad('strategyType inválido.');
  }
  // Solo nombre y estrategia: ni dueño, ni on_chain_id, ni contadores,
  // ni saldo se pueden cambiar por esta vía.
  const patch: Record<string, unknown> = {};
  if (typeof agent.name === 'string' && agent.name.trim().length >= 1 && agent.name.trim().length <= 32) {
    patch.name = agent.name.trim();
  }
  if (agent.strategyMode === 0 || agent.strategyMode === 1) patch.strategy_mode = agent.strategyMode;
  if (typeof agent.strategyType === 'string') patch.strategy_type = agent.strategyType;
  if (typeof agent.strategyText === 'string') patch.strategy_text = agent.strategyText;
  if (typeof agent.strategyHash === 'string') patch.strategy_hash = agent.strategyHash;
  if (typeof agent.strategyURI === 'string') patch.strategy_uri = agent.strategyURI;
  if (Object.keys(patch).length === 0) return bad('Nada que actualizar.');
  const { error } = await supabaseServer.from('agents').update(patch).eq('id', agentId);
  if (error) {
    return NextResponse.json({ error: `No se pudo actualizar el agente: ${error.message}` }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}

export async function DELETE(req: Request) {
  let body: Record<string, unknown> | null = null;
  try {
    body = await req.json();
  } catch {
    body = null;
  }
  const agentId = String((body?.agentId as string) || new URL(req.url).searchParams.get('agentId') || '');
  if (!agentId) return bad('Falta agentId.');
  const auth = await requireOwnerAuth(req, body, 'create-agent', agentId);
  if (!auth.ok) {
    return NextResponse.json({ error: auth.error, code: auth.code }, { status: auth.status ?? 401 });
  }
  if (!SUPABASE_SERVER_CONFIGURED || !supabaseServer) {
    return NextResponse.json({ error: 'Supabase no configurado en el servidor.', code: 'AGENTS_NOT_CONFIGURED' }, { status: 503 });
  }
  const { error } = await supabaseServer.from('agents').delete().eq('id', agentId);
  if (error) {
    return NextResponse.json({ error: `No se pudo borrar el agente: ${error.message}` }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}

export async function PATCH(req: Request) {
  let body: Record<string, unknown> = {};
  try {
    body = await req.json();
  } catch {
    return bad('Cuerpo JSON inválido.');
  }
  const agentId = String(body?.agentId || '');
  if (!agentId) return bad('Falta agentId.');
  if (!SUPABASE_SERVER_CONFIGURED || !supabaseServer) {
    return NextResponse.json({ error: 'Supabase no configurado en el servidor.', code: 'AGENTS_NOT_CONFIGURED' }, { status: 503 });
  }
  const { data } = await supabaseServer
    .from('agents')
    .select('on_chain_id, contract_address, balance_eth')
    .eq('id', agentId)
    .maybeSingle();
  const row = data as { on_chain_id?: unknown; contract_address?: unknown; balance_eth?: unknown } | null;
  if (!row || typeof row.on_chain_id !== 'number') {
    return NextResponse.json({ error: 'Agente no encontrado.', code: 'NOT_FOUND' }, { status: 404 });
  }
  // Verificación en cadena (en SU contrato, nunca en el actual): solo si
  // el agente está cerrado se toca la BD. Un agente activo devuelve 409.
  const contractAddress = resolveContractAddress({
    id: agentId,
    contract_address: typeof row.contract_address === 'string' ? row.contract_address : null,
  });
  let closed: boolean | null = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const provider = new ethers.JsonRpcProvider(SEPOLIA_RPC_URL);
      const contract = new ethers.Contract(contractAddress, abiFor(contractAddress), provider);
      const g = await contract.getAgent(row.on_chain_id);
      closed = Boolean(g.closed);
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 800));
    }
  }
  if (closed === null) {
    return NextResponse.json({ error: 'No se pudo leer el estado en cadena.', code: 'CHAIN_UNAVAILABLE' }, { status: 503 });
  }
  if (!closed) {
    return NextResponse.json({ error: 'El agente no está cerrado en cadena.', code: 'NOT_CLOSED' }, { status: 409 });
  }
  const { error } = await supabaseServer.from('agents').update({ balance_eth: 0 }).eq('id', agentId);
  if (error) {
    return NextResponse.json({ error: `No se pudo sincronizar el saldo: ${error.message}` }, { status: 500 });
  }
  return NextResponse.json({ ok: true, closed: true, balance_eth: 0 });
}
