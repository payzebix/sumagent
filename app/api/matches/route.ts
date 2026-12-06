import { NextResponse } from 'next/server';
import { supabaseServer, SUPABASE_SERVER_CONFIGURED } from '@/lib/supabase-server';
import { pairWaiting, requeueAfterFinish, settleUsdcMatch } from '@/lib/queue-server';
import { authPayloadFromRequest, verifyAuthPayload } from '@/lib/auth';
import { CONTRACT_ADDRESS } from '@/lib/constants';
import { isEscrowContract } from '@/lib/contract';
import {
  agentOwnerAddress, agentRow, isRelayerRequest,
  readChainMatch, readChainMatchAt, readSettledMatch, readSettledMatchByTxHash,
} from '@/lib/auth-server';

// POST /api/matches { match, auth } — registra una partida en Supabase
// (p. ej. tras crear el encuentro on-chain). Escritura con service-role.
// AUTH (B-01, añadido por el coordinador tras la auditoría): también el
// POST exige firma `match-write` (scope = matchId) de un participante
// (dueño del agente X o del agente O). Sin ella no se registra nada.
// USDC por jugada: la partida empieza con 100 USDC por agente (DEFAULT en
// la migración) y el bote se acumula con cada jugada registrada en moves.
// PATCH /api/matches { matchId, status?, winnerId?, draw?, board?, turn?, moves?, auth }
//   — actualiza la partida al terminar (o su tablero en vivo) y suma la
//   victoria/derrota/empate a los contadores de ambos agentes, además de
//   cerrar la fila del encuentro (series) con su ganador. Así /historial
//   muestra siempre el resultado REAL y no un estado pendiente viejo.
//
// AUTH (B-01/B-02): el PATCH exige una de estas dos vías:
//   (a) Firma EIP-191 `match-write` (scope = matchId) de un participante
//       (dueño del agente X o del agente O, verificado contra agents en BD).
//       Con status 'finished' ADEMÁS se verifica en cadena con
//       getMatch(on_chain_match_id): status Finished y ganador/empate
//       coherentes con el body. Sin verificación en cadena no se liquida
//       (fail-closed; si el RPC no responde, 503 CHAIN_UNVERIFIED).
//   (b) Secreto del relayer (`x-relayer-secret`): SOLO para las
//       transiciones que hace el relayer — status active/finished/cancelled.
//       El relayer ya verificó el estado en cadena antes de llamar.
//   B-11: con status 'finished', winnerId debe ser agent_x_id o agent_o_id,
//   o draw === true; si no, se rechaza SIN liquidar ni contar nada.
//   Con auditAllToFee === true (auditoría v7/v8/v9, los dos violaron) no hay
//   winnerId ni draw: el bote entero va al fee, ningún contador cambia y
//   el encuentro se cierra con winner_id NULL.
//   La transición a finished/cancelled es condicional (solo desde
//   pending/active, o escrowed/usdc_finished en v7/v8/v9 tras liquidar en
//   cadena): un segundo PATCH finished no vuelve a contar ni a
//   liquidar (B-06 parcial); si el resultado coincide con el registrado,
//   devuelve ok con alreadyFinished (idempotente: el fin por timeout en
//   cadena tras un fin por USDC no es un error).
//   ESTADOS v7/v8/v9 (además de pending/active/finished/cancelled):
//   - 'escrowed': la partida está Escrowed en cadena (v7/v8/v9), auditoría
//     pendiente. La pone /api/audit; el relayer la liquida (settleMatch)
//     y luego PATCH finished (transición escrowed→finished, verificada:
//     cadena Settled + ganador final coherente con el evento MatchSettled).
//   - 'usdc_finished': fin por USDC en v7/v8/v9 (DB decidida, en cadena sigue
//     Active). NO liquida USDC, NO suma contadores, NO reencola: el ETH se
//     libera con el timeout (claim_usdc_timeouts_v7/v8/v9), luego escrow →
//     auditoría → settle → PATCH finished. Un PATCH finished sobre una
//     'usdc_finished' solo vale por la vía del relayer tras el settle.
//   Fin por USDC (body.usdcOut === true): el agente en turno no tiene
//   saldo para su jugada (saldo 0 en esta partida) y la partida termina
//   ahí: gana quien tenga más USDC (empate si es igual). La partida sigue
//   ACTIVA en cadena (el contrato solo la cierra por jugada o por timeout):
//   el ETH se libera cuando el rival reclama el timeout (10 min, en la
//   arena). Se verifica en BD + cadena (turno en cadena y saldos en BD),
//   no en la palabra del llamador; sin verificación, 409.

