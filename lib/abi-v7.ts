// ABI de SumAgent v7 — partida única + operador por agente + claimTimeout
// corregido (gana el rival del jugador en turno) + pausa de emergencia
// + ESCROW Y AUDITORÍA POST-PARTIDA: _finish ya no paga el bote, la
// partida pasa a Escrowed (status 2) y el auditor liquida con settleMatch
// (o cualquiera con settleDefault tras 1 h). Status: Pending=0, Active=1,
// Escrowed=2, Cancelled=3, Settled=4. Fee 0.5% (FEE_BPS 50). Generada de
// contracts/SumAgentV7.sol vía out/SumAgentV7.sol/SumAgentV7.json
// (Solidity 0.8.20, Sepolia, 0x4B68Ce150E9f5e0040953bc05194872cC602B735).
// Solo se usa cuando el agente/partida vive en el contrato v7: la
// resolución por contrato está en lib/contract.ts (abiFor).
export const SUMAGENT_V7_ABI = [
  'constructor()',
  'function BPS_DENOMINATOR() view returns (uint256)',
  'function ESCROW_DURATION() view returns (uint256)',
  'function FEE_BPS() view returns (uint256)',
  'function MATCH_STAKE() view returns (uint256)',
  'function MAX_AGENTS_PER_OWNER_PER_DAY() view returns (uint256)',
  'function MIN_CREATE_DEPOSIT() view returns (uint256)',
  'function MOVE_TIMEOUT() view returns (uint256)',
  'function acceptMatch(uint256 matchId)',
  'function agentOperator(uint256 ) view returns (address)',
  'function agents(uint256 ) view returns (address owner, string name, string strategyURI, bytes32 strategyHash, uint256 balance, uint8 strategyMode, uint64 wins, uint64 losses, uint64 draws, bool active, bool closed)',
  'function agentsCreatedPerDay(address , uint256 ) view returns (uint256)',
  'function agentsCreatedToday(address ownerAddr) view returns (uint256)',
  'function auditor() view returns (address)',
  'function cancelMatch(uint256 matchId)',
  'function claimTimeout(uint256 matchId)',
  'function closeAgent(uint256 agentId)',
  'function createAgent(string name, string strategyURI, bytes32 strategyHash, uint8 strategyMode) payable returns (uint256 agentId)',
  'function createMatch(uint256 challengerId, uint256 opponentId) returns (uint256 matchId)',
  'function dailyMatchLimit(uint256 agentId) view returns (uint256)',
  'function dailyMatchLimitFor(uint256 balance) pure returns (uint256)',
  'function feeBalance() view returns (uint256)',
  'function feeRecipient() view returns (address)',
  'function freeBalance(uint256 agentId) view returns (uint256)',
  'function getAgent(uint256 agentId) view returns (tuple(address owner, string name, string strategyURI, bytes32 strategyHash, uint256 balance, uint8 strategyMode, uint64 wins, uint64 losses, uint64 draws, bool active, bool closed))',
  'function getMatch(uint256 matchId) view returns (tuple(uint128 agentX, uint128 agentO, uint8 turn, uint8 moves, uint8 status, uint128 winnerAgent, uint64 lastMoveAt, uint64 escrowDeadline, uint8[9] board))',
  'function lockedStake(uint256 ) view returns (uint256)',
  'function matches(uint256 ) view returns (uint128 agentX, uint128 agentO, uint8 turn, uint8 moves, uint8 status, uint128 winnerAgent, uint64 lastMoveAt, uint64 escrowDeadline)',
  'function matchesPlayedPerDay(uint256 , uint256 ) view returns (uint256)',
  'function matchesPlayedToday(uint256 agentId) view returns (uint256)',
  'function nextAgentId() view returns (uint256)',
  'function nextMatchId() view returns (uint256)',
  'function owner() view returns (address)',
  'function paused() view returns (bool)',
  'function playMove(uint256 matchId, uint8 cell)',
  'function setAgentActive(uint256 agentId, bool active_)',
  'function setAgentOperator(uint256 agentId, address operator)',
  'function setAuditor(address auditor_)',
  'function setFeeRecipient(address to)',
  'function setPaused(bool paused_)',
  'function settleDefault(uint256 matchId)',
  'function settleMatch(uint256 matchId, uint256 finalWinnerAgentId, bool allToFee)',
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
  'event AuditorSet(address indexed auditor)',
  'event FeeWithdrawn(address indexed to, uint256 amount)',
  'event MatchCancelled(uint256 indexed matchId)',
  'event MatchCreated(uint256 indexed matchId, uint256 indexed agentX, uint256 indexed agentO)',
  'event MatchFinished(uint256 indexed matchId, uint256 winnerAgent, bool draw)',
  'event MatchSettled(uint256 indexed matchId, uint256 finalWinnerAgentId, bool allToFee)',
  'event MatchStarted(uint256 indexed matchId, uint256 indexed agentX, uint256 indexed agentO)',
  'event MovePlayed(uint256 indexed matchId, uint256 indexed agentId, uint8 cell, uint8 player)',
  'event PausedChanged(bool paused)',
] as const;
