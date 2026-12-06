// ---------- SumAgent v7 (escrow + auditoría, 2026-11-17) ----------
// Dirección del contrato v7 en Sepolia (desplegado 2026-11-17).
// Es la referencia para elegir ABI por dirección: la dirección de cada
// partida se lee de agents.contract_address, nunca se asume que todo es v7.
export const SUMAGENT_V7_ADDRESS = '0x4B68Ce150E9f5e0040953bc05194872cC602B735';

/** true si la dirección es el contrato v7 (comparación sin checksum). */
export function isV7ContractAddress(address: string | null | undefined): boolean {
  return typeof address === 'string' && address.trim().toLowerCase() === SUMAGENT_V7_ADDRESS.toLowerCase();
}

// ABI de v7: la completa vive en lib/abi-v7.ts (generada del artefacto
// compilado, 0 discrepancias de selectores). Se re-exporta aquí para que
// los importadores existentes (auth-server) no cambien.
export { SUMAGENT_V7_ABI } from './abi-v7';

// ABI de SumAgent v6 — partida única + operador por agente + claimTimeout
// corregido (gana el rival del jugador en turno) + pausa de emergencia,
// copiada de contracts/SumAgent.sol (Solidity 0.8.20, Sepolia).
// Solo se usa cuando NEXT_PUBLIC_SUMAGENT_CONTRACT está configurado.
export const SUMAGENT_ABI = [
  'constructor()',
  'function BPS_DENOMINATOR() view returns (uint256)',
  'function FEE_BPS() view returns (uint256)',
  'function MATCH_STAKE() view returns (uint256)',
  'function MAX_AGENTS_PER_OWNER_PER_DAY() view returns (uint256)',
  'function MIN_CREATE_DEPOSIT() view returns (uint256)',
  'function MOVE_TIMEOUT() view returns (uint256)',
  'function acceptMatch(uint256 matchId)',
  'function agentOperator(uint256 agentId) view returns (address)',
  'function agents(uint256 ) view returns (address, string, string, bytes32, uint256, uint8, uint64, uint64, uint64, bool, bool)',
  'function agentsCreatedPerDay(address , uint256 ) view returns (uint256)',
  'function agentsCreatedToday(address ownerAddr) view returns (uint256)',
  'function cancelMatch(uint256 matchId)',
  'function claimTimeout(uint256 matchId)',
  'function closeAgent(uint256 agentId)',
  'function createAgent(string name, string strategyURI, bytes32 strategyHash, uint8 strategyMode) payable returns (uint256)',
  'function createMatch(uint256 challengerId, uint256 opponentId) returns (uint256)',
  'function dailyMatchLimit(uint256 agentId) view returns (uint256)',
  'function dailyMatchLimitFor(uint256 balance) returns (uint256)',
  'function feeBalance() view returns (uint256)',
  'function feeRecipient() view returns (address)',
  'function freeBalance(uint256 agentId) view returns (uint256)',
  'function getAgent(uint256 agentId) view returns (tuple(address owner, string name, string strategyURI, bytes32 strategyHash, uint256 balance, uint8 strategyMode, uint64 wins, uint64 losses, uint64 draws, bool active, bool closed))',
  'function getMatch(uint256 matchId) view returns (tuple(uint128 agentX, uint128 agentO, uint8 turn, uint8 moves, uint8 status, uint128 winnerAgent, uint64 lastMoveAt, uint8[9] board))',
  'function lockedStake(uint256 ) view returns (uint256)',
  'function matches(uint256 ) view returns (uint128, uint128, uint8, uint8, uint8, uint128, uint64)',
  'function matchesPlayedPerDay(uint256 , uint256 ) view returns (uint256)',
  'function matchesPlayedToday(uint256 agentId) view returns (uint256)',
  'function nextAgentId() view returns (uint256)',
  'function nextMatchId() view returns (uint256)',
  'function owner() view returns (address)',
  'function paused() view returns (bool)',
  'function playMove(uint256 matchId, uint8 cell)',
  'function setAgentActive(uint256 agentId, bool active_)',
  'function setAgentOperator(uint256 agentId, address operator)',
  'function setFeeRecipient(address to)',
  'function setPaused(bool paused_)',
  'function topUp(uint256 agentId) payable',
  'function withdraw(uint256 agentId, uint256 amount)',
  'function withdrawFees()',
  // OJO: en ethers v6 el `indexed` va DESPUÉS del tipo (`uint256 indexed
  // agentId`), no antes. Con `indexed` antes, ethers marca TODOS los
  // eventos como fragmentos inválidos (los ignora en silencio) y parseLog
  // nunca reconoce nada: así se perdió el id on-chain del primer agente
  // creado desde la web (ShadowBear, agente 5, quedó como `onchain-…`
  // sin on_chain_id y la cola lo rechazaba).
  'event AgentClosed(uint256 indexed agentId, address indexed owner, uint256 amount)',
  'event AgentCreated(uint256 indexed agentId, address indexed owner, string name, uint8 strategyMode, uint256 deposit)',
  'event AgentOperatorSet(uint256 indexed agentId, address indexed operator)',
  'event AgentStatusChanged(uint256 indexed agentId, bool active)',
  'event AgentToppedUp(uint256 indexed agentId, uint256 amount)',
  'event AgentWithdrawn(uint256 indexed agentId, address indexed owner, uint256 amount)',
  'event FeeWithdrawn(address indexed to, uint256 amount)',
  'event MatchCancelled(uint256 indexed matchId)',
  'event MatchCreated(uint256 indexed matchId, uint256 indexed agentX, uint256 indexed agentO)',
  'event MatchFinished(uint256 indexed matchId, uint256 winnerAgent, bool draw)',
  'event MatchStarted(uint256 indexed matchId, uint256 indexed agentX, uint256 indexed agentO)',
  'event MovePlayed(uint256 indexed matchId, uint256 indexed agentId, uint8 cell, uint8 player)',
  'event PausedChanged(bool paused)',
] as const;