function notConfigured() {
  return NextResponse.json(
    { error: 'Supabase no configurado en el servidor.', code: 'MATCHES_NOT_CONFIGURED' },
    { status: 503 },
  );
}

export async function POST(req: Request) {
  if (!SUPABASE_SERVER_CONFIGURED || !supabaseServer) return notConfigured();
  let match: Record<string, unknown> = {};
  let body: Record<string, unknown> = {};
  try {
    body = await req.json();
    match = (body?.match || {}) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: 'Cuerpo JSON inválido.' }, { status: 400 });
  }
  if (!match.id || !match.agentXId || !match.agentOId) {
    return NextResponse.json({ error: 'Faltan id, agentXId o agentOId de la partida.' }, { status: 400 });
  }
  const matchId = String(match.id);
  const agentXId = String(match.agentXId);
  const agentOId = String(match.agentOId);
  // Sin firma de participante, 401 antes de tocar la BD (el secreto del
  // relayer NO vale aquí: el relayer no registra partidas, solo las
  // actualiza por PATCH).
  const payload = authPayloadFromRequest(req, body);
  if (!payload) {
    return NextResponse.json(
      { error: 'Falta la firma de propiedad (auth). Firma con tu wallet para registrar la partida.', code: 'AUTH_REQUIRED' },
      { status: 401 },
    );
  }
  const signerAgentId = payload.agentId;
  if (signerAgentId !== agentXId && signerAgentId !== agentOId) {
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
  const seriesId = String(match.seriesId || match.id);
  // El encuentro (fila en series) debe existir antes que la partida (FK).
  await supabaseServer.from('series').upsert(
    {
      id: seriesId,
      agent_a_id: String(match.agentXId),
      agent_b_id: String(match.agentOId),
      wins_a: 0, wins_b: 0, games_played: 0, status: 'active',
    },
    { onConflict: 'id' },
  );
  // USDC por jugada: la partida empieza con 100 USDC por agente
  // (usdc_balance_x/o con DEFAULT 100) y el bote se acumula con cada
  // jugada registrada en moves. No hay apuesta por partida.
  const { error } = await supabaseServer.from('matches').upsert(
    {
      id: matchId,
      series_id: seriesId,
      agent_x_id: agentXId,
      agent_o_id: agentOId,
      board: [0, 0, 0, 0, 0, 0, 0, 0, 0],
      turn: 1,
      moves: 0,
      status: String(match.status || 'active'),
      pot_eth: 0.02,
    },
    { onConflict: 'id' },
  );
  if (error) {
    return NextResponse.json({ error: `No se pudo registrar la partida: ${error.message}` }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}

export async function PATCH(req: Request) {
  let body: Record<string, unknown> = {};
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Cuerpo JSON inválido.' }, { status: 400 });
  }
  const matchId = String(body.matchId || '');
  if (!matchId) return NextResponse.json({ error: 'Falta matchId.' }, { status: 400 });
  // Sin secreto del relayer ni firma, 401 antes de tocar la BD.
  const relayerEarly = isRelayerRequest(req);
  if (!relayerEarly && !authPayloadFromRequest(req, body)) {
    return NextResponse.json(
      { error: 'Falta la firma de propiedad (auth). Firma con tu wallet para actualizar la partida.', code: 'AUTH_REQUIRED' },
      { status: 401 },
    );
  }
  if (!SUPABASE_SERVER_CONFIGURED || !supabaseServer) return notConfigured();
  const db = supabaseServer;

  const { data: match, error: readErr } = await db
    .from('matches')
    .select('id, series_id, agent_x_id, agent_o_id, status, winner_id, draw, on_chain_match_id')
    .eq('id', matchId)
    .maybeSingle();
  if (readErr || !match) {
    return NextResponse.json({ error: 'Partida no encontrada en Supabase.' }, { status: 404 });
  }
  const m = match as {
    id: string; series_id: string; agent_x_id: string; agent_o_id: string;
    status: string; winner_id: string | null; draw: boolean | null;
    on_chain_match_id: number | null;
  };

  const newStatus = typeof body.status === 'string' ? body.status : null;
  const isTerminal = newStatus === 'finished' || newStatus === 'cancelled';
  const relayer = isRelayerRequest(req);

  // --- Autenticación: relayer (solo active/finished/cancelled) o firma de participante ---
  if (relayer) {
    if (!newStatus || !['active', 'finished', 'cancelled'].includes(newStatus)) {
      return NextResponse.json(
        { error: 'El secreto del relayer solo permite las transiciones active/finished/cancelled.', code: 'AUTH_FORBIDDEN' },
        { status: 403 },
      );
    }
  } else {
    const payload = authPayloadFromRequest(req, body);
    if (!payload) {
      return NextResponse.json(
        { error: 'Falta la firma de propiedad (auth). Firma con tu wallet para actualizar la partida.', code: 'AUTH_REQUIRED' },
        { status: 401 },
      );
    }
    const signerAgentId = payload.agentId;
    if (signerAgentId !== m.agent_x_id && signerAgentId !== m.agent_o_id) {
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
  }

  // --- Contrato de la partida (v6/v7) ---
  // Se resuelve desde agents.contract_address de AMBOS agentes, nunca del
  // env: el env apunta al contrato actual (v7 tras el despliegue). Si los
  // dos difieren, la partida no se puede verificar (fail-closed); si falta
  // en alguno (agente legado), se usa el contrato del env como antes.
  let contractAddress: string | null = null;
  let contractMismatch = false;
  {
    const { data: agentContracts } = await db
      .from('agents')
      .select('id, contract_address')
      .in('id', [m.agent_x_id, m.agent_o_id]);
    const byId = new Map(
      ((agentContracts ?? []) as { id: string; contract_address?: unknown }[]).map((r) => [r.id, r.contract_address]),
    );
    const cx = byId.get(m.agent_x_id);
    const co = byId.get(m.agent_o_id);
    const sx = typeof cx === 'string' && cx.trim() ? cx.trim().toLowerCase() : null;
    const so = typeof co === 'string' && co.trim() ? co.trim().toLowerCase() : null;
    if (sx && so && sx !== so) contractMismatch = true;
    contractAddress = sx || so || null;
  }
  const chainAddress = contractAddress || CONTRACT_ADDRESS;
  // Contratos con escrow + auditoría (v7/v8/v9): el fin por USDC pasa
  // por 'usdc_finished' y el fin normal se verifica contra Settled +
  // evento MatchSettled. v6 paga inmediato (status 2 = Finished).
  if (contractMismatch && (newStatus === 'finished' || body.usdcOut === true)) {
    return NextResponse.json(
      { error: 'Los dos agentes de la partida están en contratos distintos: no se puede verificar en cadena.', code: 'CONTRACT_MISMATCH' },
      { status: 409 },
    );
  }
  // Una partida 'usdc_finished' (v7/v8/v9, fin por USDC pendiente de timeout)
  // solo se cierra por la vía del relayer tras liquidar en cadena
  // (auditoría + settle): un PATCH finished directo no vale.
  if (m.status === 'usdc_finished' && newStatus === 'finished' && !relayer) {
    return NextResponse.json(
      { error: 'La partida terminó por USDC y está pendiente de liquidación en cadena: solo el relayer la cierra tras la auditoría.', code: 'USDC_FINISHED_NOT_SETTLED' },
      { status: 409 },
    );
  }

  // --- B-11: ganador válido o empate, antes de tocar nada ---
  const winnerId = typeof body.winnerId === 'string' ? body.winnerId : null;
  const isDraw = body.draw === true;
  const auditAllToFee = body.auditAllToFee === true;
  if (newStatus === 'finished') {
    if (auditAllToFee) {
      // Doble violación (auditoría v7/v8/v9): sin ganador y sin empate; el
      // bote entero va al fee y ningún contador cambia. Solo tiene sentido
      // en contratos con escrow + auditoría (v7, v8 y v9, mismo mecanismo).
      if (!isEscrowContract(chainAddress)) {
        return NextResponse.json({ error: 'auditAllToFee solo existe en partidas v7/v8/v9.', code: 'INVALID_WINNER' }, { status: 400 });
      }
      if (isDraw || winnerId) {
        return NextResponse.json({ error: 'auditAllToFee: sin winnerId y sin draw (el bote va entero al fee).', code: 'INVALID_WINNER' }, { status: 400 });
      }
    } else {
      if (isDraw && winnerId) {
        return NextResponse.json({ error: 'Empate con winnerId: elige empate o ganador, no ambos.' }, { status: 400 });
      }
      if (!isDraw && (!winnerId || (winnerId !== m.agent_x_id && winnerId !== m.agent_o_id))) {
        return NextResponse.json(
          { error: 'winnerId debe ser agent_x_id o agent_o_id, o draw debe ser true. Sin ganador válido no se liquida.', code: 'INVALID_WINNER' },
          { status: 400 },
        );
      }
    }
  }

  // --- Fin por USDC (usdcOut): verificación en BD + cadena, para ambas
  // vías (relayer y firma de dueño). El jugador en turno en cadena no
  // tiene saldo para su jugada (saldo 0 en esta partida); el ganador es
  // quien tenga más USDC restante (empate si es igual). Sin saldos
  // registrados (migración pendiente) o con el jugador en turno con saldo,
  // se rechaza sin liquidar.
  const usdcOut = body.usdcOut === true;
  if (newStatus === 'finished' && usdcOut) {
    const chain = await readChainMatchAt(chainAddress, m.on_chain_match_id);
    if (!chain || chain.status !== 1) {
      return NextResponse.json(
        { error: 'Fin por USDC: la partida no está activa en cadena.', code: 'CHAIN_NOT_ACTIVE' },
        { status: 409 },
      );
    }
    const { data: usdcRow } = await db
      .from('matches')
      .select('usdc_balance_x, usdc_balance_o')
      .eq('id', matchId)
      .maybeSingle();
    const bx = typeof (usdcRow as { usdc_balance_x?: number } | null)?.usdc_balance_x === 'number'
      ? (usdcRow as { usdc_balance_x: number }).usdc_balance_x
      : null;
    const bo = typeof (usdcRow as { usdc_balance_o?: number } | null)?.usdc_balance_o === 'number'
      ? (usdcRow as { usdc_balance_o: number }).usdc_balance_o
      : null;
    if (bx === null || bo === null) {
      return NextResponse.json(
        { error: 'Fin por USDC: sin saldos USDC registrados en esta partida.', code: 'USDC_UNVERIFIED' },
        { status: 409 },
      );
    }
    const moverIsX = chain.turn === 1;
    const moverBalance = moverIsX ? bx : bo;
    const rivalBalance = moverIsX ? bo : bx;
    if (moverBalance >= 1) {
      return NextResponse.json(
        { error: 'Fin por USDC: el jugador en turno sí tiene saldo para jugar.', code: 'USDC_NOT_OUT' },
        { status: 409 },
      );
    }
    const expectedWinner = rivalBalance > moverBalance
      ? moverIsX ? m.agent_o_id : m.agent_x_id
      : null;
    if (isDraw) {
      if (rivalBalance !== moverBalance) {
        return NextResponse.json(
          { error: 'Fin por USDC: empate con saldos distintos.', code: 'USDC_MISMATCH' },
          { status: 409 },
        );
      }
    } else if (winnerId !== expectedWinner) {
      return NextResponse.json(
        { error: 'Fin por USDC: el ganador no es quien tiene más USDC restante.', code: 'USDC_MISMATCH' },
        { status: 409 },
      );
    }
    // v7/v8/v9: el fin por USDC NO liquida nada todavía. La partida queda
    // 'usdc_finished' (DB decidida, en cadena sigue Active): el ETH se
    // libera cuando se reclame el timeout (script claim_usdc_timeouts_v7/
    // _v8/_v9), luego pasa a escrow, se audita y se liquida. No se toca
    // el bote USDC, no se suman contadores y no se reencola a nadie: todo
    // eso ocurre en el PATCH finished tras el settle. El ganador decidido
    // por USDC queda en usdc_winner_id para que el flujo de auditoría
    // lo pueda leer después (si la columna aún no existe, se ignora).
    // OJO: antes este bloque era `if (isV7)` (solo v7): las partidas v8
    // terminadas por USDC se marcaban 'finished' directo en BD con la
    // partida aún Active en cadena (26 partidas, 0.052 ETH bloqueados,
    // ver scripts/check-usdc-stuck-v8.mjs). El gate es por escrow, no por v7.
    if (isEscrowContract(chainAddress)) {
      if (m.status === 'usdc_finished') {
        return NextResponse.json({ ok: true, alreadyFinished: true, usdcFinished: true });
      }
      const patch7: Record<string, unknown> = {
        status: 'usdc_finished',
        winner_id: expectedWinner,
        draw: isDraw,
        usdc_winner_id: expectedWinner,
      };
      if (Array.isArray(body.board)) patch7.board = body.board;
      if (typeof body.moves === 'number') patch7.moves = body.moves;
      const { data: done7, error: err7 } = await db
        .from('matches')
        .update(patch7)
        .eq('id', matchId)
        .in('status', ['active'])
        .select('id');
      if (err7 && /usdc_winner_id/.test(err7.message)) {
        delete patch7.usdc_winner_id;
        const retry7 = await db
          .from('matches')
          .update(patch7)
          .eq('id', matchId)
          .in('status', ['active'])
          .select('id');
        if (retry7.error) {
          return NextResponse.json({ error: `No se pudo marcar usdc_finished: ${retry7.error.message}` }, { status: 500 });
        }
        if ((retry7.data?.length ?? 0) === 0) {
          return NextResponse.json({ error: 'La partida ya cambió de estado (otra llamada la cerró antes).', code: 'ALREADY_FINISHED' }, { status: 409 });
        }
      } else if (err7) {
        return NextResponse.json({ error: `No se pudo marcar usdc_finished: ${err7.message}` }, { status: 500 });
      } else if ((done7?.length ?? 0) === 0) {
        return NextResponse.json({ error: 'La partida ya cambió de estado (otra llamada la cerró antes).', code: 'ALREADY_FINISHED' }, { status: 409 });
      }
      return NextResponse.json({ ok: true, usdcFinished: true });
    }
  }

  // --- Fin de partida: verificación en cadena ---
  // v7/v8/v9 (relayer Y firma de dueño): la partida debe estar Settled
  // (4) en SU contrato y el ganador final debe ser coherente con el body.
  // OJO: getMatch.winnerAgent sigue siendo el ganador PROVISIONAL tras el
  // settle (_settle no lo toca), así que solo prueba el caso sin anulación;
  // una anulación por auditoría solo se prueba con el evento MatchSettled,
  // que es la única fuente del ganador final y de allToFee. La prueba se
  // lee primero del receipt de la tx de settle (body.settleTxHash, vía
  // del relayer) y, si no hay hash, del escaneo acotado del evento.
  // v6 (solo firma de dueño; el relayer ya verificó antes de llamar): la
  // partida debe estar Finished (2) con ganador/empate coherentes.
  // El fin por USDC ya se verificó arriba (la partida sigue activa en
  // cadena: el ETH se libera con el timeout).
  if (newStatus === 'finished' && !usdcOut) {
    if (isEscrowContract(chainAddress)) {
      const chain = await readChainMatchAt(chainAddress, m.on_chain_match_id);
      if (!chain) {
        return NextResponse.json(
          { error: 'No se pudo verificar el fin de la partida en cadena (sin on_chain_match_id o el RPC no respondió). No se liquida: reinténtalo en unos segundos.', code: 'CHAIN_UNVERIFIED' },
          { status: 503 },
        );
      }
      if (chain.status !== 4) {
        return NextResponse.json(
          { error: 'La partida no se liquidó en cadena (status distinto de Settled).', code: 'CHAIN_NOT_FINISHED' },
          { status: 409 },
        );
      }
      // La cadena se leyó: hay on_chain_match_id válido.
      const onChainId = m.on_chain_match_id as number;
      // Prueba del settle: primero el receipt de la tx que aporta el
      // llamador (settleTxHash, vía del relayer: no escanea logs), y si
      // no hay hash o no se puede leer el receipt, el escaneo acotado
      // del evento MatchSettled. Ambas fuentes están ligadas a esta
      // partida (matchId), así que el fallback no debilita la prueba.
      const settledProof = async () => {
        if (typeof body.settleTxHash === 'string' && body.settleTxHash) {
          const byTx = await readSettledMatchByTxHash(chainAddress, body.settleTxHash, onChainId);
          if (byTx) return byTx;
        }
        return readSettledMatch(chainAddress, onChainId);
      };
      if (auditAllToFee) {
        const settled = await settledProof();
        if (!settled) {
          return NextResponse.json(
            { error: 'No se pudo verificar el evento MatchSettled en cadena. No se liquida: reinténtalo en unos segundos.', code: 'CHAIN_UNVERIFIED' },
            { status: 503 },
          );
        }
        if (!settled.allToFee) {
          return NextResponse.json(
            { error: 'El evento MatchSettled no marca allToFee para esta partida.', code: 'CHAIN_MISMATCH' },
            { status: 409 },
          );
        }
      } else if (isDraw) {
        // Un empate final solo existe si el provisional era empate (la
        // auditoría nunca convierte una victoria en empate).
        if (chain.winnerAgent !== 0) {
          return NextResponse.json(
            { error: 'El empate del body no coincide con el ganador en cadena.', code: 'CHAIN_MISMATCH' },
            { status: 409 },
          );
        }
      } else if (winnerId) {
        const winnerRow = await agentRow(winnerId);
        if (!winnerRow || winnerRow.on_chain_id === null) {
          return NextResponse.json(
            { error: 'El ganador del body no tiene id en cadena.', code: 'CHAIN_MISMATCH' },
            { status: 409 },
          );
        }
        if (winnerRow.on_chain_id !== chain.winnerAgent) {
          // Posible anulación por auditoría: solo el evento lo prueba.
          const settled = await settledProof();
          if (!settled) {
            return NextResponse.json(
              { error: 'El ganador del body no coincide con el provisional en cadena y no se pudo verificar el evento MatchSettled. No se liquida: reinténtalo en unos segundos.', code: 'CHAIN_UNVERIFIED' },
              { status: 503 },
            );
          }
          if (settled.allToFee || settled.finalWinnerAgentId !== winnerRow.on_chain_id) {
            return NextResponse.json(
              { error: 'El ganador del body no coincide con el ganador final en cadena.', code: 'CHAIN_MISMATCH' },
              { status: 409 },
            );
          }
        }
      }
    } else if (!relayer) {
      // Fin v6 por firma de dueño: se verifica en EL CONTRATO de la
      // partida (chainAddress, resuelto arriba desde los agentes), no en
      // el configurado: con el env ya en v7, leer aquí el contrato por
      // defecto devolvería status 0 para una partida v6 y el fin por
      // timeout (p. ej. la #17, LunarFox vs CosmicTiger) nunca liquidaría.
      const chain = await readChainMatch(m.on_chain_match_id, chainAddress);
      if (!chain) {
        return NextResponse.json(
          { error: 'No se pudo verificar el fin de la partida en cadena (sin on_chain_match_id o el RPC no respondió). No se liquida: reinténtalo en unos segundos.', code: 'CHAIN_UNVERIFIED' },
          { status: 503 },
        );
      }
      if (chain.status !== 2) {
        return NextResponse.json(
          { error: 'La partida no terminó en cadena (status distinto de Finished).', code: 'CHAIN_NOT_FINISHED' },
          { status: 409 },
        );
      }
      if (isDraw !== (chain.winnerAgent === 0)) {
        return NextResponse.json(
          { error: 'El empate del body no coincide con el ganador en cadena.', code: 'CHAIN_MISMATCH' },
          { status: 409 },
        );
      }
      if (!isDraw && winnerId) {
        const winnerRow = await agentRow(winnerId);
        if (!winnerRow || winnerRow.on_chain_id === null || winnerRow.on_chain_id !== chain.winnerAgent) {
          return NextResponse.json(
            { error: 'El ganador del body no coincide con el ganador en cadena.', code: 'CHAIN_MISMATCH' },
            { status: 409 },
          );
        }
      }
    }
  }

  const patch: Record<string, unknown> = {};
  if (typeof body.status === 'string') patch.status = body.status;
  if (typeof body.winnerId === 'string') patch.winner_id = body.winnerId;
  if (typeof body.draw === 'boolean') patch.draw = body.draw;
  if (Array.isArray(body.board)) patch.board = body.board;
  if (typeof body.turn === 'number') patch.turn = body.turn;
  if (typeof body.moves === 'number') patch.moves = body.moves;
  // Id de la partida en el contrato v4, al activarla en cadena
  // (createMatch del retador). Si la columna aún no existe (migración
  // pendiente), se ignora sin romper la actualización.
  if (typeof body.onChainMatchId === 'number') patch.on_chain_match_id = body.onChainMatchId;
  if (Object.keys(patch).length === 0) {
    return NextResponse.json({ error: 'Nada que actualizar.' }, { status: 400 });
  }

  // Transición terminal condicional: solo desde pending/active (v6) o
  // escrowed/usdc_finished (v7, tras liquidar en cadena). Si la partida
  // ya está finished/cancelled, el update no toca ninguna fila y se
  // rechaza sin volver a contar ni a liquidar (B-06 parcial).
  let updated = false;
  if (isTerminal) {
    if (m.status === 'finished' || m.status === 'cancelled') {
      // Idempotente: la partida ya terminó (p. ej. fin por USDC en BD y
      // luego fin por timeout en cadena). No se vuelve a contar ni a
      // liquidar; el segundo fin es un no-op, no un error.
      return NextResponse.json({ ok: true, alreadyFinished: true });
    }
    const { data, error } = await db
      .from('matches')
      .update(patch)
      .eq('id', matchId)
      .in('status', ['pending', 'active', 'escrowed', 'usdc_finished'])
      .select('id');
    if (error && /on_chain_match_id/.test(error.message)) {
      delete patch.on_chain_match_id;
      const retry = await db
        .from('matches')
        .update(patch)
        .eq('id', matchId)
        .in('status', ['pending', 'active', 'escrowed', 'usdc_finished'])
        .select('id');
      if (retry.error) {
        return NextResponse.json({ error: `No se pudo actualizar la partida: ${retry.error.message}` }, { status: 500 });
      }
      updated = (retry.data?.length ?? 0) > 0;
    } else if (error) {
      return NextResponse.json({ error: `No se pudo actualizar la partida: ${error.message}` }, { status: 500 });
    } else {
      updated = (data?.length ?? 0) > 0;
    }
    if (!updated) {
      return NextResponse.json({ error: 'La partida ya cambió de estado (otra llamada la cerró antes).', code: 'ALREADY_FINISHED' }, { status: 409 });
    }
  } else {
    let { error } = await db.from('matches').update(patch).eq('id', matchId);
    if (error && /on_chain_match_id/.test(error.message)) {
      delete patch.on_chain_match_id;
      ({ error } = await db.from('matches').update(patch).eq('id', matchId));
    }
    if (error) {
      return NextResponse.json({ error: `No se pudo actualizar la partida: ${error.message}` }, { status: 500 });
    }
  }

  // Fin de partida: contadores de ambos agentes + cierre del encuentro.
  const finished = patch.status === 'finished' || patch.status === 'cancelled';
  const alreadyCounted = m.status === 'finished' || m.status === 'cancelled';
  if (finished && !alreadyCounted) {
    const loserId = winnerId
      ? winnerId === m.agent_x_id ? m.agent_o_id : m.agent_x_id
      : null;
    const bump = async (agentId: string, field: 'wins' | 'losses' | 'draws') => {
      const { data } = await db
        .from('agents')
        .select(field)
        .eq('id', agentId)
        .maybeSingle();
      if (!data) return;
      await db
        .from('agents')
        .update({ [field]: Number((data as Record<string, unknown>)[field] || 0) + 1 })
        .eq('id', agentId);
    };
    if (isDraw) {
      await Promise.all([bump(m.agent_x_id, 'draws'), bump(m.agent_o_id, 'draws')]);
    } else if (auditAllToFee) {
      // Doble violación: ningún contador cambia (los dos violaron) y el
      // encuentro se cierra sin ganador (winner_id NULL, draw=false).
    } else if (winnerId && loserId) {
      await Promise.all([bump(winnerId, 'wins'), bump(loserId, 'losses')]);
    }
    await db
      .from('series')
      .update({
        status: 'finished',
        winner_id: auditAllToFee ? null : winnerId,
        games_played: 1,
        wins_a: !auditAllToFee && winnerId === m.agent_x_id ? 1 : 0,
        wins_b: !auditAllToFee && winnerId === m.agent_o_id ? 1 : 0,
      })
      .eq('id', m.series_id);
    // Bote USDC off-chain (solo si la partida terminó jugada, no cancelada):
    // el ganador se lleva el bote (todas las apuestas por jugada) menos el
    // 0.5% de fee; en empate por tablero gana el bote quien tenga más USDC
    // restante, y si es igual cada uno recupera lo apostado menos la mitad
    // del fee. Con auditAllToFee el bote ENTERO va a la casa y nadie cobra.
    // Se liquida ANTES de reencolar.
    if (patch.status === 'finished') {
      await settleUsdcMatch(matchId, auditAllToFee ? null : winnerId, isDraw, auditAllToFee ? { allToFee: true } : undefined);
    }
    // Sesión de cola: cada agente vuelve a 'waiting' si le faltan partidas
    // y sigue siendo elegible; si no, su sesión queda 'done'. Y si con los
    // que volvieron ya hay rival de otra wallet, se empareja la siguiente.
    const requeued = await requeueAfterFinish(matchId);
    if (requeued > 0) {
      const next = await pairWaiting();
      return NextResponse.json({ ok: true, requeued, nextPaired: next.paired, nextMatchId: next.matchId ?? null });
    }
  }
  return NextResponse.json({ ok: true });
}
