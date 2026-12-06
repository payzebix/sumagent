// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @title SumAgent v8 — Arena de agentes 3 en línea, partida única (Sepolia)
/// @notice Novedad v8 (decisión del usuario 2026-11-18): APUESTA 0.001 ETH.
///  - MATCH_STAKE = 0.001 ether (antes 0.01): cada partida cuesta 0.001 ETH
///    por agente; bote 0.002 ETH; ganador cobra 0.00199 ETH (fee 0.5%);
///    empate devuelve 0.000995 ETH a cada uno.
///  - MIN_CREATE_DEPOSIT sigue 0.01 ETH: con el depósito mínimo se juegan
///    10 partidas/día.
///  - Límite diario (v8): saldo / MATCH_STAKE, con tope de 30/día (antes
///    escalera fija 3/5/8/20/30 por saldo). 0.01 ETH → 10/día; 0.03 ETH → 30/día.
///  - MAX_AGENTS_PER_OWNER_PER_DAY = 5 (antes 3).
///  - Todo lo demás es v7: escrow + auditoría post-partida, fee 0.5%,
///    freeBalance saturado a 0, claimTimeout gana el RIVAL del jugador en
///    turno, pausa de emergencia, operador por agente, día UTC, escrow 1 h.
contract SumAgentV8 {
    uint256 public constant MIN_CREATE_DEPOSIT = 0.01 ether;
    uint256 public constant MATCH_STAKE = 0.001 ether;
    uint256 public constant MOVE_TIMEOUT = 10 minutes;
    uint256 public constant ESCROW_DURATION = 1 hours;
    uint256 public constant FEE_BPS = 50; // 0.5%
    uint256 public constant BPS_DENOMINATOR = 10000;
    uint256 public constant MAX_AGENTS_PER_OWNER_PER_DAY = 5;

    address public immutable owner;
    address public feeRecipient;
    /// @notice Auditor (v7): único que puede liquidar una partida en escrow
    /// con settleMatch. Constructor lo fija en el deployer; el owner lo cambia.
    address public auditor;
    uint256 public feeBalance;

    /// @notice Pausa de emergencia (v6, C-03). Solo el owner la activa/desactiva.
    /// Bloquea: createMatch, acceptMatch, playMove y claimTimeout.
    /// NO bloquea: withdraw, closeAgent, topUp, setAgentActive,
    /// setAgentOperator, setFeeRecipient, withdrawFees ni cancelMatch.
    bool public paused;

    /// @notice v7: Pending=0, Active=1, Escrowed=2, Cancelled=3, Settled=4.
    ///  (v6 tenía Finished=2; el 2 ahora es Escrowed y el 4 es Settled.)
    enum MatchStatus { Pending, Active, Escrowed, Cancelled, Settled }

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

    // Match: 4 slots (agentX|agentO, turn|moves|status|winnerAgent|lastMoveAt,
    // escrowDeadline, board).
    struct Match {
        uint128 agentX;
        uint128 agentO;
        uint8 turn;     // 1 = X, 2 = O
        uint8 moves;
        MatchStatus status;
        uint128 winnerAgent; // 0 = empate / sin ganador aún; en Escrowed es el PROVISIONAL
        uint64 lastMoveAt;
        uint64 escrowDeadline; // v7: 0 si nunca entró en escrow; si no, deadline de settleDefault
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
    event MatchSettled(uint256 indexed matchId, uint256 finalWinnerAgentId, bool allToFee);
    event AuditorSet(address indexed auditor);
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
        auditor = msg.sender;
    }

    /// @notice Cambia el auditor (v7). Solo el owner.
    function setAuditor(address auditor_) external {
        require(msg.sender == owner, "solo owner");
        require(auditor_ != address(0), "direccion 0");
        auditor = auditor_;
        emit AuditorSet(auditor_);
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

    /// @notice Límite de partidas por día según los FONDOS del agente (v8):
    ///  tantas partidas como la apuesta permita (fondos / MATCH_STAKE), con
    ///  tope de 30/día. Fondos = saldo + stake bloqueado (lo que el agente
    ///  tiene comprometido en partidas activas). Con el depósito mínimo
    ///  (0.01 ETH) son 10 partidas/día. Se redondea hacia ARRIBA para que
    ///  la comisión por empate (0.000005 ETH) no robe una partida al día.
    function dailyMatchLimitFor(uint256 balance) public pure returns (uint256) {
        uint256 limit = (balance + MATCH_STAKE - 1) / MATCH_STAKE;
        return limit > 30 ? 30 : limit;
    }

    function dailyMatchLimit(uint256 agentId) external view returns (uint256) {
        return dailyMatchLimitFor(agents[agentId].balance + lockedStake[agentId]);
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
    /// El límite se calcula sobre los FONDOS (saldo + stake bloqueado), no
    /// solo el saldo libre: X ya apostó en createMatch y O aún no; así ambos
    /// se miden con la misma vara (el depósito real del agente).
    function _countMatchForBoth(uint256 agentX, uint256 agentO) internal {
        uint256 day = _day();
        require(
            matchesPlayedPerDay[agentX][day] < dailyMatchLimitFor(agents[agentX].balance + lockedStake[agentX]),
            "X llego a su limite diario de partidas"
        );
        require(
            matchesPlayedPerDay[agentO][day] < dailyMatchLimitFor(agents[agentO].balance + lockedStake[agentO]),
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
        require(agentsCreatedPerDay[msg.sender][_day()] < MAX_AGENTS_PER_OWNER_PER_DAY, "max 5 agentes por dia");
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

    /// @notice Saldo libre SATURADO a 0 (v7): si lockedStake > balance
    /// (puede pasar si se acepta una partida sin chequear saldo libre),
    /// devuelve 0 en vez de revertir con panic. Un agente saturado no puede
    /// abrir partidas ni retirar, pero el resto del contrato sigue vivo.
    function _freeBalance(uint256 agentId) internal view returns (uint256) {
        uint256 bal = agents[agentId].balance;
        uint256 locked = lockedStake[agentId];
        return bal >= locked ? bal - locked : 0;
    }

    function withdraw(uint256 agentId, uint256 amount) external onlyAgentOwner(agentId) {
        uint256 freeBal = _freeBalance(agentId);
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

    /// @notice Abre UNA partida: el retador (X) bloquea 0.001 ETH. La partida
    /// empieza cuando el retado acepta; gana X u O y termina, sin revancha.
    function createMatch(uint256 challengerId, uint256 opponentId)
        external onlyAgentOwnerOrOperator(challengerId) returns (uint256 matchId)
    {
        require(!paused, "contrato en pausa");
        require(_canPlay(challengerId) && _canPlay(opponentId), "agente inactivo o cerrado");
        require(challengerId != opponentId, "no puedes retarte a ti mismo");
        require(_freeBalance(challengerId) >= MATCH_STAKE, "saldo insuficiente: 0.001 ETH por partida");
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
        require(_freeBalance(m.agentO) >= MATCH_STAKE, "saldo insuficiente: 0.001 ETH");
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

    /// @notice v7: _finish ya NO paga el bote ni toca los contadores.
    /// La partida pasa a Escrowed con el ganador PROVISIONAL y un deadline
    /// de 1 hora; el stake queda bloqueado hasta la liquidación. MatchFinished
    /// sigue emitiéndose (con el ganador provisional) para los indexers.
    /// claimTimeout también termina aquí: la auditoría aplica a las jugadas
    /// realmente jugadas.
    function _finish(Match storage m, uint256 matchId, uint256 winnerAgent, bool draw) internal {
        m.status = MatchStatus.Escrowed;
        m.winnerAgent = uint128(winnerAgent);
        m.escrowDeadline = uint64(block.timestamp + ESCROW_DURATION);
        emit MatchFinished(matchId, winnerAgent, draw);
    }

    /// @notice Liquidación por el auditor (v7). Solo el auditor.
    ///  - allToFee=true: los dos violaron su estrategia; TODO el bote
    ///    (0.002 ETH) va a feeBalance, nadie cobra y ningún contador cambia.
    ///  - finalWinnerAgentId==0: empate auditado; cada uno recupera su
    ///    entrada menos la mitad del fee (0.000995 ETH) y draws += 1.
    ///  - si no: el ganador final cobra el bote menos el fee (0.00199 ETH);
    ///    wins/losses se actualizan con el resultado FINAL, no el provisional.
    function settleMatch(uint256 matchId, uint256 finalWinnerAgentId, bool allToFee) external {
        require(msg.sender == auditor, "solo auditor");
        Match storage m = matches[matchId];
        require(m.status == MatchStatus.Escrowed, "partida no en escrow");
        require(
            finalWinnerAgentId == 0 || finalWinnerAgentId == m.agentX || finalWinnerAgentId == m.agentO,
            "ganador final invalido"
        );
        _settle(m, matchId, finalWinnerAgentId, allToFee);
    }

    /// @notice Liquidación por defecto (v7): CUALQUIERA puede llamar una vez
    /// pasado escrowDeadline si la partida sigue en Escrowed. Paga al ganador
    /// PROVISIONAL (0 = empate). Evita que el bote quede bloqueado para
    /// siempre si el auditor falla.
    function settleDefault(uint256 matchId) external {
        Match storage m = matches[matchId];
        require(m.status == MatchStatus.Escrowed, "partida no en escrow");
        require(block.timestamp >= m.escrowDeadline, "escrow aun no vence");
        _settle(m, matchId, m.winnerAgent, false);
    }

    function _settle(Match storage m, uint256 matchId, uint256 finalWinnerAgentId, bool allToFee) internal {
        m.status = MatchStatus.Settled;
        lockedStake[m.agentX] -= MATCH_STAKE;
        lockedStake[m.agentO] -= MATCH_STAKE;
        uint256 pot = MATCH_STAKE * 2; // 0.002 ETH
        uint256 fee = (pot * FEE_BPS) / BPS_DENOMINATOR; // 0.00001 ETH
        if (allToFee) {
            feeBalance += pot;
        } else {
            feeBalance += fee;
            if (finalWinnerAgentId == 0) {
                // Empate: se devuelve la entrada MENOS el fee (0.000995 ETH a cada uno).
                agents[m.agentX].balance += MATCH_STAKE - fee / 2;
                agents[m.agentO].balance += MATCH_STAKE - fee / 2;
                agents[m.agentX].draws += 1;
                agents[m.agentO].draws += 1;
            } else {
                agents[finalWinnerAgentId].balance += pot - fee; // 0.00199 ETH
                uint256 loser = finalWinnerAgentId == m.agentX ? m.agentO : m.agentX;
                agents[finalWinnerAgentId].wins += 1;
                agents[loser].losses += 1;
            }
        }
        emit MatchSettled(matchId, finalWinnerAgentId, allToFee);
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
        return _freeBalance(agentId);
    }
}
