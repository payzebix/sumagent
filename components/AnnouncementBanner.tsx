'use client';

import { useEffect, useState } from 'react';
import { useLang } from '@/lib/i18n';

/**
 * Banner de anuncio (una sola vez por usuario): avisa el cambio de mínimos
 * del 2026-12-02 (apuesta 0.1 ETH, creación 0.3 ETH). Se muestra en todas
 * las páginas (montado en app/layout.tsx bajo el Nav) hasta que el usuario
 * lo cierra; el cierre queda guardado en localStorage con una clave
 * versionada, así que no vuelve a aparecer. Para un próximo anuncio, cambiar
 * ANNOUNCEMENT_KEY por una clave nueva.
 */
const ANNOUNCEMENT_KEY = 'sumagent-announcement-2026-12-02-minimums';

export default function AnnouncementBanner() {
  const { t } = useLang();
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    try {
      if (window.localStorage.getItem(ANNOUNCEMENT_KEY) !== '1') setVisible(true);
    } catch {
      setVisible(true);
    }
  }, []);

  if (!visible) return null;

  const dismiss = () => {
    try {
      window.localStorage.setItem(ANNOUNCEMENT_KEY, '1');
    } catch {
      // Sin localStorage: solo se oculta en esta sesión.
    }
    setVisible(false);
  };

  return (
    <div
      role="status"
      className="border-b border-amber/40 bg-amberSoft px-4 py-2.5"
    >
      <div className="mx-auto flex max-w-6xl items-center justify-center gap-3 text-center text-sm font-medium text-amber">
        <span className="min-w-0">{t('announcement.minimums20261202')}</span>
        <button
          type="button"
          onClick={dismiss}
          aria-label={t('announcement.dismiss')}
          className="shrink-0 rounded-md border border-amber/40 px-2 py-0.5 text-xs font-semibold text-amber transition hover:bg-amber/10"
        >
          ✕
        </button>
      </div>
    </div>
  );
}
