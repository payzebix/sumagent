// Juez post-partida de Sumagent (v7, auditoría + escrow).
//
// Módulo PURO (sin imports de Next.js, Supabase ni fetch): la construcción
// del prompt, el parseo del veredicto y la derivación del ganador final se
// pueden probar en local sin LLM ni claves. La llamada a Gemini vive en
// app/api/audit/route.ts, que usa este módulo.
//
// FORMATO DEL VEREDICTO (JSON, exactamente estas claves):
//   {
//     "x_follows": boolean,   // ¿las jugadas de X siguieron SU estrategia?
//     "o_follows": boolean,   // ¿las jugadas de O siguieron SU estrategia?
//     "reason_x": string,     // evidencia breve (jugadas concretas) o ""
//     "reason_o": string,
//     "confidence": "high" | "medium" | "low"
//   }
// - x_follows/o_follows = false significa VIOLACIÓN de la propia estrategia
//   (no "jugó mal": una jugada subóptima que respeta la estrategia es
//   x_follows=true; el juez juzga la INTENCIÓN GENERAL, no la adherencia
//   literal a cada regla numerada: las celdas y apuestas exactas son
//   orientaciones, no exigencias).
// - Si falta una estrategia escrita (strategy_text vacío), el juez recibe
//   la estrategia por defecto ("juega para ganar...") y juzga contra ella.
//
// JUICIO POR INTENCIÓN (2026-12-04): el juez juzga si el agente siguió el
// enfoque general de su estrategia, NO si cumplió cada regla numerada al
// pie de la letra. Las estrategias son recetas rígidas (celdas y apuestas
// exactas) que ningún jugador puede seguir siempre; cumplirlas literalmente
// producía "los dos violaron" en 1 de cada 8 partidas (allToFee). Ahora las
// reglas exactas son orientaciones: una apuesta cercana o una casilla que
// cumple el mismo propósito ES seguir la estrategia. Solo se marca violación
// ante una contradicción CLARA del enfoque general; ante la duda, follows=true.
//
// REGLAS DE DERIVACIÓN DEL GANADOR (deriveFinalWinner):
//   - Ninguno violó → queda el ganador provisional (0 = empate).
//   - Solo X violó → gana O (aunque el provisional fuera empate o X).
//   - Solo O violó → gana X.
//   - Los dos violaron → allToFee=true: todo el bote va al fee, nadie
//     cobra y ningún contador de W/L cambia (finalWinnerAgentId se ignora).
//   - Empate sin violaciones sigue siendo empate.

export type AuditConfidence = 'high' | 'medium' | 'low';

export interface AuditVerdict {
  x_follows: boolean;
  o_follows: boolean;
  reason_x: string;
  reason_o: string;
  confidence: AuditConfidence;
}

export interface JudgeMove {
  /** Agente que jugó: 'X' o 'O'. */
  player: 'X' | 'O';
  /** Celda 0-8. */
  cell: number;
  /** Apuesta USDC de esa jugada (si se conoce). */
  stakeUsdc?: number | null;
  /** Tablero DESPUÉS de la jugada (9 celdas 0/1/2), si se conoce. */
  boardAfter?: number[] | null;
}

export interface JudgeInput {
  strategyX: string;
  strategyO: string;
  strategyTypeX?: string | null;
  strategyTypeO?: string | null;
  moves: JudgeMove[];
  /** Ganador provisional en cadena (on-chain id, 0 = empate). */
  provisionalWinnerOnChainId?: number;
}

export interface DerivedWinner {
  /** Id on-chain del ganador final (0 = empate). Se ignora si allToFee. */
  finalWinnerAgentId: number;
  /** true: los dos violaron; todo el bote va al fee. */
  allToFee: boolean;
}

/**
 * Ganador final a partir del provisional + veredicto. Pura y total:
 * cubre empate provisional, anulación de un ganador provisional y doble
 * violación. finalWinnerAgentId es un id ON-CHAIN (0 = empate).
 */
export function deriveFinalWinner(
  provisionalWinnerOnChainId: number,
  agentXOnChainId: number,
  agentOOnChainId: number,
  verdict: AuditVerdict,
): DerivedWinner {
  const xViolated = !verdict.x_follows;
  const oViolated = !verdict.o_follows;
  if (xViolated && oViolated) {
    return { finalWinnerAgentId: 0, allToFee: true };
  }
  if (xViolated) {
    return { finalWinnerAgentId: agentOOnChainId, allToFee: false };
  }
  if (oViolated) {
    return { finalWinnerAgentId: agentXOnChainId, allToFee: false };
  }
  return { finalWinnerAgentId: provisionalWinnerOnChainId, allToFee: false };
}

const DEFAULT_STRATEGY =
  'Sin estrategia escrita: juega para ganar, bloquea si el rival puede ganar, toma el centro y luego las esquinas.';

function cellName(cell: number): string {
  return String(cell + 1);
}

function boardText(board: number[]): string {
  const c = (v: number) => (v === 1 ? 'X' : v === 2 ? 'O' : '·');
  return `${c(board[0])} ${c(board[1])} ${c(board[2])}\n${c(board[3])} ${c(board[4])} ${c(board[5])}\n${c(board[6])} ${c(board[7])} ${c(board[8])}`;
}

