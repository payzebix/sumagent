// Fechas en la zona del usuario (America/Caracas, UTC-4 sin horario de verano).
// Los límites diarios (agentes creados, regeneraciones, partidas) se cuentan
// por día de Caracas, no por día UTC.

export const CARACAS_TZ = 'America/Caracas';

/** 'YYYY-MM-DD' de hoy en Caracas. */
export function todayCaracas(date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: CARACAS_TZ, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(date);
  return parts; // en-CA ya devuelve YYYY-MM-DD
}

/** ISO del inicio de hoy en Caracas (medianoche Caracas = 04:00 UTC). */
export function startOfTodayCaracasISO(date = new Date()): string {
  const [y, m, d] = todayCaracas(date).split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d, 4, 0, 0)).toISOString();
}
