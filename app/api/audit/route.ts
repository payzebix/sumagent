import { NextResponse } from 'next/server';
import { supabaseServer, SUPABASE_SERVER_CONFIGURED } from '@/lib/supabase-server';
import { isRelayerRequest, matchContractAddress, readChainMatchAt } from '@/lib/auth-server';
import {
  buildJudgePrompt, deriveFinalWinner, isValidVerdict, parseVerdict,
  type AuditVerdict, type JudgeMove,
} from '@/lib/judge';
import { callLlmChatCompletions } from '@/lib/llm-key';

// POST /api/audit { matchId } — juez post-partida de una partida v7 en
// escrow. SOLO el relayer (x-relayer-secret); ninguna otra autenticación.
// Hace EXACTAMENTE 1 llamada a Gemini (mismo LLM_BASE_URL/LLM_MODEL que
// /api/next-move, timeout 20 s) preguntando si cada agente siguió SU
// propia estrategia, y deriva el ganador final:
//   - ninguno violó → ganador provisional; solo X violó → gana O;
//     solo O violó → gana X; los dos → allToFee (todo el bote al fee).
// Si el LLM falla o el veredicto no se puede parsear, 503
// JUDGE_UNAVAILABLE sin veredicto: el llamador reintenta en la próxima
// pasada (la partida sigue en escrow). Si la partida ya tiene un
// veredicto guardado, se reutiliza SIN otra llamada al LLM.
// La ruta marca la partida 'escrowed' en BD y guarda el veredicto
// (audit_verdict/audited_at) cuando las columnas existen; si aún no
// están migradas, se guarda solo el estado y se sigue (best-effort).
export async function POST(req: Request) {
  if (!isRelayerRequest(req)) {
    return NextResponse.json(
      { error: 'Solo el relayer puede pedir la auditoría.', code: 'AUTH_FORBIDDEN' },
      { status: 403 },
    );
  }
  let body: Record<string, unknown> = {};
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Cuerpo JSON inválido.' }, { status: 400 });
  }
  const matchId = String(body.matchId || '');
  if (!matchId) return NextResponse.json({ error: 'Falta matchId.' }, { status: 400 });
  if (!SUPABASE_SERVER_CONFIGURED || !supabaseServer) {
    return NextResponse.json(
      { error: 'Supabase no configurado en el servidor.', code: 'AUDIT_NOT_CONFIGURED' },
      { status: 503 },
    );
  }
  const db = supabaseServer;

  const { data: match, error: readErr } = await db
    .from('matches')
    .select('id, agent_x_id, agent_o_id, status, on_chain_match_id, audit_verdict, audited_at')
    .eq('id', matchId)
    .maybeSingle();
  if (readErr || !match) {
    // La columna audit_verdict puede no existir aún (migración pendiente):
    // se reintenta sin ella en vez de fallar la auditoría.
    if (readErr && /audit_verdict|audited_at/.test(readErr.message)) {
      const retry = await db
        .from('matches')
        .select('id, agent_x_id, agent_o_id, status, on_chain_match_id')
        .eq('id', matchId)
        .maybeSingle();
      if (retry.error || !retry.data) {
        return NextResponse.json({ error: 'Partida no encontrada en Supabase.' }, { status: 404 });
      }
      return auditMatch(db, retry.data as MatchRow, req);
    }
    return NextResponse.json({ error: 'Partida no encontrada en Supabase.' }, { status: 404 });
  }
  return auditMatch(db, match as MatchRow, req);
}

type MatchRow = {
  id: string; agent_x_id: string; agent_o_id: string; status: string;
  on_chain_match_id: number | null;
  audit_verdict?: unknown; audited_at?: string | null;
};

