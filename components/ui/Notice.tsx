import type { ReactNode } from 'react';

export type NoticeKind = 'ok' | 'error' | 'info';

export interface NoticeProps {
  kind: NoticeKind;
  children: ReactNode;
  className?: string;
}

const KIND_STYLES: Record<NoticeKind, string> = {
  ok: 'border-accent/40 bg-accentSoft text-accent',
  error: 'border-danger/40 bg-dangerSoft text-danger',
  info: 'border-line bg-elevated text-text2',
};

/**
 * Mensaje de estado (ok / error / info). Solo consume tokens Tailwind
 * del sistema de diseño. role="alert" para errores, "status" para el resto.
 */
export function Notice({ kind, children, className }: NoticeProps) {
  return (
    <div
      role={kind === 'error' ? 'alert' : 'status'}
      className={`rounded-xl border px-3 py-2 text-sm ${KIND_STYLES[kind]} ${
        className ?? ''
      }`}
    >
      {children}
    </div>
  );
}
