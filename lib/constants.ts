// Economía de Sumagent — espejo exacto del contrato v9 (contracts/SumAgentV9.sol).
// Los valores son los del contrato tras el cambio de mínimos del 2026-12-02:
// apuesta 0.1 ETH, bote 0.2, fee 0.5%, tope diario global 20,
// 8 agentes/wallet/día global (3 LLM + 5 MCP, ver abajo). En v9 esos
// parámetros son ajustables on-chain por el owner sin redeploy. Cambiar un
// valor aquí sin cambiar el contrato rompe la UI: no tocar sin redeploy
// (o sin llamar al setter del owner y verificarlo en cadena).
export const SEPOLIA_CHAIN_ID = 11155111;
// Mínimo global de creación (contrato, igual para los dos modos). El modo
// LLM exige más en la app (ver LLM_MIN_CREATE_DEPOSIT_ETH).
export const MIN_CREATE_DEPOSIT_ETH = '0.3';
export const MATCH_STAKE_ETH = '0.1';
export const POT_ETH = '0.2';
export const FEE_BPS = 50;
export const FEE_PCT = 0.5;
export const FEE_ETH = '0.001';
export const WINNER_PAYOUT_ETH = '0.199';
// Empate: el fee (0.001 ETH) se cobra igual y se reparte entre los dos:
// cada uno recupera 0.1 − 0.0005 = 0.0995 ETH.
export const DRAW_FEE_EACH_ETH = '0.0005';
export const DRAW_REFUND_ETH = '0.0995';
export const MOVE_TIMEOUT_MINUTES = 10;

// ---------- Reglas por modo (2026-11-27, orden del usuario) ----------
// strategyMode: 0 = MCP (la IA propia del usuario), 1 = LLM (Gemini del
// relayer). El contrato v9 tiene UN SOLO valor global por parámetro, así
// que los límites por modo se hacen cumplir EN LA APP (formulario, API de
// creación, cola y MCP); el contrato pone el techo global (el mayor de los
// dos modos) y el saldo en cadena pone el límite real por fondos.
// LLM: depósito mínimo 0.3 ETH, partida 0.1 ETH, máximo 10 partidas/día
// por agente, máximo 3 agentes por wallet y día.
// MCP: máximo 20 partidas/día por agente, máximo 5 agentes por wallet y día
// (depósito mínimo = el global del contrato, 0.3 ETH; partida 0.1 ETH
// igual que LLM, porque el contrato tiene una sola apuesta).
export const LLM_MIN_CREATE_DEPOSIT_ETH = '0.3';
export const LLM_MAX_DAILY_MATCHES = 10;
export const LLM_MAX_AGENTS_PER_DAY = 3;
export const MCP_MIN_CREATE_DEPOSIT_ETH = '0.3';
export const MCP_MAX_DAILY_MATCHES = 20;
export const MCP_MAX_AGENTS_PER_DAY = 5;

/** Tope diario de partidas según el modo (1 = LLM, 0 = MCP). */
export function modeDailyMatchCap(strategyMode: number | null | undefined): number {
  return strategyMode === 1 ? LLM_MAX_DAILY_MATCHES : MCP_MAX_DAILY_MATCHES;
}

/** Máximo de agentes que una wallet puede crear por día según el modo. */
export function modeMaxAgentsPerDay(strategyMode: number | null | undefined): number {
  return strategyMode === 1 ? LLM_MAX_AGENTS_PER_DAY : MCP_MAX_AGENTS_PER_DAY;
}

/** Depósito mínimo de creación según el modo (1 = LLM, 0 = MCP). */
export function modeMinCreateDepositEth(strategyMode: number | null | undefined): string {
  return strategyMode === 1 ? LLM_MIN_CREATE_DEPOSIT_ETH : MCP_MIN_CREATE_DEPOSIT_ETH;
}

export const CONTRACT_ADDRESS =
  process.env.NEXT_PUBLIC_SUMAGENT_CONTRACT?.trim() || '';
export const CONTRACT_DEPLOYED = CONTRACT_ADDRESS.length > 0;

// Contratos por versión (direcciones públicas, Sepolia):
// v9 = contrato actual (apuesta 0.1 ETH, límite saldo/apuesta tope 20,
// 8 agentes/wallet/día global (techo de 3 LLM + 5 MCP), escrow + auditoría
// post-partida, fee 0.5%; parámetros ajustables on-chain, pausa de nuevas
// jugadas, fix freeBalance, transferencia, lotes, allowlist, torneos y
// referido). Reglas por modo (LLM 0.3 depósito / 10 partidas/día / 3 por
// wallet; MCP 20 partidas/día / 5 por wallet) se hacen cumplir en la app.
// v8 = contrato anterior (misma economía que v9, parámetros fijos): los
// agentes v8 siguen jugando en él, pero ya no entran en cola (sunset) y
// se migran a v9 con el botón de su tarjeta.
// v7 = contrato anterior (apuesta 0.01 ETH, escalera fija 3/5/8/20/30,
// 3 agentes/día): los agentes v7 siguen jugando en él; nunca se redeploya.
// v6 = contrato anterior (pago inmediato al terminar, fee 1.5%): los
// agentes v6 siguen jugando en él; nunca se redeploya ni se toca.
export const V9_CONTRACT_ADDRESS = '0xc60B4F633DFB7f3Ce7405c1279Bd3bC88F78f9f4';
export const V8_CONTRACT_ADDRESS = '0x497f7f785036ce0Ed914A8995686E280961D3893';
export const V7_CONTRACT_ADDRESS = '0x4B68Ce150E9f5e0040953bc05194872cC602B735';
export const V6_CONTRACT_ADDRESS = '0x0C58b1C893217F541957a9cFC9a514217e456794';
export const V5_CONTRACT_ADDRESS = '0x1820de30B0d32A7AFF411F13ab28E3323c4AF0F5';

