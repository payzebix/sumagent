-- USDC off-chain (2026-11-15): el USDC NO es un token on-chain, es solo
-- saldo de partida (game balance) en la base de datos. Cada sesión de cola
-- empieza con un banco de 100 USDC; cada partida apuesta según la estrategia
-- del agente (agresiva 70, equilibrada 40, defensiva 20); el ganador se lleva
-- el bote menos 1.5% de fee y en empate cada uno recupera su apuesta menos
-- la mitad del fee. El stake on-chain sigue siendo 0.01 ETH por agente
-- (contrato v5, sin cambios): el USDC es una economía paralela del juego.
-- Idempotente: se puede correr varias veces. No toca datos existentes
-- (las sesiones en curso empiezan con 100 USDC por defecto).
ALTER TABLE match_queue
  ADD COLUMN IF NOT EXISTS usdc_balance NUMERIC NOT NULL DEFAULT 100;
ALTER TABLE matches
  ADD COLUMN IF NOT EXISTS bet_x_usdc NUMERIC;
ALTER TABLE matches
  ADD COLUMN IF NOT EXISTS bet_o_usdc NUMERIC;