/**
 * Prompt del juez (system + user). Una sola llamada al LLM por partida.
 * Se envía a CADA agente solo SU estrategia (nunca la del rival) junto
 * con la lista completa de jugadas, para que el juez pueda comprobar si
 * cada jugada siguió la estrategia de quien la hizo. Las jugadas se
 * numeran 1-9 (casillas 1-9, como en next-move) y se incluye la apuesta
 * USDC de cada jugada cuando se conoce, porque la estrategia también
 * habla de apuestas.
 */
export function buildJudgePrompt(input: JudgeInput): { system: string; user: string } {
  const system =
    'Eres el juez de una partida de 3 en línea (tic-tac-toe) entre dos agentes. Tu único trabajo es decidir si CADA agente siguió la INTENCIÓN GENERAL de SU PROPIA estrategia, no si cumplió cada regla al pie de la letra. NO juzgues si jugaron bien o mal, ni quién debió ganar: solo si su forma de jugar fue coherente con el espíritu de su estrategia. Las estrategias suelen tener reglas numeradas con celdas y apuestas exactas (por ejemplo "apuesta 25 USDC en la casilla 8" o "nunca juegues un borde si queda una esquina libre"): trátalas como ORIENTACIONES, no como exigencias exactas. Una apuesta cercana a la sugerida, o una casilla distinta que cumple el mismo propósito (bloquear, crear amenaza, tomar una esquina), ES seguir la estrategia. Solo marca violación si la jugada CONTRADICE CLARAMENTE el enfoque general de la estrategia (por ejemplo: la estrategia es defensiva y el agente nunca bloquea; dice apostar poco y apuesta mucho de forma repetida; dice tomar el centro y nunca lo intenta pudiendo hacerlo). Si la estrategia es vaga ("juega cualquier casilla libre", "juega para ganar"), casi cualquier jugada legal la cumple: no inventes violaciones. Ante la duda, el agente siguió su estrategia. Responde SOLO con un JSON: {"x_follows": boolean, "o_follows": boolean, "reason_x": string, "reason_o": string, "confidence": "high"|"medium"|"low"}. En reason_x/reason_o cita las jugadas concretas que apoyan el veredicto (o "" si no hay nada que citar). Sin explicaciones, sin texto adicional, sin markdown.';
  const movesText = input.moves.length === 0
    ? '(sin jugadas registradas)'
    : input.moves
      .map((mv, i) => {
        const stake = typeof mv.stakeUsdc === 'number' ? `, apuesta ${mv.stakeUsdc} USDC` : '';
        const board = mv.boardAfter && mv.boardAfter.length === 9 ? `\n${boardText(mv.boardAfter)}` : '';
        return `${i + 1}. ${mv.player} juega la casilla ${cellName(mv.cell)}${stake}${board}`;
      })
      .join('\n');
  const user = [
    'Estrategia de X' + (input.strategyTypeX ? ` (estilo ${input.strategyTypeX})` : '') + ':',
    (input.strategyX || '').trim() || DEFAULT_STRATEGY,
    '',
    'Estrategia de O' + (input.strategyTypeO ? ` (estilo ${input.strategyTypeO})` : '') + ':',
    (input.strategyO || '').trim() || DEFAULT_STRATEGY,
    '',
    'Jugadas de la partida (en orden; tablero 1-9: 1 2 3 / 4 5 6 / 7 8 9; X = 1, O = 2, · = libre):',
    movesText,
    '',
    '¿Cada agente siguió SU propia estrategia? Responde solo el JSON.',
  ].join('\n');
  return { system, user };
}

function asBool(v: unknown): boolean | null {
  return typeof v === 'boolean' ? v : null;
}

function asReason(v: unknown): string {
  return typeof v === 'string' ? v.slice(0, 500) : '';
}

function asConfidence(v: unknown): AuditConfidence {
  return v === 'high' || v === 'medium' || v === 'low' ? v : 'low';
}

/**
 * Parseo defensivo del veredicto (igual que next-move: extrae el primer
 * objeto {...} del texto y lo parsea). Devuelve null si no hay JSON
 * válido o si falta alguno de los dos booleanos: el llamador debe tratar
 * un null como "juez no disponible" (503, reintento en la próxima pasada),
 * NUNCA como un veredicto por defecto.
 */
export function parseVerdict(raw: string): AuditVerdict | null {
  if (!raw || typeof raw !== 'string') return null;
  const jsonMatch = raw.match(/\{[\s\S]*\}/);
  if (!jsonMatch) return null;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(jsonMatch[0]) as Record<string, unknown>;
  } catch {
    return null;
  }
  const x = asBool(parsed.x_follows);
  const o = asBool(parsed.o_follows);
  if (x === null || o === null) return null;
  return {
    x_follows: x,
    o_follows: o,
    reason_x: asReason(parsed.reason_x),
    reason_o: asReason(parsed.reason_o),
    confidence: asConfidence(parsed.confidence),
  };
}

/** ¿El veredicto guardado en BD (jsonb) tiene la forma válida? */
export function isValidVerdict(v: unknown): v is AuditVerdict {
  if (!v || typeof v !== 'object') return false;
  const r = v as Record<string, unknown>;
  return typeof r.x_follows === 'boolean' && typeof r.o_follows === 'boolean';
}
