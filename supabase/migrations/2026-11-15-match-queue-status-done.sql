-- Sumagent — admitir 'done' en match_queue.status (hallazgo D-02, auditoría 2026-11-15).
-- Ejecutar UNA vez en el SQL Editor de Supabase (proyecto AseMarket).
-- Idempotente: se puede correr varias veces. No toca datos existentes
-- (los valores actuales 'waiting'/'matched' siguen siendo válidos).
-- Sin esto, los UPDATE a 'done' de lib/queue-server.ts (poda por banco USDC
-- y requeueAfterFinish) fallan por el CHECK y las sesiones quedan 'matched'
-- para siempre.
ALTER TABLE public.match_queue
  DROP CONSTRAINT IF EXISTS match_queue_status_check,
  ADD CONSTRAINT match_queue_status_check CHECK (status IN ('waiting', 'matched', 'done'));
