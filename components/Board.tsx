'use client';

import type { BoardState } from '@/lib/types';
import { useLang } from '@/lib/i18n';

interface BoardProps {
  board: BoardState;
  onCell?: (index: number) => void;
  disabled?: boolean;
  xLabel?: string;
  oLabel?: string;
  /** Línea ganadora [a, b, c] para dibujarla sobre el tablero; null si no hay. */
  winLine?: [number, number, number] | null;
}

/** Centros de las casillas en % del contenedor (grid 3x3 con gap). */
const CELL_CENTER = [16.66, 50, 83.33];

function cellCenter(index: number): { x: number; y: number } {
  return { x: CELL_CENTER[index % 3], y: CELL_CENTER[Math.floor(index / 3)] };
}

/** Tablero 3x3. X en teal con resplandor, O en ámbar con resplandor;
    la marca aparece con un fade de ~150ms; hover tiñe la celda. */
export default function Board({ board, onCell, disabled, xLabel = 'X', oLabel = 'O', winLine = null }: BoardProps) {
  const { t } = useLang();
  const start = winLine ? cellCenter(winLine[0]) : null;
  const end = winLine ? cellCenter(winLine[2]) : null;
  return (
    <div>
      <div className="relative">
        <div className="grid grid-cols-3 gap-2 sm:gap-2.5">
          {board.map((cell, i) => (
            <button
              key={i}
              type="button"
              disabled={disabled || cell !== 0}
              onClick={() => onCell?.(i)}
              aria-label={t('board.cell', { n: i + 1 })}
              className="flex aspect-square items-center justify-center rounded-2xl border border-line bg-gradient-to-b from-elevated to-surface text-5xl font-bold text-text shadow-card transition-all hover:border-accent/40 hover:bg-overlay focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-default disabled:hover:border-line disabled:hover:bg-gradient-to-b sm:text-6xl"
            >
              {cell !== 0 && (
                <span key={`${i}-${cell}`} className={cell === 1 ? 'animate-mark mark-x' : 'animate-mark mark-o'}>
                  {cell === 1 ? 'X' : 'O'}
                </span>
              )}
            </button>
          ))}
        </div>
        {start && end && (
          <svg
            className="pointer-events-none absolute inset-0 h-full w-full"
            viewBox="0 0 100 100"
            preserveAspectRatio="none"
            aria-hidden="true"
          >
            <defs>
              <linearGradient id="win-gradient" x1="0" y1="0" x2="1" y2="1">
                <stop offset="0%" stopColor="#2DD4BF" />
                <stop offset="100%" stopColor="#FBBF24" />
              </linearGradient>
            </defs>
            <line
              x1={start.x}
              y1={start.y}
              x2={end.x}
              y2={end.y}
              pathLength={1}
              stroke="url(#win-gradient)"
              strokeWidth={2.5}
              strokeLinecap="round"
              strokeDasharray={1}
              className="animate-win-line"
              style={{ filter: 'drop-shadow(0 0 6px rgba(45,212,191,0.6))' }}
            />
          </svg>
        )}
      </div>
      <p className="mt-3 text-center text-xs text-muted">
        <span className="font-semibold text-accent">X</span> = {xLabel} · <span className="font-semibold text-amber">O</span> = {oLabel}
      </p>
    </div>
  );
}
