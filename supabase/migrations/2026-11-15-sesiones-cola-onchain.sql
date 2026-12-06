-- Sesiones de cola + activación on-chain (2026-11-15).
-- Ejecutar UNA vez en el SQL Editor de Supabase (proyecto AseMarket).
-- Idempotente: todo con IF NOT EXISTS.

-- 1) Sesión de cola: cuántas partidas jugará el agente antes de salir
--    de la cola. Al terminar una partida, si played < target y el agente
--    sigue siendo elegible, vuelve a 'waiting' solo; si no, queda 'done'
--    y el dueño puede encolarlo de nuevo con otra cantidad.
ALTER TABLE match_queue
  ADD COLUMN IF NOT EXISTS matches_target INT NOT NULL DEFAULT 1;
ALTER TABLE match_queue
  ADD COLUMN IF NOT EXISTS matches_played INT NOT NULL DEFAULT 0;

-- 2) Id de la partida en el contrato v4: la activación de la cola es
--    on-chain (createMatch del retador + acceptMatch del retado). Sin este
--    id, la partida emparejada solo existe en Supabase y nadie juega.
ALTER TABLE matches
  ADD COLUMN IF NOT EXISTS on_chain_match_id INT;
