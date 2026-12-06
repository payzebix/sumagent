import type { InputHTMLAttributes, LabelHTMLAttributes } from 'react';

export type InputProps = InputHTMLAttributes<HTMLInputElement>;

export function Input({ className, ...props }: InputProps) {
  const classes = [
    'w-full rounded-xl border border-line bg-elevated px-3 py-2 text-sm text-text',
    'placeholder:text-muted',
    'outline-none transition-colors duration-150',
    'focus:border-accent focus:ring-2 focus:ring-accent/30',
    'disabled:cursor-not-allowed disabled:opacity-50',
    className,
  ]
    .filter(Boolean)
    .join(' ');
  return <input className={classes} {...props} />;
}

export type LabelProps = LabelHTMLAttributes<HTMLLabelElement>;

export function Label({ className, ...props }: LabelProps) {
  const classes = ['block text-sm text-text2', className].filter(Boolean).join(' ');
  return <label className={classes} {...props} />;
}