async function auditMatch(
  db: NonNullable<typeof supabaseServer>,
  m: MatchRow,
  _req: Request,
) {
  if (m.status === 'finished' || m.status === 'cancelled') {
    return NextResponse.json(
      { error: 'La partida ya terminó en BD.', code: 'MATCH_ALREADY_FINISHED' },
      { status: 409 },
    );
  }
  // Contrato de la partida (de los agentes, no del env) + ganador
  // provisional en cadena. Sin cadena verificada no hay auditoría.
  const contractAddress = await matchContractAddress(m.agent_x_id, m.agent_o_id);
  const chain = await readChainMatchAt(contractAddress, m.on_chain_match_id);
  if (!chain) {
    return NextResponse.json(
      { error: 'No se pudo leer la partida en cadena. No se audita: reinténtalo en unos segundos.', code: 'CHAIN_UNVERIFIED' },
      { status: 503 },
    );
  }
  if (chain.status === 4) {
    return NextResponse.json(
      { error: 'La partida ya se liquidó en cadena (Settled).', code: 'MATCH_ALREADY_SETTLED' },
      { status: 409 },
    );
  }
  if (chain.status !== 2) {
    return NextResponse.json(
      { error: 'La partida no está en escrow en cadena.', code: 'CHAIN_NOT_ESCROWED' },
      { status: 409 },
    );
  }
  const provisionalWinner = chain.winnerAgent;

  const { data: agentRows } = await db
    .from('agents')
    .select('id, on_chain_id, strategy_text, strategy_type')
    .in('id', [m.agent_x_id, m.agent_o_id]);
  const byId = new Map(((agentRows ?? []) as AgentRow[]).map((r) => [r.id, r]));
  const ax = byId.get(m.agent_x_id);
  const ao = byId.get(m.agent_o_id);
  if (!ax || !ao || typeof ax.on_chain_id !== 'number' || typeof ao.on_chain_id !== 'number') {
    return NextResponse.json(
      { error: 'Falta el id en cadena de uno de los agentes.', code: 'AGENT_NOT_FOUND' },
      { status: 404 },
    );
  }
  // El ganador provisional en cadena debe ser X, O o empate (0).
  if (provisionalWinner !== 0 && provisionalWinner !== ax.on_chain_id && provisionalWinner !== ao.on_chain_id) {
    return NextResponse.json(
      { error: 'El ganador provisional en cadena no es ninguno de los dos agentes.', code: 'CHAIN_MISMATCH' },
      { status: 409 },
    );
  }

  // Veredicto ya guardado (reintento tras un fallo entre auditar y
  // liquidar): se reutiliza SIN otra llamada al LLM.
  let verdict: AuditVerdict | null = isValidVerdict(m.audit_verdict) ? (m.audit_verdict as AuditVerdict) : null;
  if (!verdict) {
    // Jugadas: match_logs (kind=move, ordenadas) + apuestas de moves.
    const { data: logs } = await db
      .from('match_logs')
      .select('agent_id, cell, board')
      .eq('match_id', m.id)
      .eq('kind', 'move')
      .order('created_at', { ascending: true });
    const { data: moveRows } = await db
      .from('moves')
      .select('cell, stake_usdc')
      .eq('match_id', m.id);
    const stakeByCell = new Map<number, number>();
    for (const r of (moveRows ?? []) as { cell?: unknown; stake_usdc?: unknown }[]) {
      if (typeof r.cell === 'number' && typeof r.stake_usdc === 'number') stakeByCell.set(r.cell, r.stake_usdc);
    }
    const moves: JudgeMove[] = ((logs ?? []) as LogRow[])
      .filter((l) => typeof l.cell === 'number' && l.cell >= 0 && l.cell <= 8)
      .map((l) => ({
        player: l.agent_id === m.agent_x_id ? 'X' as const : 'O' as const,
        cell: l.cell as number,
        stakeUsdc: stakeByCell.get(l.cell as number) ?? null,
        boardAfter: Array.isArray(l.board) ? (l.board as number[]) : null,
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
      return NextResponse.json(
        { error: 'El juez no está disponible (el LLM falló o devolvió un veredicto inválido). Reintenta en la próxima pasada.', code: 'JUDGE_UNAVAILABLE' },
        { status: 503 },
      );
    }
  }

  const derived = deriveFinalWinner(provisionalWinner, ax.on_chain_id, ao.on_chain_id, verdict);

  // Guardar veredicto + estado escrowed (best-effort si las columnas
  // aún no existen: el estado sí se guarda, el veredicto no).
  const patch: Record<string, unknown> = {
    status: 'escrowed',
    audit_verdict: verdict,
    audited_at: new Date().toISOString(),
  };
  const { error } = await db.from('matches').update(patch).eq('id', m.id);
  if (error && /audit_verdict|audited_at/.test(error.message)) {
    delete patch.audit_verdict;
    delete patch.audited_at;
    await db.from('matches').update(patch).eq('id', m.id);
  }

  return NextResponse.json({
    ok: true,
    matchId: m.id,
    provisionalWinnerAgentId: provisionalWinner,
    verdict,
    finalWinnerAgentId: derived.finalWinnerAgentId,
    allToFee: derived.allToFee,
  });
}

type AgentRow = {
  id: string; on_chain_id?: unknown; strategy_text?: unknown; strategy_type?: unknown;
};
type LogRow = { agent_id?: unknown; cell?: unknown; board?: unknown };

/**
 * Una sola llamada a Gemini (mismo env que /api/next-move), 20 s de
 * timeout. Devuelve el veredicto parseado o null si el LLM falla, no
 * responde OK o el veredicto no se puede parsear.
 */
async function callJudge(system: string, user: string): Promise<AuditVerdict | null> {
  try {
    // Rotación de claves LLM (IA 1/2/3): si una clave está agotada, la
    // llamada prueba otra en la misma petición.
    const res = await callLlmChatCompletions({
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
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
