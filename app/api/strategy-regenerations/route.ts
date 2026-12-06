import { NextResponse } from 'next/server';
import { supabaseServer, SUPABASE_SERVER_CONFIGURED } from '@/lib/supabase-server';
import { todayCaracas } from '@/lib/dates';
import { MAX_REGENERATIONS_PER_DAY } from '@/lib/constants';
import { authPayloadFromRequest, verifyAuthPayload } from '@/lib/auth';
import { requireOwnerAuth } from '@/lib/auth-server';

// GET /api/strategy-regenerations?agentId=… → { used, remaining, limit }
// POST /api/strategy-regenerations { agentId, auth } → incrementa si quedan.
// Límite: 3 regeneraciones por agente y por día (día de Caracas).
// AUTH (B-01/B-07): firma EIP-191 `regenerate-strategy` del dueño del
// agente (verificado contra agents en BD). Para borradores (`draft-…`, sin
// agente aún en BD) se exige igualmente una firma válida con ese draftId:
// la firma liga el conteo a una wallet concreta en vez de dejarlo abierto
// a cualquiera que conozca el id. Sin firma, 401.
// Si la tabla aún no existe (migración sin correr) responde 503 con
// code REGEN_TABLE_MISSING y la UI degrada a localStorage.
function tableMissing(): NextResponse {
  return NextResponse.json(
    { error: 'Tabla strategy_regenerations no creada aún (corre la migración SQL).', code: 'REGEN_TABLE_MISSING' },
    { status: 503 },
  );
}

export async function GET(req: Request) {
  const agentId = new URL(req.url).searchParams.get('agentId') || '';
  if (!agentId) return NextResponse.json({ error: 'Falta agentId.' }, { status: 400 });
  if (!SUPABASE_SERVER_CONFIGURED || !supabaseServer) return tableMissing();
  const { data, error } = await supabaseServer
    .from('strategy_regenerations')
    .select('count')
    .eq('agent_id', agentId)
    .eq('day', todayCaracas())
    .maybeSingle();
  if (error) return tableMissing();
  const used = Number(data?.count ?? 0);
  return NextResponse.json({
    used,
    remaining: Math.max(0, MAX_REGENERATIONS_PER_DAY - used),
    limit: MAX_REGENERATIONS_PER_DAY,
  });
}

export async function POST(req: Request) {
  let agentId = '';
  let body: Record<string, unknown> | null = null;
  try {
    body = await req.json();
    agentId = String(body?.agentId || '');
  } catch {
    agentId = '';
  }
  if (!agentId) return NextResponse.json({ error: 'Falta agentId.' }, { status: 400 });
  // Sin firma, 401 antes de mirar la tabla.
  if (!authPayloadFromRequest(req, body)) {
    return NextResponse.json(
      { error: 'Falta la firma de propiedad (auth). Firma con tu wallet para regenerar.', code: 'AUTH_REQUIRED' },
      { status: 401 },
    );
  }
  if (!SUPABASE_SERVER_CONFIGURED || !supabaseServer) return tableMissing();
  // Borrador sin agente en BD: se exige firma válida con ese draftId (la
  // firma liga el conteo a una wallet; sin ella cualquiera agotaría la
  // cuota de un borrador ajeno). Agente real: firma del dueño en BD.
  if (agentId.startsWith('draft-')) {
    const payload = authPayloadFromRequest(req, body);
    const recovered = payload ? verifyAuthPayload(payload, 'regenerate-strategy', agentId) : null;
    if (!recovered) {
      return NextResponse.json(
        { error: 'Falta la firma de propiedad (auth). Firma con tu wallet para regenerar.', code: 'AUTH_REQUIRED' },
        { status: 401 },
      );
    }
  } else {
    const auth = await requireOwnerAuth(req, body, 'regenerate-strategy', agentId);
    if (!auth.ok) {
      return NextResponse.json({ error: auth.error, code: auth.code }, { status: auth.status ?? 401 });
    }
  }
  const day = todayCaracas();
  const { data, error } = await supabaseServer
    .from('strategy_regenerations')
    .select('count')
    .eq('agent_id', agentId)
    .eq('day', day)
    .maybeSingle();
  if (error) return tableMissing();
  const used = Number(data?.count ?? 0);
  if (used >= MAX_REGENERATIONS_PER_DAY) {
    return NextResponse.json(
      { error: `Límite de regeneraciones alcanzado: ${MAX_REGENERATIONS_PER_DAY} por agente y por día.`, code: 'REGEN_LIMIT_REACHED', used, remaining: 0, limit: MAX_REGENERATIONS_PER_DAY },
      { status: 409 },
    );
  }
  const next = used + 1;
  const { error: upsertError } = await supabaseServer
    .from('strategy_regenerations')
    .upsert({ agent_id: agentId, day, count: next }, { onConflict: 'agent_id,day' });
  if (upsertError) return tableMissing();
  return NextResponse.json({
    used: next,
    remaining: Math.max(0, MAX_REGENERATIONS_PER_DAY - next),
    limit: MAX_REGENERATIONS_PER_DAY,
  });
}
