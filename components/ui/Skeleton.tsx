export interface SkeletonProps {
  className?: string;
  lines?: number;
}

export function Skeleton({ className, lines }: SkeletonProps) {
  if (lines !== undefined && lines > 1) {
    return (
      <div className={['space-y-2', className].filter(Boolean).join(' ')} aria-hidden="true">
        {Array.from({ length: lines }, (_, i) => (
          <div key={i} className={['h-4 animate-pulse rounded bg-elevated', i === lines - 1 ? 'w-2/3' : 'w-full'].join(' ')} />
        ))}
      </div>
    );
  }
  return <div className={['animate-pulse rounded bg-elevated', className].filter(Boolean).join(' ')} aria-hidden="true" />;
}

