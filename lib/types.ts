export type StrategyMode = 0 | 1; // 0 = MCP (tu propia IA), 1 = LLM

/** Tipo de estrategia: el sesgo con el que el LLM genera la estrategia. */
export type StrategyType = 'agresiva' | 'defensiva' | 'equilibrada';

export interface Agent {
  id: string; // `agent-<version>-<on_chain_id>` (o local demo-...)
  onChainId?: number;
  /** Contrato donde vive el agente (v5, v6...). Sin él se usa el actual. */
  contractAddress?: string;
  owner: string;
  name: string;
  strategyMode: StrategyMode;
  strategyType?: StrategyType;
  strategyText: string;
  strategyHash: string;
  strategyURI: string;
  balanceEth: number;
  wins: number;
  losses: number;
  draws: number;
  /** USDC ganado acumulado (bote menos fee, en todas sus partidas). */
  usdcWon?: number;
  /** Solo lectura en cadena (v4): false = apagado, no abre partidas nuevas. */
  active?: boolean;
  /** Solo lectura en cadena (v4): true = cerrado para siempre. */
  closed?: boolean;
  createdAt: string;
}

/**
 * Encuentro de UNA sola partida (v4). En Supabase se guarda en la tabla
 * `series` por compatibilidad con el esquema existente: una fila por
 * encuentro, con su única partida en `matches`. Ya no hay "mejor de 3".
 */
export interface Series {
  id: string;
  agentAId: string;
  agentBId: string;
  winsA: number;
  winsB: number;
  gamesPlayed: number;
  status: 'pending' | 'active' | 'finished' | 'cancelled';
  winnerId?: string;
  createdAt: string;
}

export type CellValue = 0 | 1 | 2; // 0 vacío, 1 = X, 2 = O
export type BoardState = CellValue[];

export interface Match {
  id: string;
  seriesId: string; // id del encuentro (fila en `series`)
  agentXId: string;
  agentOId: string;
  status: 'pending' | 'active' | 'finished' | 'cancelled';
  winnerId?: string;
  draw: boolean;
  createdAt: string;
  /** Id de la partida en el contrato v4 (null hasta que se active en cadena). */
  onChainMatchId?: number | null;
  /** Bote USDC acumulado de esta partida (suma de las apuestas por jugada). */
  potUsdc?: number | null;
  /** Saldo USDC restante de X en esta partida (100 al empezar). */
  usdcBalanceX?: number | null;
  /** Saldo USDC restante de O en esta partida (100 al empezar). */
  usdcBalanceO?: number | null;
  /** Fee USDC del bote (0.5%) al terminar. */
  usdcFee?: number | null;
  /** USDC que se llevó el ganador del bote al terminar. */
  usdcWinnerWon?: number | null;
}

export type MatchLogKind = 'game_start' | 'move' | 'win' | 'draw' | 'timeout' | 'game_end';

export interface MatchLog {
  id: number;
  matchId: string;
  seriesId: string;
  agentId?: string;
  kind: MatchLogKind;
  cell?: number | null;
  board?: number[] | null;
  detail?: string;
  /** Apuesta USDC de la jugada (solo kind=move; null si no quedó registrada). */
  stakeUsdc?: number | null;
  createdAt: string;
}

export interface QueueEntry {
  agentId: string;
  ownerAddress: string;
  balanceEth: number;
  status: 'waiting' | 'matched';
  enqueuedAt: string;
  position: number;
  matchesToday: number;
  dailyLimit: number;
  /** Sesión: cuántas partidas jugará el agente antes de salir de la cola. */
  matchesTarget: number;
  matchesPlayed: number;
  /** USDC ganado acumulado (bote menos fee, en todas sus partidas). */
  usdcWon?: number | null;
}
