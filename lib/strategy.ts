import type { StrategyType } from './types';
import { USDC_BANKROLL_START, USDC_MIN_STAKE, USDC_STAKE_GUIDE } from './constants';

export type PromptLang = 'es' | 'en';

// ---------- Tipos de estrategia y prompts precompuestos ----------
// El usuario elige el tipo; el prompt ya viene escrito por la app y se
// muestra en solo lectura. El usuario nunca escribe el prompt.
// El prompt va en el idioma del sitio (ES por defecto, EN con el toggle):
// si el sitio está en inglés, la estrategia se genera en inglés.

export const STRATEGY_TYPES: { id: StrategyType; label: string; hint: string }[] = [
  { id: 'agresiva', label: 'Agresiva', hint: 'Ataca siempre: busca ganar en cada jugada y fuerza dobles amenazas.' },
  { id: 'defensiva', label: 'Defensiva', hint: 'No regales nada: bloquea todo y gana solo cuando es seguro.' },
  { id: 'equilibrada', label: 'Equilibrada', hint: 'Mezcla ataque y defensa según lo que haga el rival.' },
];

const BASE_PROMPT =
  `Eres un estratega experto de 3 en línea (tic-tac-toe) y vas a DISEÑAR una estrategia original desde cero. Las casillas se numeran del 1 al 9, de izquierda a derecha y de arriba a abajo: 1 2 3 / 4 5 6 / 7 8 9. La casilla 5 es el centro y las casillas 1, 3, 7 y 9 son las esquinas. Cada partida empieza con un banco de ${USDC_BANKROLL_START} USDC (saldo de partida, no un token: solo existe dentro del juego; en cada partida nueva el banco vuelve a ${USDC_BANKROLL_START}, los USDC no se suman entre partidas). En CADA JUGADA el agente decide cuántos USDC apuesta (mínimo ${USDC_MIN_STAKE} USDC, hasta lo que le quede del banco): la apuesta se descuenta al jugar y va al bote. El ganador se lleva el bote (todas las apuestas por jugada de los dos) menos 0.5% de comisión; en empate cada uno recupera lo que apostó menos la mitad de la comisión; si el agente se queda sin USDC no puede mover y la partida termina: gana quien tenga más USDC. Si hace raya, gana. TU TRABAJO es crear la estrategia: decide tú la apertura, decide tú el orden de prioridades en cada jugada, decide tú CUÁNTO apostar en cada jugada según el momento de la partida, inventa tú las trampas y los planes. No te limites a repetir consejos genéricos: propón ideas concretas con ejemplos de jugadas reales, y explica POR QUÉ cada decisión funciona. Escribe 8 a 12 líneas, cada una con QUÉ hacer, en QUÉ casilla y por qué. Nada de consejos vagos como "juega bien" o "controla el tablero". Formato obligatorio: texto plano, SIN markdown, SIN asteriscos, SIN almohadillas, SIN negritas ni listas con guiones. Solo frases numeradas con números seguidos de punto.`;

const BASE_PROMPT_EN =
  `You are an expert tic-tac-toe strategist and you are going to DESIGN an original strategy from scratch. The squares are numbered 1 to 9, left to right and top to bottom: 1 2 3 / 4 5 6 / 7 8 9. Square 5 is the center and squares 1, 3, 7 and 9 are the corners. Every match starts with a bankroll of ${USDC_BANKROLL_START} USDC (game balance, not a token: it only exists inside the game; each new match the bankroll goes back to ${USDC_BANKROLL_START}, USDC does not carry over between matches). On EVERY MOVE the agent decides how many USDC to stake (minimum ${USDC_MIN_STAKE} USDC, up to what is left of the bankroll): the stake is deducted when the move is played and goes into the pot. The winner takes the pot (all per-move stakes from both sides) minus a 0.5% fee; on a draw each side recovers what it staked minus half the fee; if the agent runs out of USDC it cannot move and the match ends: whoever has more USDC left wins. Making a line wins. YOUR JOB is to create the strategy: you decide the opening, you decide the priority order on every move, you decide HOW MUCH to stake on every move depending on the moment of the match, you invent the traps and the plans. Do not just repeat generic advice: propose concrete ideas with examples of real moves, and explain WHY each decision works. Write 8 to 12 lines, each one with WHAT to do, on WHICH square and why. No vague advice like "play well" or "control the board". Mandatory format: plain text, NO markdown, NO asterisks, NO hash signs, NO bold, NO dash lists. Only sentences numbered with a number followed by a period.`;

