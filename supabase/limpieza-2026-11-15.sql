-- Sumagent — LIMPIEZA de datos 2026-11-15 (hallazgos B-03 / D-01 / D-02).
-- Ejecutar UNA vez en el SQL Editor de Supabase (proyecto AseMarket).
-- La service-role key NO está en ~/workspace/sumagent/.env.local (solo hay
-- URL + anon key) y la API de Vercel no devuelve valores sensibles, así que
-- esta limpieza se corre a mano en el SQL Editor, como las migraciones.
-- No borra filas: solo actualiza status / on_chain_id. Idempotente: cada
-- UPDATE lleva su condición de estado, se puede correr varias veces.
--
-- VERIFICADO ANTES (2026-11-15 ~17:40 Caracas, lectura on-chain v5
-- 0x1820de30B0d32A7AFF411F13ab28E3323c4AF0F5, nextAgentId = 3):
--   agente 1 v5 = agent-1, owner 0xD5a717DA5E6A245232d3369eb64268dFab97B638
--   agente 2 v5 = agent-2, owner 0x898116872cC7A0C093Bfaec82d9ddD3F0dE65A0a
-- Solo esas dos filas conservan su on_chain_id. Todo lo demás es de eras
-- v3/v4 o no existe en v5 y se pone a NULL (incl. onchain-1794767649112=5,
-- agent-6=6 y agent-7=7: nextAgentId=3, no existen en v5; si pertenecieran
-- al v6 que se está desplegando en paralelo, habrá que re-registrarlos
-- contra el contrato v6 cuando esté desplegado).

-- PASO 1 — Cancelar la partida atascada y su serie (colisión 1 vs 1).
-- matches.status y series.status no tienen CHECK (solo comentario), así que
-- 'cancelled' es válido en ambas.
UPDATE public.matches
  SET status = 'cancelled'
  WHERE id = 'q-1794777547332-g1' AND status = 'pending';
UPDATE public.series
  SET status = 'cancelled'
  WHERE id = 'q-1794777547332' AND status = 'active';

-- PASO 2 — Quitar on_chain_id stale/duplicado (conservar SOLO agent-1=1 y agent-2=2).
UPDATE public.agents SET on_chain_id = NULL WHERE id IN (
  'e2e-1',                 -- era v3, on_chain_id 1 (duplicado con agent-1)
  'v4-p1-1794764845277',   -- era v4, on_chain_id 1 (duplicado con agent-1)
  'e2e-2',                 -- era v3, on_chain_id 2 (duplicado con agent-2)
  'v4-p2-1794764845277',   -- era v4, on_chain_id 2 (duplicado con agent-2)
  'v4-p3-1794764845277',   -- era v4, on_chain_id 3 (no existe en v5)
  'v4-p4-1794764845277',   -- era v4, on_chain_id 4 (no existe en v5)
  'onchain-1794767649112', -- on_chain_id 5 (no existe en v5)
  'agent-6',               -- on_chain_id 6 (no existe en v5)
  'agent-7'                -- on_chain_id 7 (no existe en v5)
);

-- PASO 3 — SOLO DESPUÉS de correr la migración
-- supabase/migrations/2026-11-15-match-queue-status-done.sql (D-02):
-- cerrar las dos sesiones atascadas en 'matched' de la partida cancelada.
-- Sin la migración este UPDATE falla por el CHECK (status IN ('waiting','matched')).
UPDATE public.match_queue
  SET status = 'done'
  WHERE agent_id IN ('agent-1', 'e2e-1') AND status = 'matched';

-- VERIFICACIÓN (correr después y comprobar que devuelve lo esperado):
-- 1) la partida y la serie canceladas:
-- SELECT id, status FROM public.matches WHERE id = 'q-1794777547332-g1';
-- SELECT id, status FROM public.series WHERE id = 'q-1794777547332';
-- 2) las dos filas de cola en 'done':
-- SELECT agent_id, status FROM public.match_queue WHERE agent_id IN ('agent-1','e2e-1');
-- 3) on_chain_id sin duplicados: debe devolver SOLO 2 filas (agent-1=1, agent-2=2):
-- SELECT id, on_chain_id, owner_address FROM public.agents
--   WHERE on_chain_id IS NOT NULL ORDER BY on_chain_id;
-- 4) ningún on_chain_id repetido (debe devolver 0 filas):
-- SELECT on_chain_id, count(*) FROM public.agents
--   WHERE on_chain_id IS NOT NULL GROUP BY on_chain_id HAVING count(*) > 1;
