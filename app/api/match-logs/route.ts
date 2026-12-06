import { NextResponse } from 'next/server';
import { supabaseServer, SUPABASE_SERVER_CONFIGURED } from '@/lib/supabase-server';
import { authPayloadFromRequest, verifyAuthPayload } from '@/lib/auth';
import { agentOwnerAddress, isRelayerRequest } from '@/lib/auth-server';

// GET /api/match-logs?seriesId=… o ?matchId=… → logs ordenados (los más
// antiguos primero). La arena lo sondea cada 3 s para el panel "En vivo".
// POST /api/match-logs { matchId, seriesId, agentId?, kind, cell?, board?,
//   detail?, player?, stakeUsdc?, auth } → inserta el log; si es una jugada
//   (kind=move) también registra la jugada en la tabla `moves` con su
//   apuesta USDC (stakeUsdc) y actualiza el bote (pot_usdc) y el saldo de
//   esa partida (usdc_balance_x/o) en la fila `matches`.
// AUTH (B-01/B-10): firma EIP-191 `match-write` (scope = matchId) de un
// participante (dueño de X o de O), o secreto del relayer
// (`x-relayer-secret`, que es quien escribe los logs del auto-juego). Con
// kind=move, el agentId del log debe ser el del firmante. Se validan board
// (9 celdas 0/1/2) y cell (0-8).
const KINDS = new Set(['game_start', 'move', 'win', 'draw', 'timeout', 'game_end']);

export async function GET(req: Request) {
  const params = new URL(req.url).searchParams;
  const seriesId = params.get('seriesId') || '';
  const matchId = params.get('matchId') || '';
  if (!seriesId && !matchId) {
    return NextResponse.json({ error: 'Falta seriesId o matchId.' }, { status: 400 });
  }
  if (!SUPABASE_SERVER_CONFIGURED || !supabaseServer) {
    return NextResponse.json({ logs: [] });
  }
  let query = supabaseServer.from('match_logs').select('*').order('created_at', { ascending: true }).limit(200);
  if (seriesId) query = query.eq('series_id', seriesId);
  if (matchId) query = query.eq('match_id', matchId);
  const { data, error } = await query;
  if (error) return NextResponse.json({ logs: [] });
  // La apuesta USDC de cada jugada vive en `moves.stake_usdc` (el POST la
  // guarda ahí, no en match_logs): se adjunta a los logs de tipo move.
  // Clave match_id:cell — una celda solo se juega una vez por partida.
  // Si la lectura de moves falla, los logs salen como antes, sin apuestas.
  const stakeByMove = new Map<string, number>();
  try {
    const matchIds = [...new Set((data ?? []).map((r) => String(r.match_id)))];
    if (matchIds.length > 0) {
      const { data: moves } = await supabaseServer
        .from('moves')
        .select('match_id, cell, stake_usdc')
        .in('match_id', matchIds);
      for (const mv of moves ?? []) {
        const row = mv as { match_id?: unknown; cell?: unknown; stake_usdc?: unknown };
        if (typeof row.cell === 'number' && typeof row.stake_usdc === 'number') {
          stakeByMove.set(`${String(row.match_id)}:${row.cell}`, row.stake_usdc);
        }
      }
    }
  } catch {
    // Sin apuestas: los logs salen como antes.
  }
  // La tabla usa snake_case; la app usa camelCase. Sin este mapeo,
  // `createdAt` llegaba como undefined y la hora se veía como
  // "Invalid Date" en los logs (arena e historial).
  return NextResponse.json({
    logs: (data ?? []).map((row: Record<string, unknown>) => ({
      id: row.id,
      matchId: row.match_id,
      seriesId: row.series_id,
      agentId: row.agent_id ?? undefined,
      kind: row.kind,
      cell: row.cell ?? null,
      board: row.board ?? null,
      detail: row.detail ?? undefined,
      createdAt: row.created_at,
      stakeUsdc:
        row.kind === 'move' && typeof row.cell === 'number'
          ? stakeByMove.get(`${String(row.match_id)}:${row.cell}`) ?? null
          : undefined,
    })),
  });
}

