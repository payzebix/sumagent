import type { ReactNode } from 'react';

export type BadgeTone = 'active' | 'waiting' | 'matched' | 'finished' | 'closed' | 'pending' | 'amber';

interface BadgeProps {
  tone: BadgeTone;
  children: ReactNode;
  className?: string;
}

const TONE_CLASSES: Record<BadgeTone, string> = {
  active: 'border-accent/50 bg-accent text-bg',
  waiting: 'border-line bg-elevated text-gray2',
  matched: 'border-accent/40 bg-accentSoft text-accent',
  finished: 'border-line bg-elevated text-text2',
  closed: 'border-line bg-elevated text-muted',
  pending: 'border-amber/40 bg-amberSoft text-amber',
  amber: 'border-amber/40 bg-amberSoft text-amber',
};

export function Badge({ tone, children, className = '' }: BadgeProps) {
  return (
    <span
      className={[
        'inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium',
        TONE_CLASSES[tone],
        className,
      ]
        .filter(Boolean)
        .join(' ')}
    >
      {children}
    </span>
  );
}
