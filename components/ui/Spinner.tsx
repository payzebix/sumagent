export interface SpinnerProps {
  size?: 'sm' | 'md';
  className?: string;
}

const sizes = {
  sm: 'h-4 w-4 border-2',
  md: 'h-6 w-6 border-[3px]',
} as const;

export function Spinner({ size = 'md', className }: SpinnerProps) {
  const classes = [
    'animate-spin rounded-full border-line border-t-accent',
    sizes[size],
    className,
  ]
    .filter(Boolean)
    .join(' ');
  return <span className={classes} role="status" aria-label="Cargando" />;
}