export async function POST(req: Request) {
  let body: Record<string, unknown> = {};
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Cuerpo JSON inválido.' }, { status: 400 });
  }
  const matchId = String(body.matchId || '');
  const seriesId = String(body.seriesId || '');
  const kind = String(body.kind || '');
  if (!matchId || !seriesId || !KINDS.has(kind)) {
    return NextResponse.json({ error: 'Faltan matchId, seriesId o kind válido.' }, { status: 400 });
  }
  // Sin secreto del relayer ni firma, 401 antes de tocar la BD.
  if (!isRelayerRequest(req) && !authPayloadFromRequest(req, body)) {
    return NextResponse.json(
      { error: 'Falta la firma de propiedad (auth). Firma con tu wallet para registrar el log.', code: 'AUTH_REQUIRED' },
      { status: 401 },
    );
  }
  if (!SUPABASE_SERVER_CONFIGURED || !supabaseServer) {
    return NextResponse.json({ error: 'Supabase no configurado en el servidor.', code: 'LOGS_NOT_CONFIGURED' }, { status: 503 });
  }
  const agentId = body.agentId ? String(body.agentId) : null;
  const cell = typeof body.cell === 'number' ? body.cell : null;
  const board = Array.isArray(body.board) ? (body.board as number[]) : null;
  const detail = body.detail ? String(body.detail).slice(0, 500) : null;
  // Validación de tablero/celda (B-10): 9 celdas 0/1/2, celda 0-8.
  if (board !== null && (board.length !== 9 || board.some((v) => ![0, 1, 2].includes(v)))) {
    return NextResponse.json({ error: 'board inválido: 9 celdas con valores 0, 1 o 2.' }, { status: 400 });
  }
  if (cell !== null && (!Number.isInteger(cell) || cell < 0 || cell > 8)) {
    return NextResponse.json({ error: 'cell inválida: entero 0-8.' }, { status: 400 });
  }
  // La partida debe existir en BD (si es una demo local, no hay fila y el
  // log no se puede atribuir a ningún participante: se rechaza; el cliente
  // lo trata como informativo y sigue jugando en cadena).
  const { data: matchRow } = await supabaseServer
    .from('matches')
    .select('agent_x_id, agent_o_id')
    .eq('id', matchId)
    .maybeSingle();
  if (!matchRow) {
    return NextResponse.json({ error: 'Partida no encontrada en Supabase.', code: 'MATCH_NOT_FOUND' }, { status: 404 });
  }
  // Saldo USDC de esta partida (migración por jugada; si aún no está
  // corrida, las columnas no existen y se juega sin apuestas USDC).
  type UsdcMatchRow = { usdc_balance_x?: unknown; usdc_balance_o?: unknown; pot_usdc?: unknown };
  let usdcRow: UsdcMatchRow | null = null;
  try {
    const { data } = await supabaseServer
      .from('matches')
      .select('usdc_balance_x, usdc_balance_o, pot_usdc')
      .eq('id', matchId)
      .maybeSingle();
    usdcRow = (data as UsdcMatchRow | null) ?? null;
  } catch {
    usdcRow = null;
  }
  const numOrNull = (v: unknown): number | null => (typeof v === 'number' ? v : null);
  const participants = [
    (matchRow as { agent_x_id: string }).agent_x_id,
    (matchRow as { agent_o_id: string }).agent_o_id,
  ];
  if (agentId !== null && !participants.includes(agentId)) {
    return NextResponse.json({ error: 'agentId no es participante de esta partida.' }, { status: 400 });
  }
  // --- Autenticación: secreto del relayer o firma de un participante ---
  if (!isRelayerRequest(req)) {
    const payload = authPayloadFromRequest(req, body);
    if (!payload) {
      return NextResponse.json(
        { error: 'Falta la firma de propiedad (auth). Firma con tu wallet para registrar el log.', code: 'AUTH_REQUIRED' },
        { status: 401 },
      );
    }
    const signerAgentId = payload.agentId;
    if (!participants.includes(signerAgentId)) {
      return NextResponse.json(
        { error: 'La firma no es de un participante de esta partida.', code: 'AUTH_FORBIDDEN' },
        { status: 403 },
      );
    }
    const recovered = verifyAuthPayload(payload, 'match-write', signerAgentId, matchId);
    if (!recovered) {
      return NextResponse.json(
        { error: 'Firma inválida o expirada. Vuelve a firmar con tu wallet.', code: 'AUTH_REQUIRED' },
        { status: 401 },
      );
    }
    const owner = await agentOwnerAddress(signerAgentId);
    if (owner === null || owner !== recovered.toLowerCase()) {
      return NextResponse.json(
        { error: 'La firma no es del dueño del agente participante.', code: 'AUTH_FORBIDDEN' },
        { status: 403 },
      );
    }
    // Una jugada la registra quien la hizo: el agentId del log es el firmante.
    if (kind === 'move' && agentId !== signerAgentId) {
      return NextResponse.json(
        { error: 'Una jugada (kind=move) debe registrarla el agente que la hizo.', code: 'AUTH_FORBIDDEN' },
        { status: 403 },
      );
    }
  }
  const { data, error } = await supabaseServer
    .from('match_logs')
    .insert({ match_id: matchId, series_id: seriesId, agent_id: agentId, kind, cell, board, detail })
    .select('id')
    .single();
  if (error) {
    return NextResponse.json({ error: `No se pudo guardar el log: ${error.message}`, code: 'LOGS_TABLE_MISSING' }, { status: 503 });
  }
  // Jugada: también a la tabla moves (si la partida existe en Supabase),
  // con su apuesta USDC por jugada. El jugador se deriva del agente si no
  // se pasa (X = agente X, O = agente O). La apuesta se valida contra el
  // saldo de la partida: no se puede apostar más de lo que queda.
  if (kind === 'move' && agentId && cell !== null) {
    const player = typeof body.player === 'number'
      ? body.player
      : agentId === (matchRow as { agent_x_id: string }).agent_x_id ? 1 : 2;
    const stake = typeof body.stakeUsdc === 'number' ? Math.floor(body.stakeUsdc) : null;
    if (stake !== null) {
      const isX = agentId === (matchRow as { agent_x_id: string }).agent_x_id;
      const bal = usdcRow ? numOrNull(isX ? usdcRow.usdc_balance_x : usdcRow.usdc_balance_o) : null;
      const remaining = bal !== null ? bal : usdcRow ? 100 : null;
      if (stake < 1 || (remaining !== null && stake > remaining)) {
        return NextResponse.json(
          { error: `Apuesta USDC inválida: ${stake} (saldo ${remaining ?? '?'})`, code: 'INVALID_STAKE' },
          { status: 400 },
        );
      }
      const { error: moveErr } = await supabaseServer.from('moves').insert({
        match_id: matchId, agent_id: agentId, cell, player, stake_usdc: stake,
      });
      if (moveErr && /stake_usdc/.test(moveErr.message)) {
        await supabaseServer.from('moves').insert({
          match_id: matchId, agent_id: agentId, cell, player,
        });
      }
      // Bote y saldo de la partida (best-effort; si la migración aún no
      // está corrida, las columnas no existen y se ignora).
      if (usdcRow) {
        const pot0 = numOrNull(usdcRow.pot_usdc);
        const pot = (pot0 !== null ? pot0 : 0) + stake;
        const patch: Record<string, unknown> = { pot_usdc: pot };
        const cur = numOrNull(isX ? usdcRow.usdc_balance_x : usdcRow.usdc_balance_o);
        if (isX) patch.usdc_balance_x = Math.max(0, (cur !== null ? cur : 100) - stake);
        else patch.usdc_balance_o = Math.max(0, (cur !== null ? cur : 100) - stake);
        const { error } = await supabaseServer.from('matches').update(patch).eq('id', matchId);
        if (error) {
          // Columnas no migradas: el bote se calcula desde moves al liquidar.
        }
      }
    } else {
      await supabaseServer.from('moves').insert({
        match_id: matchId, agent_id: agentId, cell, player,
      });
    }
  }
  return NextResponse.json({ ok: true, id: data?.id ?? null });
}
