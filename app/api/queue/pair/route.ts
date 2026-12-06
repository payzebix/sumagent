import { NextResponse } from 'next/server';
import { SUPABASE_SERVER_CONFIGURED, supabaseServer } from '@/lib/supabase-server';
import { pairWaiting } from '@/lib/queue-server';
import { authPayloadFromRequest } from '@/lib/auth';
import { isRelayerRequest, requireOwnerAuth } from '@/lib/auth-server';

// POST /api/queue/pair { agentId, auth } — empareja manualmente los 2
// primeros en espera.
// AUTH (B-01): firma EIP-191 `pair-queue` del dueño de un agente que está
// en espera (agentId debe ser un agente propio en la cola), o secreto del
// relayer (`x-relayer-secret`, que es quien dispara emparejamientos).
export async function POST(req: Request) {
  let body: Record<string, unknown> | null = null;
  try {
    body = await req.json();
  } catch {
    body = null;
  }
  // Sin secreto del relayer ni firma, 401 antes de mirar la configuración.
  if (!isRelayerRequest(req) && !authPayloadFromRequest(req, body)) {
    return NextResponse.json(
      { error: 'Falta la firma de propiedad (auth). Firma con tu wallet para emparejar.', code: 'AUTH_REQUIRED' },
      { status: 401 },
    );
  }
  if (!SUPABASE_SERVER_CONFIGURED) {
    return NextResponse.json({ error: 'Supabase no configurado en el servidor.', code: 'QUEUE_NOT_CONFIGURED' }, { status: 503 });
  }
  if (!isRelayerRequest(req)) {
    const agentId = String(body?.agentId || '');
    if (!agentId) {
      return NextResponse.json(
        { error: 'Falta agentId: el emparejamiento manual lo pide el dueño de un agente en espera.', code: 'AUTH_REQUIRED' },
        { status: 401 },
      );
    }
    const auth = await requireOwnerAuth(req, body, 'pair-queue', agentId);
    if (!auth.ok) {
      return NextResponse.json({ error: auth.error, code: auth.code }, { status: auth.status ?? 401 });
    }
    // El firmante debe tener un agente en espera: no es un botón global.
    if (supabaseServer) {
      const { data: waiting } = await supabaseServer
        .from('match_queue')
        .select('agent_id')
        .eq('agent_id', agentId)
        .eq('status', 'waiting')
        .maybeSingle();
      if (!waiting) {
        return NextResponse.json(
          { error: 'Tu agente no está en espera: entra en cola antes de emparejar.', code: 'NOT_WAITING' },
          { status: 409 },
        );
      }
    }
  }
  const result = await pairWaiting();
  if (!result.paired) {
    return NextResponse.json(
      { error: result.blockedReason || 'No hay suficientes agentes en espera (hacen falta 2).' },
      { status: 409 },
    );
  }
  return NextResponse.json(result);
}