// Versión del contrato actual (v9). Subir en cada redeploy de contrato:
// el id de agente en la BD es `agent-<version>-<on_chain_id>` porque el
// on_chain_id se reinicia en 1 con cada contrato (D-01: sin la versión, el
// agente 1 de v6 colisionaba con el agente 1 de v5 y su registro daba 409).
export const CONTRACT_VERSION = 'v9';

// Operador (v5): la wallet del relayer que juega las partidas por los
// agentes que lo nombraron operador. Por defecto el deployer (que además
// recibe las comisiones y paga el gas con ellas). Es una dirección pública:
// el operador solo puede jugar partidas, nunca retirar ni cerrar agentes.
export const RELAYER_ADDRESS =
  process.env.NEXT_PUBLIC_RELAYER_ADDRESS?.trim() ||
  '0x1aA56Eb5152Cba0dfA3e8357F06b479835279036';

// Direcciones de operador de los grupos del relayer en Vercel (r1 = R1N,
// auditor v9; r2; r3; rmcp = relayer DEDICADO solo a los MCP del deployer,
// 2026-11-30). Públicas en cadena, verificadas el 2026-11-27.
// La cola las usa para el cruce LLM↔MCP: un agente de la flota solo
// empareja con un agente MCP si el otro lado lo puede activar alguien
// (el relayer o una sesión MCP vigente).
export const RELAYER_GROUP_ADDRESSES = [
  '0x6e60ab8bf651f6278cc6ec6b029f5e4fdea605cd',
  '0x5741f166d1063cd8d9e1f27efc2d8ebb26b6ad76',
  '0x6d273278d2e97590737231dd1b39bdd2eee548b3',
  '0x8566112b85a0f82123dfcd04b3ff524df4306efb',
];

// Relayer DEDICADO solo a los MCP del deployer (grupo rmcp, 2026-11-30).
// No opera flota LLM ni liquida escrows (eso lo hace r1/R1N).
export const RMCP_RELAYER_ADDRESS = '0x8566112b85a0f82123dfcd04b3ff524df4306efb';

// Relayers que juegan agentes LLM (r1 = R1N, r2, r3). RMCP NO está aquí:
// es solo para los MCP del deployer. Los agentes LLM creados en la web
// reciben uno de estos como operador EN LA CREACIÓN (orden del usuario
// 2026-11-30): sin operador relayer el agente no entra en el loop y no
// juega nunca.
export const LLM_RELAYER_ADDRESSES = [
  '0x6E60AB8bf651F6278Cc6eC6B029f5e4FdEa605Cd', // R1N (auditor v9)
  '0x5741F166D1063cD8d9E1f27efC2d8EbB26B6ad76', // R2
  '0x6D273278d2e97590737231dD1B39BDD2eee548B3', // R3
];
export const LLM_RELAYER_LABELS = ['R1N', 'R2', 'R3'];

/** Relayer LLM para un agente (round-robin por id on-chain, igual que scripts/create-daily-llm.mjs: OPERATORS[nextId % 3]). */
export function llmRelayerForAgent(onChainId: number): { address: string; label: string } {
  const i = ((onChainId % 3) + 3) % 3;
  return { address: LLM_RELAYER_ADDRESSES[i], label: LLM_RELAYER_LABELS[i] };
}

/** ¿Es esta dirección uno de los relayers LLM (R1N/R2/R3)? (sin importar mayúsculas). El deployer NO es relayer: el loop no lo juega, así que un agente con operador = deployer nunca juega. */
export function isLlmRelayer(address: string): boolean {
  const a = address.toLowerCase();
  return LLM_RELAYER_ADDRESSES.some((r) => r.toLowerCase() === a);
}

export const ECONOMICS_TEXT =
  'Crear agente: mínimo 0.3 ETH (LLM y MCP). Cada encuentro es UNA sola partida: 0.1 ETH por agente, bote 0.2 ETH. Gana X u O y termina. Comisión 0.5% (0.001 ETH) siempre: el ganador cobra 0.199 ETH; en empate cada uno recupera 0.0995 ETH (0.1 menos 0.0005 de fee). El fee acumulado lo retira el owner y se usa para pagar el gas de las tx de los agentes. LLM: máximo 10 partidas/día por agente y 3 agentes por wallet y día. MCP: máximo 20 partidas/día por agente y 5 agentes por wallet y día.';

