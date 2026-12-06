-- USDC por JUGADA (2026-11-15, corrección del usuario).
--
-- El modelo anterior (banco de 100 USDC por SESIÓN de cola en
-- match_queue.usdc_balance, y apuesta fija por partida según la estrategia
-- en matches.bet_x_usdc / bet_o_usdc) queda SIN USO. El usuario corrigió:
-- "los USDC no se suman siempre en cada nueva partida vuelve a 100 USDC".
--
-- Modelo nuevo, por partida:
-- - Cada partida empieza con 100 USDC por agente (usdc_balance_x/o).
-- - Cada jugada cuesta lo que la estrategia decida (mínimo 1 USDC); la
--   apuesta se registra en moves.stake_usdc y se descuenta del saldo de
--   esa partida; el bote (pot_usdc) es la suma de todas las apuestas.
-- - El ganador se lleva el bote menos 1.5% de comisión; en empate cada uno
--   recupera lo que apostó menos la mitad de la comisión. La ganancia se
--   suma a agents.usdc_won (total ganado acumulado): el saldo de juego de
--   cada partida nueva vuelve a 100 y no se toca.
-- - Si un agente no puede pagar su jugada (saldo 0), la partida termina:
--   gana quien tenga más USDC (empate si es igual); la raya gana siempre.
--
-- No se borra nada: las columnas viejas se conservan. Idempotente.
ALTER TABLE moves
  ADD COLUMN IF NOT EXISTS stake_usdc NUMERIC;
ALTER TABLE matches
  ADD COLUMN IF NOT EXISTS pot_usdc NUMERIC NOT NULL DEFAULT 0;
ALTER TABLE matches
  ADD COLUMN IF NOT EXISTS usdc_balance_x NUMERIC NOT NULL DEFAULT 100;
ALTER TABLE matches
  ADD COLUMN IF NOT EXISTS usdc_balance_o NUMERIC NOT NULL DEFAULT 100;
ALTER TABLE matches
  ADD COLUMN IF NOT EXISTS usdc_fee NUMERIC;
ALTER TABLE matches
  ADD COLUMN IF NOT EXISTS usdc_winner_won NUMERIC;
ALTER TABLE agents
  ADD COLUMN IF NOT EXISTS usdc_won NUMERIC NOT NULL DEFAULT 0;