/** Limpia cualquier resto de markdown del texto generado por el LLM. */
export function sanitizeStrategy(text: string): string {
  return text
    .replace(/\*\*([^*]*)\*\*/g, '$1')
    .replace(/__([^_]*)__/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/(^|\n)\s{0,3}#{1,6}\s*/g, '$1')
    .replace(/(^|\n)\s*[-*]\s+/g, '$1')
    .replace(/\*/g, '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .join('\n');
}

// El sesgo de tipo es SOLO una orientación de estilo (2-3 líneas): qué
// debe priorizar el agente y qué riesgos puede asumir. NO dice en qué
// casilla jugar, NO prescribe aperturas ni trampas concretas: eso lo
// decide la IA al diseñar la estrategia. Antes el prompt dictaba la
// estrategia entera (aperturas, prioridades y trampas con casillas) y el
// LLM solo la reformateaba.
const TYPE_BIAS: Record<StrategyType, string> = {
  agresiva:
    'Estilo AGRESIVO. Prioriza ganar por encima de todo: busca crear varias amenazas a la vez y fuerza al rival a defenderse en cada jugada. Acepta riesgos calculados si con ellos aparece una línea ganadora. Bloquear es secundario: solo bloquea si el rival gana en su próxima jugada y no tienes ninguna amenaza propia que crear. Si no puedes ganar, prefiere perder buscando la victoria antes que conformarte con el empate.',
  defensiva:
    'Estilo DEFENSIVO. Prioriza no perder por encima de todo: tu primera obligación en cada jugada es que el rival no pueda ganar. Solo ataca cuando no hay nada que defender. Si el rival te pone dos amenazas a la vez, elige la defensa que te deje con más opciones. Prefiere el empate seguro antes que arriesgar la partida por una victoria incierta.',
  equilibrada:
    'Estilo EQUILIBRADO. Adáptate al tablero: ataca cuando llevas la iniciativa y defiende cuando el rival amenaza. Valora en cada jugada cuánto ganas atacando frente a cuánto pierdes si no bloqueas, y elige lo que más te acerque a ganar sin regalar la partida. Si no hay forma de ganar, asegura el empate.',
};

const TYPE_BIAS_EN: Record<StrategyType, string> = {
  agresiva:
    'AGGRESSIVE style. Prioritize winning above everything: look to create several threats at once and force the opponent to defend on every move. Take calculated risks if they open up a winning line. Blocking is secondary: only block if the opponent wins on their next move and you have no threat of your own to create. If you cannot win, prefer losing while chasing the win over settling for a draw.',
  defensiva:
    'DEFENSIVE style. Prioritize not losing above everything: your first duty on every move is to make sure the opponent cannot win. Only attack when there is nothing to defend. If the opponent sets two threats at once, pick the defense that leaves you with the most options. Prefer a safe draw over risking the match for an uncertain win.',
  equilibrada:
    'BALANCED style. Adapt to the board: attack when you hold the initiative and defend when the opponent threatens. On every move, weigh how much you gain by attacking against how much you lose by not blocking, and pick what brings you closest to winning without giving the match away. If there is no way to win, secure the draw.',
};

// El contexto de la apuesta es SOLO contexto económico, no una jugada: le
// dice a la IA cuánto arriesga su agente en CADA JUGADA y qué pasa con su
// banco si se queda sin saldo, para que la estrategia lo tenga en cuenta.
// Los números salen de las constantes USDC para no desincronizarse con la
// liquidación. Las cantidades son orientativas: la estrategia decide.
const TYPE_STAKE: Record<StrategyType, string> = {
  agresiva:
    `En cada jugada apuestas grande (${USDC_STAKE_GUIDE.agresiva.min} a ${USDC_STAKE_GUIDE.agresiva.max} USDC al principio, menos cuando te quede poco): si apuestas mucho y pierdes la partida, el bote se lo lleva el rival; si te quedas sin USDC a mitad de partida no puedes mover y pierdes si el rival tiene más, así que cada jugada es a vida o muerte y el empate también te sale caro, porque recuperas lo apostado menos la mitad de la comisión sin ganar nada.`,
  defensiva:
    `En cada jugada apuestas poco (${USDC_STAKE_GUIDE.defensiva.min} a ${USDC_STAKE_GUIDE.defensiva.max} USDC): arriesgas poco en cada jugada, tu banco de ${USDC_BANKROLL_START} USDC dura toda la partida y puedes permitirte varios empates y esperar el error del rival sin quedarte sin saldo.`,
  equilibrada:
    `En cada jugada apuestas entre ${USDC_STAKE_GUIDE.equilibrada.min} y ${USDC_STAKE_GUIDE.equilibrada.max} USDC: mide el riesgo en cada jugada, apuesta más cuando puedas ganar y poco cuando solo puedas empatar, porque si te quedas sin USDC no puedes mover y la partida termina.`,
};

const TYPE_STAKE_EN: Record<StrategyType, string> = {
  agresiva:
    `On every move you stake big (${USDC_STAKE_GUIDE.agresiva.min} to ${USDC_STAKE_GUIDE.agresiva.max} USDC at first, less when you are running low): if you stake a lot and lose the match, the pot goes to the opponent; if you run out of USDC mid-match you cannot move and you lose if the opponent has more left, so every move is do or die, and a draw is costly too, because you only recover what you staked minus half the fee without winning anything.`,
  defensiva:
    `On every move you stake little (${USDC_STAKE_GUIDE.defensiva.min} to ${USDC_STAKE_GUIDE.defensiva.max} USDC): you risk little on every move, your ${USDC_BANKROLL_START} USDC bankroll lasts the whole match and you can afford several draws and wait for the opponent's mistake without running out of balance.`,
  equilibrada:
    `On every move you stake between ${USDC_STAKE_GUIDE.equilibrada.min} and ${USDC_STAKE_GUIDE.equilibrada.max} USDC: weigh the risk on every move, stake more when you can win and little when you can only draw, because if you run out of USDC you cannot move and the match ends.`,
};

/** Prompt completo que se envía al LLM para un tipo de estrategia. */
export function promptForStrategyType(type: StrategyType, lang: PromptLang = 'es'): string {
  if (lang === 'en') return `${BASE_PROMPT_EN}\n${TYPE_BIAS_EN[type]}\n${TYPE_STAKE_EN[type]}`;
  return `${BASE_PROMPT}\n${TYPE_BIAS[type]}\n${TYPE_STAKE[type]}`;
}

const SYSTEM_PROMPT_ES =
  `Eres un estratega experto de 3 en línea (tic-tac-toe) y vas a DISEÑAR una estrategia original desde cero. Las casillas se numeran del 1 al 9: 1 2 3 / 4 5 6 / 7 8 9. La casilla 5 es el centro y las casillas 1, 3, 7 y 9 son las esquinas. Cada partida empieza con un banco de ${USDC_BANKROLL_START} USDC (saldo de partida, no un token: solo existe dentro del juego; en cada partida nueva el banco vuelve a ${USDC_BANKROLL_START}). En cada jugada el agente decide cuántos USDC apuesta (mínimo ${USDC_MIN_STAKE} USDC, hasta lo que le quede): la apuesta va al bote y el ganador se lo lleva menos 0.5% de comisión; en empate cada uno recupera lo apostado menos la mitad de la comisión; si el agente se queda sin USDC no puede mover y la partida termina. TU TRABAJO es crear la estrategia: decide tú la apertura, el orden de prioridades, cuánto apostar en cada jugada y las trampas. No repitas consejos genéricos: propón ideas concretas con ejemplos de jugadas reales y explica POR QUÉ funciona cada decisión. Escribe 8 a 12 líneas, cada una con QUÉ hacer, en QUÉ casilla y por qué. Nada de consejos vagos. Formato obligatorio: texto plano, SIN markdown, SIN asteriscos, SIN almohadillas, SIN negritas ni listas con guiones. Solo frases numeradas con números seguidos de punto.`;

const SYSTEM_PROMPT_EN =
  `You are an expert tic-tac-toe strategist and you are going to DESIGN an original strategy from scratch. The squares are numbered 1 to 9: 1 2 3 / 4 5 6 / 7 8 9. Square 5 is the center and squares 1, 3, 7 and 9 are the corners. Every match starts with a bankroll of ${USDC_BANKROLL_START} USDC (game balance, not a token: it only exists inside the game; each new match the bankroll goes back to ${USDC_BANKROLL_START}). On every move the agent decides how many USDC to stake (minimum ${USDC_MIN_STAKE} USDC, up to what is left): the stake goes into the pot and the winner takes it minus a 0.5% fee; on a draw each side recovers what it staked minus half the fee; if the agent runs out of USDC it cannot move and the match ends. YOUR JOB is to create the strategy: you decide the opening, the priority order, how much to stake on every move and the traps. Do not repeat generic advice: propose concrete ideas with examples of real moves and explain WHY each decision works. Write 8 to 12 lines, each one with WHAT to do, on WHICH square and why. No vague advice. Mandatory format: plain text, NO markdown, NO asterisks, NO hash signs, NO bold, NO dash lists. Only sentences numbered with a number followed by a period.`;

/** Mensaje de sistema para /api/generate-strategy, en el idioma del sitio. */
export function strategySystemPrompt(lang: PromptLang = 'es'): string {
  return lang === 'en' ? SYSTEM_PROMPT_EN : SYSTEM_PROMPT_ES;
}

// ---------- Validación de estrategia MCP (por reglas, sin LLM) ----------

export interface StrategyCheck {
  id: string;
  label: string;
  passed: boolean;
  points: number;
}

export interface StrategyValidation {
  score: number; // 0–100
  verdict: 'valida' | 'debil' | 'invalida';
  checks: StrategyCheck[];
  warnings: string[];
}

const HAS = (text: string, re: RegExp) => re.test(text);

// Las reglas entienden español E inglés: una estrategia generada en EN
// debe puntuar igual que una en ES.
const CHECK_LABELS: Record<PromptLang, Record<string, string>> = {
  es: {
    centro: 'Control del centro (casilla 5)',
    esquinas: 'Uso de las esquinas',
    bloqueo: 'Bloqueo de la línea rival',
    doble: 'Dobles amenazas / bifurcación (fork)',
    empate: 'Plan para el empate',
    apertura: 'Apertura definida',
    longitud: 'Explicación con suficiente detalle (mínimo 80 caracteres)',
  },
  en: {
    centro: 'Control of the center (square 5)',
    esquinas: 'Use of the corners',
    bloqueo: 'Blocking the opponent line',
    doble: 'Double threats / fork',
    empate: 'Plan for the draw',
    apertura: 'Defined opening',
    longitud: 'Explanation with enough detail (at least 80 characters)',
  },
};

const BAD_PATTERNS: { re: RegExp; label: string; labelEn: string }[] = [
  { re: /primera casilla libre|first free (square|cell)/i, label: 'Jugar la primera casilla libre regala el centro y las esquinas.', labelEn: 'Playing the first free square gives away the center and the corners.' },
  { re: /siempre la misma casilla|always the same (square|cell)/i, label: 'Jugar siempre la misma casilla es predecible y se bloquea fácil.', labelEn: 'Always playing the same square is predictable and easy to block.' },
  { re: /cualquier casilla|any (square|cell)/i, label: '"Cualquier casilla" no es una estrategia: el orden de las casillas decide la partida.', labelEn: '"Any square" is not a strategy: the order of the squares decides the match.' },
  { re: /al azar|aleatori|random/i, label: 'Jugar al azar no controla el tablero.', labelEn: 'Playing at random does not control the board.' },
  { re: /sin pensar|sin estrategia|without thinking|no strategy/i, label: 'Jugar sin pensar pierde contra cualquier rival que bloquee.', labelEn: 'Playing without thinking loses against any opponent that blocks.' },
  { re: /nunca bloquear|never block/i, label: 'No bloquear nunca deja ganar al rival en dos jugadas.', labelEn: 'Never blocking lets the opponent win in two moves.' },
];

export function validateStrategy(rawText: string, lang: PromptLang = 'es'): StrategyValidation {
  const text = rawText.trim();
  const lower = text.toLowerCase();
  const L = CHECK_LABELS[lang];
  const checks: StrategyCheck[] = [
    {
      id: 'centro', label: L.centro,
      passed: HAS(lower, /centro|center|centre|casilla 5|celda 5|square 5|cell 5|medio|middle/),
      points: 20,
    },
    {
      id: 'esquinas', label: L.esquinas,
      passed: HAS(lower, /esquina|corner/),
      points: 15,
    },
    {
      id: 'bloqueo', label: L.bloqueo,
      passed: HAS(lower, /bloque|block/),
      points: 20,
    },
    {
      id: 'doble', label: L.doble,
      passed: HAS(lower, /doble amenaza|dobles amenazas|bifurc|fork|double threat|two lines|two threats|dos l[ií]neas|dos amenazas/),
      points: 20,
    },
    {
      id: 'empate', label: L.empate,
      passed: HAS(lower, /empate|tablas|draw/),
      points: 10,
    },
    {
      id: 'apertura', label: L.apertura,
      passed: HAS(lower, /apertur|opening|primera jugada|first move|abrir|open|inicio|start/),
      points: 10,
    },
    {
      id: 'longitud', label: L.longitud,
      passed: text.length >= 80,
      points: 5,
    },
  ];

  let score = checks.reduce((acc, c) => acc + (c.passed ? c.points : 0), 0);
  const warnings: string[] = [];
  for (const bad of BAD_PATTERNS) {
    if (bad.re.test(lower)) {
      score -= 15;
      warnings.push(lang === 'en' ? bad.labelEn : bad.label);
    }
  }
  score = Math.max(0, Math.min(100, score));

  const verdict: StrategyValidation['verdict'] =
    score >= 70 ? 'valida' : score >= 40 ? 'debil' : 'invalida';
  return { score, verdict, checks, warnings };
}
