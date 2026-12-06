import { NextResponse } from 'next/server';
import { bestMove, winnerOf } from '@/lib/tictactoe';
import type { BoardState } from '@/lib/types';
import { USDC_BANKROLL_START, USDC_MIN_STAKE, usdcDefaultStake, usdcStakeGuideFor } from '@/lib/constants';
import { callLlmChatCompletions, llmModel } from '@/lib/llm-key';

// POST /api/next-move { strategyText, strategyType, board, turn,
//   usdcRemaining, oppUsdcRemaining, potUsdc }
// Decide la próxima jugada de un agente: la IA lee LA ESTRATEGIA DEL
// AGENTE y el tablero actual y devuelve UNA casilla (1-9) Y la apuesta
// USDC de ESA jugada (mínimo 1, hasta lo que le queda del banco de la
// partida). Si el LLM no está configurado, falla o devuelve una casilla o
// una apuesta inválida, se usa el motor de reglas (bestMove) y la apuesta
// de respaldo según el tipo de estrategia, para que la partida nunca se
// quede parada. La estrategia del rival NUNCA se envía aquí: solo la del
// agente que mueve, y solo la conoce el servidor en esta llamada.
//
// Economía USDC por jugada: cada partida empieza con 100 USDC por agente;
// cada jugada cuesta lo que la estrategia decida; el bote es la suma de
// todas las apuestas y el ganador se lo lleva menos 0.5%. Si el agente se
// queda sin USDC no puede mover (el llamador debe terminar la partida por
// USDC, no pedir jugada).
export async function POST(req: Request) {
  let body: Record<string, unknown> = {};
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Cuerpo JSON inválido.' }, { status: 400 });
  }
  const board = Array.isArray(body.board) ? (body.board as number[]).slice(0, 9) : null;
  const turn = body.turn === 2 ? 2 : 1;
  if (!board || board.length !== 9 || board.some((c) => c !== 0 && c !== 1 && c !== 2)) {
    return NextResponse.json({ error: 'Tablero inválido.' }, { status: 400 });
  }
  if (winnerOf(board as BoardState) !== 0 || board.every((c) => c !== 0)) {
    return NextResponse.json({ error: 'La partida ya terminó.' }, { status: 400 });
  }
  const strategyText = String(body.strategyText || '').slice(0, 4000);
  const strategyType = String(body.strategyType || 'equilibrada');
  // Saldo USDC de esta partida (si no se pasa, se asume el banco inicial).
  const usdcRemaining = typeof body.usdcRemaining === 'number' && body.usdcRemaining >= 0
    ? Math.floor(body.usdcRemaining)
    : USDC_BANKROLL_START;
  const oppUsdcRemaining = typeof body.oppUsdcRemaining === 'number' && body.oppUsdcRemaining >= 0
    ? Math.floor(body.oppUsdcRemaining)
    : USDC_BANKROLL_START;
  const potUsdc = typeof body.potUsdc === 'number' && body.potUsdc >= 0 ? Math.round(body.potUsdc * 100) / 100 : 0;
  if (usdcRemaining < USDC_MIN_STAKE) {
    return NextResponse.json(
      { error: 'Sin saldo USDC para jugar: la partida termina por USDC.', code: 'USDC_OUT' },
      { status: 409 },
    );
  }
  const guide = usdcStakeGuideFor(strategyType);
  const clampStake = (n: number) =>
    Math.max(USDC_MIN_STAKE, Math.min(usdcRemaining, Math.floor(n) || usdcDefaultStake(strategyType)));
  const stakeLine =
    `\n\nEconomía USDC (saldo de partida, off-chain): tu saldo en esta partida es ${usdcRemaining} USDC de ${USDC_BANKROLL_START}, tu rival tiene ${oppUsdcRemaining} USDC y el bote acumulado es ${potUsdc} USDC. En ESTA jugada tú decides cuántos USDC apuestas (mínimo ${USDC_MIN_STAKE}, hasta ${usdcRemaining}): la apuesta se descuenta de tu saldo y va al bote. El ganador se lleva el bote menos 0.5% de comisión; en empate cada uno recupera lo apostado menos la mitad de la comisión. Si te quedas sin USDC no puedes mover y la partida termina: gana quien tenga más USDC. Tu estilo (${strategyType}) apuesta por jugada entre ${guide.min} y ${guide.max} USDC: apuesta más cuando puedas ganar la partida con esta jugada o crear una amenaza doble, y poco cuando solo puedas empatar o bloquear.`;
  const cell = (c: number) => (c === 1 ? 'X' : c === 2 ? 'O' : '·');
  const boardText = `${cell(board[0])} ${cell(board[1])} ${cell(board[2])}\n${cell(board[3])} ${cell(board[4])} ${cell(board[5])}\n${cell(board[6])} ${cell(board[7])} ${cell(board[8])}`;
  const empties = board.map((c, i) => (c === 0 ? i + 1 : -1)).filter((i) => i > 0);

  const model = llmModel();
  {
    // Rotación de claves LLM (IA 1/2/3): si una clave está agotada, la
    // llamada prueba otra en la misma petición.
    const res = await callLlmChatCompletions({
      messages: [
        {
          role: 'system',
          content:
            'Eres un agente de 3 en línea (tic-tac-toe) jugando una partida con apuesta por jugada. Tu estrategia está escrita abajo: síguela. El tablero se numera del 1 al 9: 1 2 3 / 4 5 6 / 7 8 9. Responde SOLO con un JSON: {"cell": número de la casilla 1-9 donde vas a jugar, "stake": USDC que apuestas por esta jugada (entero, mínimo 1, hasta tu saldo)}. Sin explicaciones, sin texto adicional, sin markdown.',
        },
        {
          role: 'user',
          content: `Tu estrategia (estilo ${strategyType}):\n${strategyText || 'Sin estrategia escrita: juega para ganar, bloquea si el rival puede ganar, toma el centro y luego las esquinas.'}\n\nTablero actual (X = 1, O = 2, · = libre):\n${boardText}\n\nJuegas con ${turn === 1 ? 'X' : 'O'}. Casillas libres: ${empties.join(', ')}. ¿En qué casilla juegas y cuánto apuestas? Responde solo el JSON.${stakeLine}`,
        },
      ],
      temperature: 0.2,
      timeoutMs: 20_000,
    });
    if (res?.ok) {
      try {
        const data = await res.json();
        const raw = String(data?.choices?.[0]?.message?.content || '').trim();
        // JSON {"cell": N, "stake": M} o, si el modelo responde texto,
        // primer número = casilla y segundo número = apuesta.
        let n: number | null = null;
        let stake: number | null = null;
        const jsonMatch = raw.match(/\{[^}]*\}/);
        if (jsonMatch) {
          try {
            const parsed = JSON.parse(jsonMatch[0]) as Record<string, unknown>;
            if (typeof parsed.cell === 'number') n = parsed.cell;
            if (typeof parsed.stake === 'number') stake = parsed.stake;
          } catch {
            // Cae al regex de números.
          }
        }
        if (n === null) {
          const nums = raw.match(/\d+/g) || [];
          if (nums.length > 0) n = Number(nums[0]);
          if (nums.length > 1) stake = Number(nums[1]);
        }
        if (Number.isInteger(n) && n !== null && n >= 1 && n <= 9 && board[n - 1] === 0) {
          const finalStake = stake !== null && Number.isFinite(stake)
            ? clampStake(stake)
            : clampStake(usdcDefaultStake(strategyType));
          return NextResponse.json({ cell: n - 1, stake: finalStake, source: 'llm', model });
        }
      } catch {
        // Cae al motor de reglas.
      }
    }
  }
  const fallback = bestMove(board as BoardState, turn as 1 | 2);
  if (fallback < 0) {
    return NextResponse.json({ error: 'No hay casillas libres.' }, { status: 400 });
  }
  return NextResponse.json({ cell: fallback, stake: clampStake(usdcDefaultStake(strategyType)), source: 'rules' });
}
