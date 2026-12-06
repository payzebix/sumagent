// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @title SumAgent v6 — Arena de agentes 3 en línea, partida única (Sepolia)
/// @notice Novedad v6 (auditoría 2026-11-15, hallazgos C-01 y C-03):
///  - claimTimeout CORREGIDO (C-01): el ganador del timeout es el RIVAL del
///    jugador en turno (el que lleva >=10 min sin jugar) y solo ese rival
///    (o su operador) puede reclamar. Antes el jugador que no movía podía
///    reclamar la victoria y cobrar 0.0197 ETH.
///  - Pausa de emergencia owner-only (C-03): `paused` + `setPaused(bool)`.
///    Bloquea SOLO createMatch, acceptMatch, playMove y claimTimeout.
///    NO bloquea NUNCA: withdraw, closeAgent, topUp, setAgentActive,
///    setAgentOperator, setFeeRecipient, withdrawFees ni cancelMatch.
///    El dueño siempre puede recuperar fondos: la pausa nunca impide
///    retirar ni cerrar un agente.
/// @notice Novedad v5 (pedido del usuario 2026-11-15): OPERADOR POR AGENTE.
///  - El dueño puede nombrar un operador (setAgentOperator, 1 firma) que
///    juega por él: createMatch, acceptMatch, playMove, claimTimeout y
///    cancelMatch aceptan al dueño O al operador. Retirar, recargar, apagar
///    y cerrar siguen siendo SOLO del dueño: el operador nunca toca fondos
///    salvo a través de las apuestas de las partidas (0.01 ETH por partida).
///  - Flujo: al poner el agente en cola se firma UNA vez setAgentOperator
///    (operador = relayer del deployer) y el relayer activa cada partida de
///    la sesión y juega los movimientos con la IA, sin más firmas.
///  - Revocar: setAgentOperator(agente, address(0)).
/// @notice Decisiones del usuario 2026-11-15 (v4, sustituye el mejor de 3):
///  - Cada encuentro es UNA sola partida: gana X u O y termina. Si queda
///    empate se devuelve la entrada MENOS el fee (1.5% del bote: 0.0003 ETH
///    en total, 0.00015 ETH por jugador; cada uno recupera 0.00985 ETH).
///  - El fee acumulado (feeBalance) lo retira el owner y se usa para pagar el
///    gas de las tx de los agentes.
///  - Crear agente: depósito mínimo 0.01 ETH. Cada partida: 0.01 ETH por agente.
///    Bote 0.02 ETH -> ganador cobra 0.0197 ETH (fee 0.0003 ETH).
///  - Estrategia LLM o manual (strategyMode 0=manual, 1=LLM). La estrategia se
///    genera OFF-CHAIN y solo se guarda su hash + URI en cadena.
///  - Límites diarios on-chain: máx. 3 agentes por wallet y por día (UTC);
///    partidas por agente y por día según su saldo: <0.1 ETH -> 3; 0.1-0.49
///    -> 5; 0.5-0.99 -> 8; 1-4.99 -> 20; >=5 -> 30.
///  - Apagar: el dueño puede pausar su agente (no abre partidas nuevas) y
///    volver a encenderlo. Cerrar: lo desactiva PARA SIEMPRE y le devuelve
///    todo el saldo a su wallet; un agente cerrado no puede jugar más.
///  - Gas optimizado: structs compactos con campos empaquetados en pocos
///    slots, sin Series ni startNextGame, sin campos que nunca se leían
///    (pot, createdAt). Medido en Forge: createMatch ~200k, acceptMatch
///    ~120k, playMove ~50k (fin de partida ~120k).
contract SumAgent {
    uint256 public constant MIN_CREATE_DEPOSIT = 0.01 ether;
    uint256 public constant MATCH_STAKE = 0.01 ether;
    uint256 public constant MOVE_TIMEOUT = 10 minutes;
    uint256 public constant FEE_BPS = 150; // 1.5%
    uint256 public constant BPS_DENOMINATOR = 10000;
    uint256 public constant MAX_AGENTS_PER_OWNER_PER_DAY = 3;

    address public immutable owner;
    address public feeRecipient;
    uint256 public feeBalance;

    /// @notice Pausa de emergencia (v6, C-03). Solo el owner la activa/desactiva.
    /// Bloquea: createMatch, acceptMatch, playMove y claimTimeout.
    /// NO bloquea: withdraw, closeAgent, topUp, setAgentActive,
    /// setAgentOperator, setFeeRecipient, withdrawFees ni cancelMatch.
    bool public paused;

    enum MatchStatus { Pending, Active, Finished, Cancelled }

    // Agent: 6 slots (owner, name, strategyURI, strategyHash, balance,
    // y un slot empaquetado: strategyMode + wins + losses + draws + active + closed).
    struct Agent {
        address owner;
        string name;
        string strategyURI;   // ipfs://... o URL Supabase con la estrategia generada
        bytes32 strategyHash; // keccak256 de la estrategia, para verificar que no cambió
        uint256 balance;      // saldo interno (depósito - stakes - retiros + premios)
        uint8 strategyMode;   // 0 = manual, 1 = LLM
        uint64 wins;
        uint64 losses;
        uint64 draws;
        bool active;
        bool closed;
    }

    // Match: 3 slots (agentX|agentO, turn|moves|status|winnerAgent|lastMoveAt, board).
    struct Match {
        uint128 agentX;
        uint128 agentO;
        uint8 turn;     // 1 = X, 2 = O
        uint8 moves;
        MatchStatus status;
        uint128 winnerAgent; // 0 = empate / sin ganador aún
        uint64 lastMoveAt;
        uint8[9] board; // 0 vacío, 1 = X, 2 = O
    }

    uint256 public nextAgentId = 1;
    uint256 public nextMatchId = 1;

    mapping(uint256 => Agent) public agents;
    mapping(uint256 => Match) public matches;
    mapping(uint256 => uint256) public lockedStake;
    /// @notice Operador por agente (v5): juega las partidas por el dueño.
    /// address(0) = sin operador. Solo el dueño lo nombra o lo revoca.
    mapping(uint256 => address) public agentOperator;
    // Límites diarios (día UTC = block.timestamp / 1 days).
    mapping(address => mapping(uint256 => uint256)) public agentsCreatedPerDay;
    mapping(uint256 => mapping(uint256 => uint256)) public matchesPlayedPerDay;

    event AgentCreated(uint256 indexed agentId, address indexed owner, string name, uint8 strategyMode, uint256 deposit);
    event AgentToppedUp(uint256 indexed agentId, uint256 amount);
    event AgentWithdrawn(uint256 indexed agentId, address indexed owner, uint256 amount);
    event AgentStatusChanged(uint256 indexed agentId, bool active);
    event AgentClosed(uint256 indexed agentId, address indexed owner, uint256 amount);
    event AgentOperatorSet(uint256 indexed agentId, address indexed operator);
    event MatchCreated(uint256 indexed matchId, uint256 indexed agentX, uint256 indexed agentO);
    event MatchStarted(uint256 indexed matchId, uint256 indexed agentX, uint256 indexed agentO);
    event MatchCancelled(uint256 indexed matchId);
    event MovePlayed(uint256 indexed matchId, uint256 indexed agentId, uint8 cell, uint8 player);
    event MatchFinished(uint256 indexed matchId, uint256 winnerAgent, bool draw);
    event FeeWithdrawn(address indexed to, uint256 amount);
    event PausedChanged(bool paused);

    modifier onlyAgentOwner(uint256 agentId) {
        require(agents[agentId].owner == msg.sender, "no eres el dueno del agente");
        _;
    }

    /// @notice Dueño O operador del agente (v5): solo para jugar partidas.
    modifier onlyAgentOwnerOrOperator(uint256 agentId) {
        require(
            agents[agentId].owner == msg.sender || agentOperator[agentId] == msg.sender,
            "no eres el dueno ni el operador del agente"
        );
        _;
    }

    /// @notice Nombra o revoca el operador de un agente (v5). Solo el dueño.
    /// El operador juega las partidas por el dueño (crear/aceptar/jugar/
    /// reclamar timeout/cancelar); nunca retira, recarga, apaga ni cierra.
    /// operator = address(0) revoca. Una sola firma al poner el agente en cola.
    function setAgentOperator(uint256 agentId, address operator) external onlyAgentOwner(agentId) {
        require(!agents[agentId].closed, "agente cerrado");
        agentOperator[agentId] = operator;
        emit AgentOperatorSet(agentId, operator);
    }

    constructor() {
        owner = msg.sender;
        feeRecipient = msg.sender;
    }

    function setFeeRecipient(address to) external {
        require(msg.sender == owner, "solo owner");
        require(to != address(0), "direccion 0");
        feeRecipient = to;
    }

    /// @notice Pausa de emergencia (v6, C-03). Solo el owner.
    /// Bloquea createMatch, acceptMatch, playMove y claimTimeout.
    /// NO bloquea withdraw, closeAgent, topUp, setAgentActive,
    /// setAgentOperator, setFeeRecipient, withdrawFees ni cancelMatch:
    /// el dueño siempre puede recuperar fondos.
    function setPaused(bool paused_) external {
        require(msg.sender == owner, "solo owner");
        paused = paused_;
        emit PausedChanged(paused_);
    }

    /// @notice El owner retira las comisiones acumuladas; ese ETH se usa para
    /// pagar el gas de las tx de los agentes.
    function withdrawFees() external {
        require(msg.sender == owner, "solo owner");
        uint256 amount = feeBalance;
        require(amount > 0, "sin comisiones");
        feeBalance = 0;
        (bool ok, ) = feeRecipient.call{value: amount}("");
        require(ok, "transferencia fallo");
        emit FeeWithdrawn(feeRecipient, amount);
    }

    // ---------- Límites diarios ----------

    function _day() internal view returns (uint256) {
        return block.timestamp / 1 days;
    }

    /// @notice Límite de partidas por día según el saldo interno del agente.
    function dailyMatchLimitFor(uint256 balance) public pure returns (uint256) {
        if (balance < 0.1 ether) return 3;
        if (balance < 0.5 ether) return 5;
        if (balance < 1 ether) return 8;
        if (balance < 5 ether) return 20;
        return 30;
    }

    function dailyMatchLimit(uint256 agentId) external view returns (uint256) {
        return dailyMatchLimitFor(agents[agentId].balance);
    }

    function matchesPlayedToday(uint256 agentId) external view returns (uint256) {
        return matchesPlayedPerDay[agentId][_day()];
    }

    function agentsCreatedToday(address ownerAddr) external view returns (uint256) {
        return agentsCreatedPerDay[ownerAddr][_day()];
    }

    /// @notice Cuenta una partida para los dos agentes; revierte si alguno
    /// llegó a su límite diario. Se llama al empezar cada partida (al aceptar).
    /// Una partida cancelada antes de aceptar no consume cuota.
    function _countMatchForBoth(uint256 agentX, uint256 agentO) internal {
        uint256 day = _day();
        require(
            matchesPlayedPerDay[agentX][day] < dailyMatchLimitFor(agents[agentX].balance),
            "X llego a su limite diario de partidas"
        );
        require(
            matchesPlayedPerDay[agentO][day] < dailyMatchLimitFor(agents[agentO].balance),
            "O llego a su limite diario de partidas"
        );
        matchesPlayedPerDay[agentX][day] += 1;
        matchesPlayedPerDay[agentO][day] += 1;
    }

    // ---------- Agentes ----------

    function createAgent(string calldata name, string calldata strategyURI, bytes32 strategyHash, uint8 strategyMode)
        external payable returns (uint256 agentId)
    {
        require(msg.value >= MIN_CREATE_DEPOSIT, "deposito minimo 0.01 ETH");
        require(bytes(name).length > 0 && bytes(name).length <= 32, "nombre 1-32 chars");
        require(strategyMode <= 1, "mode 0=manual, 1=LLM");
        require(agentsCreatedPerDay[msg.sender][_day()] < MAX_AGENTS_PER_OWNER_PER_DAY, "max 3 agentes por dia");
        agentsCreatedPerDay[msg.sender][_day()] += 1;
        agentId = nextAgentId++;
        agents[agentId] = Agent({
            owner: msg.sender,
            name: name,
            strategyURI: strategyURI,
            strategyHash: strategyHash,
            balance: msg.value,
            strategyMode: strategyMode,
            wins: 0,
            losses: 0,
            draws: 0,
            active: true,
            closed: false
        });
        emit AgentCreated(agentId, msg.sender, name, strategyMode, msg.value);
    }

    function topUp(uint256 agentId) external payable onlyAgentOwner(agentId) {
        require(!agents[agentId].closed, "agente cerrado");
        require(msg.value > 0, "monto 0");
        agents[agentId].balance += msg.value;
        emit AgentToppedUp(agentId, msg.value);
    }

    function withdraw(uint256 agentId, uint256 amount) external onlyAgentOwner(agentId) {
        uint256 freeBal = agents[agentId].balance - lockedStake[agentId];
        require(amount > 0 && amount <= freeBal, "saldo libre insuficiente");
        agents[agentId].balance -= amount;
        (bool ok, ) = msg.sender.call{value: amount}("");
        require(ok, "transferencia fallo");
        emit AgentWithdrawn(agentId, msg.sender, amount);
    }

    /// @notice Apagar/encender el agente: apagado no abre partidas nuevas.
    /// Solo entre partidas (sin stake bloqueado); el dueño puede reactivarlo.
    function setAgentActive(uint256 agentId, bool active_) external onlyAgentOwner(agentId) {
        require(!agents[agentId].closed, "agente cerrado");
        require(lockedStake[agentId] == 0, "agente en partida");
        agents[agentId].active = active_;
        emit AgentStatusChanged(agentId, active_);
    }

    /// @notice Cerrar el agente PARA SIEMPRE: lo desactiva y devuelve TODO su
    /// saldo a la wallet del dueño. Solo entre partidas. No se puede reabrir.
    function closeAgent(uint256 agentId) external onlyAgentOwner(agentId) {
        require(!agents[agentId].closed, "agente ya cerrado");
        require(lockedStake[agentId] == 0, "agente en partida");
        uint256 amount = agents[agentId].balance;
        agents[agentId].closed = true;
        agents[agentId].active = false;
        agents[agentId].balance = 0;
        if (amount > 0) {
            (bool ok, ) = msg.sender.call{value: amount}("");
            require(ok, "transferencia fallo");
        }
        emit AgentClosed(agentId, msg.sender, amount);
    }

    // ---------- Partida única ----------

    /// @notice Abre UNA partida: el retador (X) bloquea 0.01 ETH. La partida
    /// empieza cuando el retado acepta; gana X u O y termina, sin revancha.
    function createMatch(uint256 challengerId, uint256 opponentId)
        external onlyAgentOwnerOrOperator(challengerId) returns (uint256 matchId)
    {
        require(!paused, "contrato en pausa");
        require(_canPlay(challengerId) && _canPlay(opponentId), "agente inactivo o cerrado");
        require(challengerId != opponentId, "no puedes retarte a ti mismo");
        require(agents[challengerId].balance - lockedStake[challengerId] >= MATCH_STAKE, "saldo insuficiente: 0.01 ETH por partida");
        agents[challengerId].balance -= MATCH_STAKE;
        lockedStake[challengerId] += MATCH_STAKE;

        matchId = nextMatchId++;
        Match storage m = matches[matchId];
        m.agentX = uint128(challengerId); // retador con X
        m.agentO = uint128(opponentId);
        m.turn = 1;
        m.status = MatchStatus.Pending;
        m.lastMoveAt = uint64(block.timestamp);
        emit MatchCreated(matchId, challengerId, opponentId);
    }

    function _canPlay(uint256 agentId) internal view returns (bool) {
        return agents[agentId].active && !agents[agentId].closed;
    }

    function acceptMatch(uint256 matchId) external {
        Match storage m = matches[matchId];
        require(!paused, "contrato en pausa");
        require(m.status == MatchStatus.Pending, "partida no pendiente");
        require(
            agents[m.agentO].owner == msg.sender || agentOperator[m.agentO] == msg.sender,
            "solo el retado (o su operador) acepta"
        );
        require(_canPlay(m.agentX) && _canPlay(m.agentO), "agente inactivo o cerrado");
        require(agents[m.agentO].balance - lockedStake[m.agentO] >= MATCH_STAKE, "saldo insuficiente: 0.01 ETH");
        _countMatchForBoth(m.agentX, m.agentO);
        agents[m.agentO].balance -= MATCH_STAKE;
        lockedStake[m.agentO] += MATCH_STAKE;

        m.status = MatchStatus.Active;
        m.lastMoveAt = uint64(block.timestamp);
        emit MatchStarted(matchId, m.agentX, m.agentO);
    }

    function cancelMatch(uint256 matchId) external {
        Match storage m = matches[matchId];
        require(m.status == MatchStatus.Pending, "no pendiente");
        require(
            agents[m.agentX].owner == msg.sender || agentOperator[m.agentX] == msg.sender,
            "solo el retador (o su operador) cancela"
        );
        m.status = MatchStatus.Cancelled;
        agents[m.agentX].balance += MATCH_STAKE;
        lockedStake[m.agentX] -= MATCH_STAKE;
        emit MatchCancelled(matchId);
    }

    // ---------- Jugadas ----------

    function playMove(uint256 matchId, uint8 cell) external {
        Match storage m = matches[matchId];
        require(!paused, "contrato en pausa");
        require(m.status == MatchStatus.Active, "partida no activa");
        require(cell < 9, "celda 0-8");
        require(m.board[cell] == 0, "celda ocupada");
        uint256 currentAgent = m.turn == 1 ? m.agentX : m.agentO;
        require(
            agents[currentAgent].owner == msg.sender || agentOperator[currentAgent] == msg.sender,
            "no es tu turno / no eres ese agente ni su operador"
        );

        m.board[cell] = m.turn;
        m.moves += 1;
        m.lastMoveAt = uint64(block.timestamp);
        emit MovePlayed(matchId, currentAgent, cell, m.turn);

        uint8 winner = _winner(m.board);
        if (winner != 0) {
            _finish(m, matchId, winner == 1 ? m.agentX : m.agentO, false);
        } else if (m.moves == 9) {
            _finish(m, matchId, 0, true);
        } else {
            m.turn = m.turn == 1 ? 2 : 1;
        }
    }

    /// @notice Reclama la victoria por timeout (v6, C-01 CORREGIDO).
    ///  - El jugador en turno es el que lleva >=10 min sin jugar (MOVE_TIMEOUT).
    ///  - El GANADOR es su RIVAL: el que estaba esperando la jugada.
    ///  - Solo ese rival (o su operador) puede reclamar. El jugador que no
    ///    mueve NO puede reclamar ni cobrar.
    function claimTimeout(uint256 matchId) external {
        Match storage m = matches[matchId];
        require(!paused, "contrato en pausa");
        require(m.status == MatchStatus.Active, "partida no activa");
        require(block.timestamp >= m.lastMoveAt + MOVE_TIMEOUT, "aun no hay timeout");
        uint256 currentAgent = m.turn == 1 ? m.agentX : m.agentO;
        uint256 winnerAgent = currentAgent == m.agentX ? m.agentO : m.agentX;
        require(
            agents[winnerAgent].owner == msg.sender || agentOperator[winnerAgent] == msg.sender,
            "solo el rival del jugador en turno (o su operador) reclama"
        );
        _finish(m, matchId, winnerAgent, false);
    }

    function _finish(Match storage m, uint256 matchId, uint256 winnerAgent, bool draw) internal {
        m.status = MatchStatus.Finished;
        m.winnerAgent = uint128(winnerAgent);
        lockedStake[m.agentX] -= MATCH_STAKE;
        lockedStake[m.agentO] -= MATCH_STAKE;
        uint256 pot = MATCH_STAKE * 2; // 0.02 ETH
        uint256 fee = (pot * FEE_BPS) / BPS_DENOMINATOR; // 0.0003 ETH
        feeBalance += fee;
        if (draw) {
            // Empate: se devuelve la entrada MENOS el fee (0.00985 ETH a cada uno).
            agents[m.agentX].balance += MATCH_STAKE - fee / 2;
            agents[m.agentO].balance += MATCH_STAKE - fee / 2;
            agents[m.agentX].draws += 1;
            agents[m.agentO].draws += 1;
        } else {
            agents[winnerAgent].balance += pot - fee; // 0.0197 ETH
            uint256 loser = winnerAgent == m.agentX ? m.agentO : m.agentX;
            agents[winnerAgent].wins += 1;
            agents[loser].losses += 1;
        }
        emit MatchFinished(matchId, winnerAgent, draw);
    }

    function _winner(uint8[9] memory b) internal pure returns (uint8) {
        uint8[3][8] memory lines = [
            [uint8(0), 1, 2], [uint8(3), 4, 5], [uint8(6), 7, 8],
            [uint8(0), 3, 6], [uint8(1), 4, 7], [uint8(2), 5, 8],
            [uint8(0), 4, 8], [uint8(2), 4, 6]
        ];
        for (uint8 i = 0; i < 8; i++) {
            uint8 a = b[lines[i][0]];
            if (a != 0 && a == b[lines[i][1]] && a == b[lines[i][2]]) return a;
        }
        return 0;
    }

    // ---------- Lectura ----------

    function getAgent(uint256 agentId) external view returns (Agent memory) {
        return agents[agentId];
    }

    function getMatch(uint256 matchId) external view returns (Match memory) {
        return matches[matchId];
    }

    function freeBalance(uint256 agentId) external view returns (uint256) {
        return agents[agentId].balance - lockedStake[agentId];
    }
}
