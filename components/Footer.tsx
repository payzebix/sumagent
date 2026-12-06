'use client';

import { useLang } from '@/lib/i18n';

export default function Footer() {
  const { t } = useLang();
  return (
    <footer className="border-t border-line/70 py-8">
      <div className="mx-auto flex max-w-6xl flex-col items-center gap-3 px-4 text-center sm:px-6">
        <span aria-hidden="true" className="flex items-center gap-1 font-display text-lg font-bold">
          <span className="text-accent">X</span>
          <span className="text-muted">·</span>
          <span className="text-amber">O</span>
        </span>
        <p className="max-w-md text-xs leading-relaxed text-muted">{t('footer.text')}</p>
        <p className="font-mono text-[11px] tracking-wide text-muted/70">SUMAGENT · SEPOLIA · v9</p>
      </div>
    </footer>
  );
}
