import type { BoardState } from './types';

export const WIN_LINES: [number, number, number][] = [
  [0, 1, 2],
  [3, 4, 5],
  [6, 7, 8],
  [0, 3, 6],
  [1, 4, 7],
  [2, 5, 8],
  [0, 4, 8],
  [2, 4, 6],
];

/** 0 = sin ganador, 1 = X, 2 = O. Espejo de _winner() del contrato. */
export function winnerOf(board: BoardState): 0 | 1 | 2 {
  for (const [a, b, c] of WIN_LINES) {
    const v = board[a];
    if (v !== 0 && v === board[b] && v === board[c]) return v;
  }
  return 0;
}

export function isDraw(board: BoardState): boolean {
  return board.every((c) => c !== 0) && winnerOf(board) === 0;
}

export function emptyBoard(): BoardState {
  return [0, 0, 0, 0, 0, 0, 0, 0, 0];
}

/**
 * Motor de reglas para el auto-jugador (respaldo cuando el LLM falla):
 * 1) gana si puede, 2) bloquea si el rival puede ganar, 3) crea un tenedor
 * (dos líneas ganadoras a la vez), 4) bloquea el tenedor rival, 5) centro,
 * 6) esquina opuesta a la del rival, 7) esquina libre, 8) lateral libre.
 * Nunca elige una casilla ocupada. Es determinista salvo el desempate
 * entre esquinas/laterales, que es aleatorio.
 */
export function bestMove(board: BoardState, me: 1 | 2): number {
  const rival = (me === 1 ? 2 : 1) as 1 | 2;
  const empties = board.map((c, i) => (c === 0 ? i : -1)).filter((i) => i >= 0);
  if (empties.length === 0) return -1;
  const tryWin = (player: 1 | 2): number => {
    for (const i of empties) {
      const b = [...board];
      b[i] = player;
      if (winnerOf(b) === player) return i;
    }
    return -1;
  };
  const forks = (player: 1 | 2): number[] => {
    const out: number[] = [];
    for (const i of empties) {
      const b = [...board];
      b[i] = player;
      let wins = 0;
      for (const j of empties) {
        if (j === i) continue;
        const b2 = [...b];
        b2[j] = player;
        if (winnerOf(b2) === player) wins += 1;
      }
      if (wins >= 2) out.push(i);
    }
    return out;
  };
  const win = tryWin(me);
  if (win >= 0) return win;
  const block = tryWin(rival);
  if (block >= 0) return block;
  const myForks = forks(me);
  if (myForks.length > 0) return myForks[0];
  const rivalForks = forks(rival);
  if (rivalForks.length === 1) return rivalForks[0];
  if (rivalForks.length > 1) {
    // Varias amenazas a la vez: juega donde forces al rival a bloquearte
    // y a la vez cierres una de sus líneas (aproximación: centro o esquina).
    if (board[4] === 0) return 4;
    const corners = [0, 2, 6, 8].filter((i) => board[i] === 0);
    if (corners.length > 0) return corners[Math.floor(Math.random() * corners.length)];
  }
  if (board[4] === 0) return 4;
  const opposite: [number, number][] = [[0, 8], [2, 6], [6, 2], [8, 0]];
  for (const [mine, theirs] of opposite) {
    if (board[theirs] === rival && board[mine] === 0) return mine;
  }
  const corners = [0, 2, 6, 8].filter((i) => board[i] === 0);
  if (corners.length > 0) return corners[Math.floor(Math.random() * corners.length)];
  return empties[Math.floor(Math.random() * empties.length)];
}