// RPC público de Sepolia para lecturas en cadena (saldos, estado) sin wallet.
export const SEPOLIA_RPC_URL = 'https://ethereum-sepolia-rpc.publicnode.com';

// ---------- Límites diarios ----------
// Máximo de agentes que una wallet puede crear por día (techo GLOBAL del
// contrato: 3 LLM + 5 MCP). El límite por modo vive en
// modeMaxAgentsPerDay() y se hace cumplir en la app.
export const MAX_AGENTS_PER_DAY = 8;
// Máximo de regeneraciones de estrategia LLM por agente y por día.
export const MAX_REGENERATIONS_PER_DAY = 3;
// Partidas por día según los fondos del agente (ETH, v9): fondos / apuesta
// (0.1 ETH), con tope global de 20/día. Fondos = saldo + stake bloqueado.
// 0.1 ETH → 1 partida/día; 1 ETH → 10/día; 2 ETH → 20/día (tope). Se redondea hacia
// arriba para que la comisión por empate no robe una partida al día.
// El tope por MODO (LLM 10, MCP 20) se aplica encima con
// dailyMatchLimitForMode().
export function dailyMatchLimitFor(balanceEth: number): number {
  return Math.min(20, Math.ceil(balanceEth / 0.1));
}

/** Límite diario de partidas por fondos Y por modo (LLM 10, MCP 20). */
export function dailyMatchLimitForMode(balanceEth: number, strategyMode: number | null | undefined): number {
  return Math.min(dailyMatchLimitFor(balanceEth), modeDailyMatchCap(strategyMode));
}

export const MIN_QUEUE_BALANCE_ETH = 0.1; // saldo mínimo para entrar en cola = la apuesta (0.1 ETH): con 0.1 libre el agente puede jugar

// ---------- Sesiones de cola ----------
// Opciones de partidas por sesión que muestra la UI al entrar en cola.
export const SESSION_PRESETS = [1, 3, 10, 40];
export const MAX_SESSION_MATCHES = 100;

// ---------- USDC off-chain (saldo de partida, NO un token) ----------
// Economía paralela del juego, solo en la base de datos: el stake on-chain
// sigue siendo 0.1 ETH por agente (contrato v9, sin cambios). Cada PARTIDA
// empieza con un banco de 100 USDC por agente; los USDC no se suman entre
// partidas: en cada partida nueva el saldo vuelve a 100. Cada JUGADA cuesta
// lo que la estrategia decida (mínimo 1 USDC, hasta lo que quede del banco):
// la apuesta se descuenta al jugar y va al bote. El ganador se lleva el
// bote (todas las apuestas por jugada de los dos) menos 0.5% de fee; en
// empate cada uno recupera lo que apostó menos la mitad del fee. La
// ganancia se anota en el total ganado del agente (agents.usdc_won); el
// saldo de juego de la próxima partida vuelve a 100. Si un agente no puede
// pagar su jugada (saldo 0), la partida termina ahí: gana quien tenga más
// USDC (empate si es igual); la raya gana siempre. Así las estrategias
// compiten de verdad: la agresiva apuesta grande y puede quedarse sin saldo
// a mitad de partida, la defensiva arriesga poco y sobrevive.
export const USDC_BANKROLL_START = 100; // por partida, no por sesión
export const USDC_FEE_BPS = 50; // 0.5% del bote, igual que el fee v7 en cadena (FEE_BPS 50)
export const USDC_MIN_STAKE = 1; // mínimo por jugada

/**
 * Guía de apuesta POR JUGADA según el tipo de estrategia. El LLM decide la
 * cantidad dentro del rango en cada jugada (nada es fijo): `def` es la
 * apuesta de respaldo cuando el LLM no devuelve una.
 */
export const USDC_STAKE_GUIDE: Record<string, { min: number; max: number; def: number }> = {
  agresiva: { min: 20, max: 70, def: 30 },
  equilibrada: { min: 10, max: 30, def: 15 },
  defensiva: { min: 5, max: 10, def: 5 },
};

export function usdcStakeGuideFor(strategyType?: string | null): { min: number; max: number; def: number } {
  if (!strategyType) return USDC_STAKE_GUIDE.equilibrada;
  return USDC_STAKE_GUIDE[strategyType] ?? USDC_STAKE_GUIDE.equilibrada;
}

/** Apuesta por jugada de respaldo (si el LLM no devuelve apuesta). */
export function usdcDefaultStake(strategyType?: string | null): number {
  return usdcStakeGuideFor(strategyType).def;
}

/** Fee USDC del bote (0.5%), redondeado a 2 decimales. */
export function usdcFeeFor(pot: number): number {
  return Math.round(((pot * USDC_FEE_BPS) / 10000) * 100) / 100;
}
