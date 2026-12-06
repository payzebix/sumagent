import { NextResponse } from 'next/server';
import { supabaseServer, SUPABASE_SERVER_CONFIGURED } from '@/lib/supabase-server';
import { dailyMatchLimitForMode } from '@/lib/constants';
import { isMaintenanceMode, MAINTENANCE_CODE, MAINTENANCE_MESSAGE } from '@/lib/maintenance';
import {
  isOldContractAddress, matchesToday, normalizeSessionTarget, pairWaiting, queueEligibility, waitingQueue,
} from '@/lib/queue-server';
import { agentRow, requireOwnerAuth } from '@/lib/auth-server';

// GET /api/queue → cola en orden FIFO con posición, saldo, partidas de hoy
//   y progreso de la sesión (matchesTarget / matchesPlayed).
// POST /api/queue { agentId, matchesTarget?, auth } → encola si es elegible
//   con una sesión de N partidas; si ya hay 2+ en espera, empareja
//   automáticamente (nunca dos de la misma wallet). AUTH (B-01/B-04): firma
//   EIP-191 `enter-queue` del dueño del agente (verificado contra agents
//   en BD); el `ownerAddress` del body SE IGNORA: siempre se lee
//   `owner_address` de `agents`.
// DELETE /api/queue?agentId=… (firma `leave-queue` en cabeceras) → sale de la cola.

export async function GET() {
  if (!SUPABASE_SERVER_CONFIGURED || !supabaseServer) {
    return NextResponse.json({ queue: [] });
  }
  const waiting = await waitingQueue();
  // USDC ganado acumulado por agente (bote menos fee, en todas sus
  // partidas). El saldo de juego es por partida (100 al empezar cada una)
  // y ya no se muestra en la cola.
  // Contratos viejos (2026-11-27): los agentes de contratos anteriores
  // (v6/v7/v8, sunset) YA NO APARECEN en la cola de espera, aunque su fila
  // siga en la BD. Solo se muestran los del contrato actual.
  const agentMeta = new Map<string, { usdcWon: number; contractAddress: string | null; strategyMode: number | null }>();
  if (waiting.length > 0) {
    const { data: agentRows } = await supabaseServer
      .from('agents')
      .select('id, usdc_won, contract_address, strategy_mode')
      .in('id', waiting.map((w) => w.agent_id));
    for (const r of (agentRows ?? []) as { id: string; usdc_won?: number; contract_address?: string | null; strategy_mode?: number | null }[]) {
      agentMeta.set(r.id, {
        usdcWon: typeof r.usdc_won === 'number' ? r.usdc_won : 0,
        contractAddress: typeof r.contract_address === 'string' ? r.contract_address : null,
        strategyMode: typeof r.strategy_mode === 'number' ? r.strategy_mode : null,
      });
    }
  }
  const queue = [];
  for (let i = 0; i < waiting.length; i++) {
    const row = waiting[i];
    const meta = agentMeta.get(row.agent_id);
    if (meta && isOldContractAddress(meta.contractAddress)) continue;
    const used = await matchesToday(row.agent_id);
    queue.push({
      agentId: row.agent_id,
      ownerAddress: row.owner_address,
      balanceEth: Number(row.balance_eth),
      status: 'waiting' as const,
      enqueuedAt: row.enqueued_at,
      position: queue.length + 1,
      matchesToday: used,
      dailyLimit: dailyMatchLimitForMode(Number(row.balance_eth), meta?.strategyMode ?? null),
      matchesTarget: typeof row.matches_target === 'number' ? row.matches_target : 1,
      matchesPlayed: typeof row.matches_played === 'number' ? row.matches_played : 0,
      usdcWon: meta?.usdcWon ?? null,
    });
  }
  return NextResponse.json({ queue });
}

