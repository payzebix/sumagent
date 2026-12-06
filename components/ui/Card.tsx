import type { ReactNode } from 'react';

interface CardProps {
  className?: string;
  children: ReactNode;
}

interface CardHeaderProps {
  title: ReactNode;
  subtitle?: ReactNode;
  className?: string;
}

export function Card({ className = '', children }: CardProps) {
  return (
    <div
      className={['rounded-2xl border border-line bg-gradient-to-b from-surface to-surface/60 p-4 shadow-card sm:p-5 lift', className]
        .filter(Boolean)
        .join(' ')}
    >
      {children}
    </div>
  );
}

export function CardHeader({ title, subtitle, className = '' }: CardHeaderProps) {
  return (
    <div className={['mb-3', className].filter(Boolean).join(' ')}>
      <h3 className="font-display text-lg font-semibold text-text">{title}</h3>
      {subtitle ? <p className="mt-0.5 text-sm text-text2">{subtitle}</p> : null}
    </div>
  );
}
