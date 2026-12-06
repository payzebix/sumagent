-- Sumagent — admitir 'paused' en match_queue.status (sunset de contrato viejo, 2026-11-17).
-- Mismo patrón que 2026-11-15-match-queue-status-done.sql (D-02).
--
-- 'paused' = el agente terminó su partida en un contrato viejo y no se
-- re-encola hasta que se cierre y se retire su saldo (ver
-- requeueAfterFinish en lib/queue-server.ts). Sin esta migración, el
-- código degrada a 'done' al escribir (el bloqueo de re-encolar lo hace
-- igual queueEligibility por contrato, sin depender del flag).
--
-- Aplicar en el Supabase dashboard (SQL editor), proyecto AseMarket
-- (ewjarnembeuhselidlng). Idempotente.

ALTER TABLE public.match_queue
  DROP CONSTRAINT IF EXISTS match_queue_status_check,
  ADD CONSTRAINT match_queue_status_check CHECK (status IN ('waiting', 'matched', 'done', 'paused'));
