export interface StatProps {
  value: string | number;
  label: string;
  sub?: string;
  accent?: boolean;
  className?: string;
}

/**
 * Número grande + etiqueta (saldos, USDC, victorias...).
 * Solo consume tokens Tailwind del sistema de diseño.
 * Sin animación propia; el llamador puede añadir clase si la necesita.
 */
export function Stat({
  value,
  label,
  sub,
  accent = false,
  className,
}: StatProps) {
  return (
    <div className={className ?? ''}>
      <p
        className={`font-display text-3xl font-bold tabular-nums tracking-tight ${
          accent ? 'text-accent' : 'text-text'
        }`}
      >
        {value}
      </p>
      <p className="mt-0.5 text-xs uppercase tracking-wide text-muted">
        {label}
      </p>
      {sub ? <p className="mt-0.5 text-xs text-text2">{sub}</p> : null}
    </div>
  );
}
