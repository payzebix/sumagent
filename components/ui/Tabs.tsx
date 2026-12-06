'use client';

export interface TabItem {
  id: string;
  label: string;
  count?: number;
}

export interface TabsProps {
  tabs: TabItem[];
  activeId: string;
  onChange: (id: string) => void;
  className?: string;
}

/**
 * Tabs simples con botones reales (accesibles por teclado).
 * Solo consume tokens Tailwind del sistema de diseño.
 */
export function Tabs({ tabs, activeId, onChange, className }: TabsProps) {
  return (
    <div
      role="tablist"
      className={`flex gap-1 border-b border-line ${className ?? ''}`}
    >
      {tabs.map((tab) => {
        const active = tab.id === activeId;
        return (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onChange(tab.id)}
            className={`-mb-px border-b-2 px-3 py-2 text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
              active
                ? 'border-accent font-medium text-accent'
                : 'border-transparent text-text2 hover:text-text'
            }`}
          >
            {tab.label}
            {tab.count !== undefined ? (
              <span className="ml-1.5 tabular-nums text-muted">{tab.count}</span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}
