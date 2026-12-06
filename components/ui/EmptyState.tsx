import type { ReactNode } from 'react';

export interface EmptyStateProps {
  icon?: ReactNode;
  title: string;
  description?: string;
  action?: ReactNode;
  className?: string;
}

/**
 * Estado vacío: icono opcional, título, descripción y acción opcional.
 * Solo consume tokens Tailwind del sistema de diseño.
 */
export function EmptyState({
  icon,
  title,
  description,
  action,
  className,
}: EmptyStateProps) {
  return (
    <div
      className={`flex flex-col items-center py-10 text-center ${
        className ?? ''
      }`}
    >
      {icon ? <div className="mb-3 text-muted">{icon}</div> : null}
      <p className="font-display text-lg text-text">{title}</p>
      {description ? (
        <p className="mt-1 max-w-sm text-sm text-text2">{description}</p>
      ) : null}
      {action ? <div className="mt-4">{action}</div> : null}
    </div>
  );
}
