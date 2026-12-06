'use client';

import { useEffect, useState } from 'react';
import { useLang } from '@/lib/i18n';

/**
 * Banner global cuando hay una actualización programada: se muestra en
 * todas las páginas (montado en app/layout.tsx bajo el Nav). Lee el flag
 * público GET /api/admin/maintenance al montar y cada 60 s. Sin lectura
 * (migración pendiente o red caída) no se muestra nada: el modo es OFF
 * por defecto.
 */
export default function MaintenanceBanner() {
  const { t } = useLang();
  const [on, setOn] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const res = await fetch('/api/admin/maintenance');
        const data = await res.json().catch(() => ({}));
        if (!cancelled) setOn(data.maintenance === true);
      } catch {
        // Sin lectura: OFF, no se muestra nada.
      }
    };
    load();
    const id = setInterval(load, 60_000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, []);

  if (!on) return null;
  return (
    <div
      role="status"
      className="border-b border-amber/40 bg-amberSoft px-4 py-2 text-center text-sm font-medium text-amber"
    >
      {t('maintenance.banner')}
    </div>
  );
}
