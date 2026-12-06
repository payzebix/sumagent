-- Identidad de agente con versión de contrato (D-01, 2026-11-15).
--
-- El on_chain_id se reinicia en 1 con cada contrato nuevo, así que NO es
-- único global: el agente 1 de v6 colisionaba con el agente 1 de v5
-- (WildJaguar) y el registro en /api/agents devolvía 409 ON_CHAIN_ID_TAKEN,
-- por eso el agente nuevo de v6 no aparecía en la app. La unicidad real es
-- (on_chain_id, contract_address).
--
-- Además, la app ya no puede cerrar agentes viejos sin saber en qué
-- contrato viven: el botón de Cerrar usaba siempre el contrato actual (v6)
-- y closeAgent(2) de v5 revertía en v6 porque ese agente no existe allí.
--
-- Correr UNA vez en el SQL Editor del proyecto AseMarket (Supabase).
-- Idempotente: se puede correr de nuevo sin daño.

ALTER TABLE agents ADD COLUMN IF NOT EXISTS contract_address TEXT;

-- Los dos agentes con on_chain_id viven en v5; el resto ya tiene
-- on_chain_id NULL (eran de v3/v4, limpiados antes) y queda en NULL.
UPDATE agents
SET contract_address = '0x1820de30B0d32A7AFF411F13ab28E3323c4AF0F5'
WHERE id IN ('agent-1', 'agent-2') AND contract_address IS NULL;

-- Unicidad por contrato: el mismo on_chain_id puede existir en v5 y en v6,
-- pero no dos veces en el mismo contrato.
CREATE UNIQUE INDEX IF NOT EXISTS agents_onchain_contract_uidx
  ON agents (on_chain_id, contract_address)
  WHERE on_chain_id IS NOT NULL;