export async function POST(req: Request) {
  let body: Record<string, unknown> = {};
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Cuerpo JSON inválido.' }, { status: 400 });
  }
  const agentId = String(body.agentId || '');
  if (!agentId) return NextResponse.json({ error: 'Falta agentId.' }, { status: 400 });
  // La firma se exige ANTES de mirar la configuración: sin auth, 401
  // aunque Supabase no esté configurado en este entorno.
  const auth = await requireOwnerAuth(req, body, 'enter-queue', agentId);
  if (!auth.ok) {
    return NextResponse.json({ error: auth.error, code: auth.code }, { status: auth.status ?? 401 });
  }
  if (!SUPABASE_SERVER_CONFIGURED || !supabaseServer) {
    return NextResponse.json({ error: 'Supabase no configurado en el servidor.', code: 'QUEUE_NOT_CONFIGURED' }, { status: 503 });
  }
  // Mantenimiento: no se entra en cola (no se crean partidas nuevas)
  // hasta que se aplique la actualización programada. La salida de la
  // cola (DELETE) y los retiros/cierres no se bloquean nunca.
  if (await isMaintenanceMode()) {
    return NextResponse.json(
      { error: MAINTENANCE_MESSAGE, code: MAINTENANCE_CODE },
      { status: 409 },
    );
  }
  const ownerAddress = (await agentRow(agentId))?.owner_address ?? auth.address!.toLowerCase();
  const check = await queueEligibility(agentId);
  if (!check.ok) {
    return NextResponse.json(
      { error: check.reason, balanceEth: check.balanceEth, limit: check.limit, used: check.used },
      { status: 409 },
    );
  }
  // Si el agente ya tiene una partida pendiente de activar o en juego, no
  // se reencola: su rival espera la activación en la arena, y reencolarlo
  // dejaría esa partida huérfana hasta que caduque.
  let ghostCancelled = false;
  const { data: matchedRow } = await supabaseServer
    .from('match_queue')
    .select('agent_id')
    .eq('agent_id', agentId)
    .eq('status', 'matched')
    .maybeSingle();
  if (matchedRow) {
    const { data: openMatch } = await supabaseServer
      .from('matches')
      .select('id, status, on_chain_match_id')
      .or(`agent_x_id.eq.${agentId},agent_o_id.eq.${agentId}`)
      .in('status', ['pending', 'active'])
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (openMatch) {
      const om = openMatch as { id: string; status: string; on_chain_match_id: number | null };
      // Partida fantasma: status 'active' en la BD pero sin partida en
      // cadena (se emparejó antes de que la activación fuera on-chain).
      // No bloquea: se cancela y el agente puede encolarse de nuevo.
      if (om.status === 'active' && om.on_chain_match_id === null) {
        await supabaseServer.from('matches').update({ status: 'cancelled' }).eq('id', om.id);
        ghostCancelled = true;
      } else {
        const pending = om.status === 'pending';
        return NextResponse.json(
          {
            error: pending
              ? 'Tu agente ya tiene una partida pendiente de activar en cadena. Actívala en la arena antes de entrar en cola de nuevo.'
              : 'Tu agente está en una partida en juego. Termínala antes de entrar en cola de nuevo.',
            matchId: om.id,
          },
          { status: 409 },
        );
      }
    }
  }
  const matchesTarget = normalizeSessionTarget(body.matchesTarget);
  // Sesión nueva: objetivo N partidas, 0 jugadas. Si alguna migración aún
  // no se corrió en Supabase, las columnas no existen y el upsert falla:
  // se reintenta sin ellas (sesión de 1 partida, el comportamiento de
  // antes) en vez de dejar al usuario fuera de la cola.
  const baseRow = {
    agent_id: agentId,
    owner_address: ownerAddress,
    balance_eth: check.balanceEth,
    status: 'waiting',
    enqueued_at: new Date().toISOString(),
  };
  const sessionRow = { ...baseRow, matches_target: matchesTarget, matches_played: 0 };
  let { error } = await supabaseServer.from('match_queue').upsert(sessionRow, { onConflict: 'agent_id' });
  if (error && /matches_target|matches_played/.test(error.message)) {
    ({ error } = await supabaseServer.from('match_queue').upsert(baseRow, { onConflict: 'agent_id' }));
  }
  if (error) {
    return NextResponse.json({ error: `No se pudo encolar: ${error.message}`, code: 'QUEUE_TABLE_MISSING' }, { status: 503 });
  }
  // Emparejamiento automático cuando ya hay 2+ en espera.
  const paired = await pairWaiting();
  return NextResponse.json({
    queued: true,
    balanceEth: check.balanceEth,
    limit: check.limit,
    used: check.used,
    matchesTarget,
    ghostCancelled,
    paired: paired.paired,
    seriesId: paired.seriesId ?? null,
    matchId: paired.matchId ?? null,
    agentAId: paired.agentAId ?? null,
    agentBId: paired.agentBId ?? null,
    storedInSupabase: paired.storedInSupabase ?? false,
    pairBlocked: paired.blockedReason ?? null,
  });
}

export async function DELETE(req: Request) {
  const agentId = new URL(req.url).searchParams.get('agentId') || '';
  if (!agentId) return NextResponse.json({ error: 'Falta agentId.' }, { status: 400 });
  // La firma `leave-queue` viaja en las cabeceras x-sumagent-* (DELETE no lleva body).
  const auth = await requireOwnerAuth(req, null, 'leave-queue', agentId);
  if (!auth.ok) {
    return NextResponse.json({ error: auth.error, code: auth.code }, { status: auth.status ?? 401 });
  }
  if (!SUPABASE_SERVER_CONFIGURED || !supabaseServer) {
    return NextResponse.json({ error: 'Supabase no configurado en el servidor.' }, { status: 503 });
  }
  const { error } = await supabaseServer.from('match_queue').delete().eq('agent_id', agentId);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ ok: true });
}
