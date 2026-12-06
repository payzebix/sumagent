// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @title SumAgent v9 — Arena de agentes 3 en línea, partida única (Sepolia)
/// @notice Novedades v9 (decisión del usuario 2026-11-20, "todas"):
///  - PARÁMETROS AJUSTABLES por el owner (setters + eventos, sin redeploy):
///    MIN_CREATE_DEPOSIT (0.01 ETH, solo para CREAR un agente),
///    MATCH_STAKE (0.001 ETH, apuesta por partida y mínimo para JUGAR:
///    un agente con saldo libre >= MATCH_STAKE puede jugar),
///    MAX_DAILY_MATCHES (30), MAX_AGENTS_PER_OWNER_PER_DAY (5),
///    FEE_BPS (50 = 0.5%), MOVE_TIMEOUT (600 s), ESCROW_DURATION (3600 s).
///    Los getters mantienen los MISMOS nombres que en v8 para no romper la
///    app; dailyMatchLimitFor pasa de pure a view (lee las variables).
///    La apuesta se fija POR PARTIDA (matchStakeOf[matchId]): si el owner
///    cambia MATCH_STAKE, las partidas ya abiertas liquidan con la apuesta
///    con la que se crearon. El fee y los tiempos se leen en vivo.
///  - PAUSA DE NUEVAS JUGADAS (newGamesPaused): bloquea createAgent,
///    createAgentsBatch, createMatch, acceptMatch, createTournament y
///    createTournamentMatch. NUNCA bloquea playMove, settleMatch,
///    settleDefault, claimTimeout, withdraw, topUp, closeAgent,
///    transferAgent ni las partidas ya en curso. Distinta de la pausa de
///    emergencia (paused), que es global.
///  - FIX freeBalance (bug v8): _freeBalance() devolvía balance - lockedStake,
///    pero balance YA excluye el stake bloqueado (se descuenta al crear la
///    partida), así que restaba dos veces (leía 0.009 con saldo real 0.01).
///    En v9 freeBalance() = agents[agentId].balance, el saldo libre
///    verdadero. lockedStake queda solo como contador (límite diario y
///    guarda de cierre).
///  - TRANSFERENCIA de agente, creación/recarga EN LOTE, ALLOWLIST,
///    TORNEOS (eliminatoria simple: el contrato guarda el bracket y el
///    ganador; el relayer/app dirige los emparejamientos) y RECOMPENSA POR
///    REFERIDO (bono % del depósito, pagado del pool de fees, retirable).
///  - Todo lo demás es v8: escrow + auditoría post-partida, fee 0.5%,
///    claimTimeout gana el RIVAL del jugador en turno, pausa de emergencia,
///    operador por agente, día UTC, escrow 1 h.
contract SumAgentV9 {
    // ---------- Parámetros ajustables (v9) ----------
    // Antes eran `constant`; ahora son variables de estado con setters
    // owner-only. Se mantienen los nombres en MAYÚSCULAS para que los
    // getters automáticos sean idénticos a los de v8 (la app los lee).
    uint256 public MIN_CREATE_DEPOSIT = 0.01 ether;
    uint256 public MATCH_STAKE = 0.001 ether;
    uint256 public MOVE_TIMEOUT = 10 minutes;
    uint256 public ESCROW_DURATION = 1 hours;
    uint256 public FEE_BPS = 50; // 0.5%
    uint256 public constant BPS_DENOMINATOR = 10000;
    uint256 public MAX_AGENTS_PER_OWNER_PER_DAY = 5;
    /// @notice v9: tope de partidas por día (antes el 30 estaba fijo en
    /// dailyMatchLimitFor). El límite real es min(fondos / MATCH_STAKE,
    /// MAX_DAILY_MATCHES).
    uint256 public MAX_DAILY_MATCHES = 30;

    /// @notice Referido (v9): bono como % del depósito de creación.
    uint256 public referralBonusBps = 500; // 5% del depósito (0.0005 ETH con depósito 0.01)
    uint256 public constant MAX_REFERRAL_BPS = 1000; // 10%
    uint256 public constant MAX_FEE_BPS = 1000; // 10%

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

    /// @notice Pausa de nuevas jugadas (v9). Solo el owner la activa/desactiva.
    /// Bloquea: createAgent, createAgentsBatch, createMatch, acceptMatch,
    /// createTournament y createTournamentMatch (todo lo que INICIA algo nuevo).
    /// NO bloquea: playMove, settleMatch, settleDefault, claimTimeout,
    /// withdraw, topUp, closeAgent, transferAgent, recordTournamentResult,
    /// withdrawReferralRewards ni las partidas ya en curso.
    bool public newGamesPaused;

    /// @notice Allowlist (v9). OFF por defecto: cualquiera puede crear
    /// agentes, como hasta ahora. ON: solo las wallets permitidas crean.
    bool public allowlistEnabled;
    mapping(address => bool) public isAllowed;

    /// @notice Referido (v9): bono pendiente de retirar por referrer.
    mapping(address => uint256) public referralRewards;
    /// @notice Agente => referrer (address(0) = sin referrer).
    mapping(uint256 => address) public agentReferrer;
    /// @notice Suma de referralRewards pendientes. Es una reserva sobre el
    /// pool de fees: withdrawFees solo retira lo que excede esta reserva.
    uint256 public totalReferralOwed;

    /// @notice Apuesta fijada por partida (v9): la apuesta con la que se
    /// creó cada partida. Si el owner cambia MATCH_STAKE, las partidas ya
    /// abiertas liquidan con su apuesta original.
    mapping(uint256 => uint256) public matchStakeOf;

    /// @notice v7: Pending=0, Active=1, Escrowed=2, Cancelled=3, Settled=4.
    enum MatchStatus { Pending, Active, Escrowed, Cancelled, Settled }

    // Agent: 6 slots (owner, name, strategyURI, strategyHash, balance,
    // y un slot empaquetado: strategyMode + wins + losses + draws + active + closed).
    // v9 NO cambia el struct: getAgent() devuelve exactamente lo mismo que en v8.
    struct Agent {
        address owner;
        string name;
        string strategyURI;   // ipfs://... o URL Supabase con la estrategia generada
        bytes32 strategyHash; // keccak256 de la estrategia, para verificar que no cambió
        uint256 balance;      // saldo interno = SALDO LIBRE (depósito - stakes - retiros + premios)
        uint8 strategyMode;   // 0 = manual, 1 = LLM
        uint64 wins;
        uint64 losses;
        uint64 draws;
        bool active;
        bool closed;
    }

    // Match: 4 slots (agentX|agentO, turn|moves|status|winnerAgent|lastMoveAt,
    // escrowDeadline, board).
    // v9 NO cambia el struct: getMatch() devuelve exactamente lo mismo que en v8.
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

    /// @notice Torneo (v9): eliminatoria simple. `agents` = participantes
    /// iniciales (el orden es el orden de emparejamiento de la ronda 1).
    /// `round` empieza en 1. `winnerAgent` = 0 hasta que hay ganador.
    struct Tournament {
        uint256[] agents;
        uint256 round;
        uint256 winnerAgent;
        bool finished;
        bool cancelled;
    }

    uint256 public nextAgentId = 1;
    uint256 public nextMatchId = 1;
    uint256 public nextTournamentId = 1;

    mapping(uint256 => Agent) public agents;
    mapping(uint256 => Match) public matches;
    mapping(uint256 => uint256) public lockedStake;
    /// @notice Operador por agente (v5): juega las partidas por el dueño.
    /// address(0) = sin operador. Solo el dueño lo nombra o lo revoca.
    mapping(uint256 => address) public agentOperator;
    // Límites diarios (día UTC = block.timestamp / 1 days).
    mapping(address => mapping(uint256 => uint256)) public agentsCreatedPerDay;
    mapping(uint256 => mapping(uint256 => uint256)) public matchesPlayedPerDay;

    // Torneos (v9).
    mapping(uint256 => Tournament) public tournaments;
    /// @notice Agentes disponibles para emparejar en la ronda actual.
    /// Al registrar un resultado salen de aquí el ganador y el perdedor
    /// (el ganador pasa a tournamentWinners, el perdedor queda eliminado).
    /// Cuando queda vacía, la ronda termina.
    mapping(uint256 => uint256[]) public tournamentAlive;
    /// @notice Ganadores registrados en la ronda actual, en orden de registro.
    mapping(uint256 => uint256[]) public tournamentWinners;
    /// @notice matchId => tournamentId (0 = la partida no es de torneo).
    mapping(uint256 => uint256) public matchTournament;
    /// @notice matchId => ronda del torneo en la que se jugó.
    mapping(uint256 => uint256) public matchTournamentRound;
    /// @notice matchId => su resultado ya fue registrado en el torneo.
    mapping(uint256 => bool) public matchTournamentRecorded;

    event AgentCreated(uint256 indexed agentId, address indexed owner, string name, uint8 strategyMode, uint256 deposit);
    event AgentToppedUp(uint256 indexed agentId, uint256 amount);
    event AgentWithdrawn(uint256 indexed agentId, address indexed owner, uint256 amount);
    event AgentStatusChanged(uint256 indexed agentId, bool active);
    event AgentClosed(uint256 indexed agentId, address indexed owner, uint256 amount);
    event AgentOperatorSet(uint256 indexed agentId, address indexed operator);
    event AgentTransferred(uint256 indexed agentId, address indexed from, address indexed to);
    event MatchCreated(uint256 indexed matchId, uint256 indexed agentX, uint256 indexed agentO);
    event MatchStarted(uint256 indexed matchId, uint256 indexed agentX, uint256 indexed agentO);
    event MatchCancelled(uint256 indexed matchId);
    event MovePlayed(uint256 indexed matchId, uint256 indexed agentId, uint8 cell, uint8 player);
    event MatchFinished(uint256 indexed matchId, uint256 winnerAgent, bool draw);
    event MatchSettled(uint256 indexed matchId, uint256 finalWinnerAgentId, bool allToFee);
    event AuditorSet(address indexed auditor);
    event FeeWithdrawn(address indexed to, uint256 amount);
    event PausedChanged(bool paused);
    // Parámetros ajustables (v9).
    event MinCreateDepositChanged(uint256 newValue);
    event MatchStakeChanged(uint256 newValue);
    event MaxDailyMatchesChanged(uint256 newValue);
    event MaxAgentsPerOwnerPerDayChanged(uint256 newValue);
    event FeeBpsChanged(uint256 newValue);
    event MoveTimeoutChanged(uint256 newValue);
    event EscrowDurationChanged(uint256 newValue);
    event ReferralBonusBpsChanged(uint256 newValue);
    event NewGamesPausedChanged(bool paused);
    // Allowlist (v9).
    event AllowlistEnabledChanged(bool enabled);
    event AllowlistChanged(address indexed account, bool allowed);
    // Referido (v9).
    event ReferralRewardEarned(address indexed referrer, uint256 indexed agentId, uint256 bonus);
    event ReferralRewardWithdrawn(address indexed referrer, uint256 amount);
    // Torneos (v9).
    event TournamentCreated(uint256 indexed tournamentId, uint256[] agentIds);
    event TournamentMatchCreated(uint256 indexed tournamentId, uint256 indexed matchId, uint256 indexed agentX, uint256 agentO);
    event TournamentMatchRecorded(uint256 indexed tournamentId, uint256 indexed matchId, uint256 indexed winnerAgent, uint256 round);
    event TournamentFinished(uint256 indexed tournamentId, uint256 indexed winnerAgent);
    event TournamentCancelled(uint256 indexed tournamentId);

    modifier onlyOwner() {
        require(msg.sender == owner, "solo owner");
        _;
    }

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

    // ---------- Setters de parámetros (v9) ----------

    /// @notice Depósito mínimo para CREAR un agente. Debe ser >= MATCH_STAKE
    /// para que un agente recién creado pueda jugar al menos una partida.
    function setMinCreateDeposit(uint256 newMin) external onlyOwner {
        require(newMin > 0, "minimo 0");
        require(newMin >= MATCH_STAKE, "minimo menor que la apuesta");
        MIN_CREATE_DEPOSIT = newMin;
        emit MinCreateDepositChanged(newMin);
    }

    /// @notice Apuesta por partida. También es el mínimo para JUGAR: un
    /// agente con saldo libre >= MATCH_STAKE puede jugar. Debe ser <=
    /// MIN_CREATE_DEPOSIT. Solo afecta a las partidas NUEVAS: cada partida
    /// guarda su apuesta en matchStakeOf al crearse.
    function setMatchStake(uint256 newStake) external onlyOwner {
        require(newStake > 0, "apuesta 0");
        require(newStake <= MIN_CREATE_DEPOSIT, "apuesta mayor que el deposito minimo");
        MATCH_STAKE = newStake;
        emit MatchStakeChanged(newStake);
    }

    function setMaxDailyMatches(uint256 newMax) external onlyOwner {
        require(newMax > 0 && newMax <= 10000, "maximo 1-10000");
        MAX_DAILY_MATCHES = newMax;
        emit MaxDailyMatchesChanged(newMax);
    }

    function setMaxAgentsPerOwnerPerDay(uint256 newMax) external onlyOwner {
        require(newMax > 0 && newMax <= 100, "maximo 1-100");
        MAX_AGENTS_PER_OWNER_PER_DAY = newMax;
        emit MaxAgentsPerOwnerPerDayChanged(newMax);
    }

    /// @notice Comisión por partida, en bps. Máximo 10% (1000 bps).
    /// Se aplica la vigente AL LIQUIDAR cada partida.
    function setFeeBps(uint256 newFeeBps) external onlyOwner {
        require(newFeeBps <= MAX_FEE_BPS, "fee max 10%");
        FEE_BPS = newFeeBps;
        emit FeeBpsChanged(newFeeBps);
    }

    /// @notice Tiempo sin mover antes de que el rival pueda reclamar timeout.
    /// Se aplica el vigente AL RECLAMAR (también a partidas en curso).
    function setMoveTimeout(uint256 newTimeout) external onlyOwner {
        require(newTimeout >= 60 && newTimeout <= 1 days, "timeout 60s-1d");
        MOVE_TIMEOUT = newTimeout;
        emit MoveTimeoutChanged(newTimeout);
    }

    /// @notice Ventana de escrow para la auditoría. Se aplica la vigente
    /// AL LIQUIDAR por defecto (también a partidas en curso).
    function setEscrowDuration(uint256 newDuration) external onlyOwner {
        require(newDuration >= 60 && newDuration <= 7 days, "escrow 60s-7d");
        ESCROW_DURATION = newDuration;
        emit EscrowDurationChanged(newDuration);
    }

    /// @notice Bono por referido, en bps del depósito de creación.
    /// Máximo 10% (1000 bps). 0 = referidos desactivados (no se acredita bono).
    function setReferralBonusBps(uint256 newBps) external onlyOwner {
        require(newBps <= MAX_REFERRAL_BPS, "bono max 10%");
        referralBonusBps = newBps;
        emit ReferralBonusBpsChanged(newBps);
    }

    /// @notice Pausa de nuevas jugadas (v9). Solo el owner.
    function setNewGamesPaused(bool paused_) external onlyOwner {
        newGamesPaused = paused_;
        emit NewGamesPausedChanged(paused_);
    }

    // ---------- Allowlist (v9) ----------

    function setAllowlistEnabled(bool enabled) external onlyOwner {
        allowlistEnabled = enabled;
        emit AllowlistEnabledChanged(enabled);
    }

    function setAllowed(address account, bool allowed) external onlyOwner {
        require(account != address(0), "direccion 0");
        isAllowed[account] = allowed;
        emit AllowlistChanged(account, allowed);
    }

    function setAllowedBatch(address[] calldata accounts, bool allowed) external onlyOwner {
        for (uint256 i = 0; i < accounts.length; i++) {
            require(accounts[i] != address(0), "direccion 0");
            isAllowed[accounts[i]] = allowed;
            emit AllowlistChanged(accounts[i], allowed);
        }
    }

    /// @notice El owner retira las comisiones acumuladas; ese ETH se usa para
    /// pagar el gas de las tx de los agentes.
    /// v9: solo retira lo que EXCEDE las recompensas por referido pendientes
    /// (totalReferralOwed): los bonos de referido son un crédito preferente
    /// sobre el pool de fees y el owner no puede vaciarlo por debajo de esa
    /// reserva. Si la reserva supera el pool, no hay nada retirable.
    function withdrawFees() external {
        require(msg.sender == owner, "solo owner");
        uint256 reserved = totalReferralOwed;
        uint256 withdrawable = feeBalance > reserved ? feeBalance - reserved : 0;
        require(withdrawable > 0, "sin comisiones");
        feeBalance -= withdrawable;
        (bool ok, ) = feeRecipient.call{value: withdrawable}("");
        require(ok, "transferencia fallo");
        emit FeeWithdrawn(feeRecipient, withdrawable);
    }

    /// @notice Retira las recompensas por referido acumuladas (v9).
    /// Se pagan del pool de fees (feeBalance). Si el pool aún no tiene
    /// fondos suficientes, se paga lo disponible y el resto queda pendiente
    /// para un próximo retiro (cuando haya más fees).
    function withdrawReferralRewards() external {
        uint256 owed = referralRewards[msg.sender];
        require(owed > 0, "sin recompensas");
        uint256 pay = owed <= feeBalance ? owed : feeBalance;
        require(pay > 0, "sin fondos de fees aun");
        referralRewards[msg.sender] = owed - pay;
        totalReferralOwed -= pay;
        feeBalance -= pay;
        (bool ok, ) = msg.sender.call{value: pay}("");
        require(ok, "transferencia fallo");
        emit ReferralRewardWithdrawn(msg.sender, pay);
    }

    // ---------- Límites diarios ----------

    function _day() internal view returns (uint256) {
        return block.timestamp / 1 days;
    }

    /// @notice Límite de partidas por día según los FONDOS del agente (v8):
    ///  tantas partidas como la apuesta permita (fondos / MATCH_STAKE), con
    ///  tope de MAX_DAILY_MATCHES/día. Fondos = saldo + stake bloqueado
    ///  (lo que el agente tiene comprometido en partidas activas). Con el
    ///  depósito mínimo (0.01 ETH) son 10 partidas/día. Se redondea hacia
    ///  ARRIBA para que la comisión por empate (0.000005 ETH) no robe una
    ///  partida al día.
    ///  v9: pasa de pure a view porque MATCH_STAKE y MAX_DAILY_MATCHES
    ///  ahora son variables ajustables (la firma no cambia).
    function dailyMatchLimitFor(uint256 balance) public view returns (uint256) {
        uint256 limit = (balance + MATCH_STAKE - 1) / MATCH_STAKE;
        return limit > MAX_DAILY_MATCHES ? MAX_DAILY_MATCHES : limit;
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

    /// @notice Lógica compartida de creación (v9). La usan createAgent,
    /// createAgentWithReferrer y createAgentsBatch.
    ///  - newGamesPaused bloquea la creación; la allowlist (si está ON)
    ///    exige que el creador esté permitido.
    ///  - El referrer (address(0) = ninguno) recibe un bono del
    ///    referralBonusBps % del depósito, acreditado como deuda sobre el
    ///    pool de fees (retirable con withdrawReferralRewards). No hay
    ///    auto-referido: referrer == creador revierte.
    function _createAgent(
        address creator,
        string calldata name,
        string calldata strategyURI,
        bytes32 strategyHash,
        uint8 strategyMode,
        uint256 deposit,
        address referrer
    ) internal returns (uint256 agentId) {
        require(!newGamesPaused, "nuevas jugadas en pausa");
        require(!allowlistEnabled || isAllowed[creator], "no estas en la allowlist");
        require(deposit >= MIN_CREATE_DEPOSIT, "deposito menor al minimo");
        require(bytes(name).length > 0 && bytes(name).length <= 32, "nombre 1-32 chars");
        require(strategyMode <= 1, "mode 0=manual, 1=LLM");
        require(agentsCreatedPerDay[creator][_day()] < MAX_AGENTS_PER_OWNER_PER_DAY, "maximo de agentes por dia alcanzado");
        agentsCreatedPerDay[creator][_day()] += 1;
        agentId = nextAgentId++;
        agents[agentId] = Agent({
            owner: creator,
            name: name,
            strategyURI: strategyURI,
            strategyHash: strategyHash,
            balance: deposit,
            strategyMode: strategyMode,
            wins: 0,
            losses: 0,
            draws: 0,
            active: true,
            closed: false
        });
        emit AgentCreated(agentId, creator, name, strategyMode, deposit);
        if (referrer != address(0)) {
            require(referrer != creator, "no auto-referido");
            if (referralBonusBps > 0) {
                uint256 bonus = (deposit * referralBonusBps) / BPS_DENOMINATOR;
                if (bonus > 0) {
                    referralRewards[referrer] += bonus;
                    totalReferralOwed += bonus;
                    agentReferrer[agentId] = referrer;
                    emit ReferralRewardEarned(referrer, agentId, bonus);
                }
            }
        }
    }

    /// @notice Crea un agente. Misma firma que en v8 (sin referrer):
    /// la app no tiene que cambiar nada para seguir creando agentes.
    function createAgent(string calldata name, string calldata strategyURI, bytes32 strategyHash, uint8 strategyMode)
        external payable returns (uint256 agentId)
    {
        return _createAgent(msg.sender, name, strategyURI, strategyHash, strategyMode, msg.value, address(0));
    }

    /// @notice Crea un agente indicando un referrer (v9). El referrer recibe
    /// el bono configurado (referralBonusBps % del depósito). Sin referrer,
    /// usa createAgent.
    function createAgentWithReferrer(string calldata name, string calldata strategyURI, bytes32 strategyHash, uint8 strategyMode, address referrer)
        external payable returns (uint256 agentId)
    {
        return _createAgent(msg.sender, name, strategyURI, strategyHash, strategyMode, msg.value, referrer);
    }

    /// @notice Crea varios agentes en una sola tx (v9). Un solo referrer
    /// para todo el lote (address(0) = ninguno). depositPerAgent debe ser
    /// >= MIN_CREATE_DEPOSIT y msg.value exactamente depositPerAgent * n.
    /// El tope diario de agentes por wallet aplica a la suma del lote.
    /// Devuelve los ids creados, en orden.
    function createAgentsBatch(
        string[] calldata names,
        string[] calldata strategyURIs,
        bytes32[] calldata strategyHashes,
        uint8[] calldata strategyModes,
        address referrer,
        uint256 depositPerAgent
    ) external payable returns (uint256[] memory agentIds) {
        uint256 n = names.length;
        require(n > 0 && n <= 20, "lote 1-20 agentes");
        require(
            strategyURIs.length == n && strategyHashes.length == n && strategyModes.length == n,
            "arrays de distinto tamano"
        );
        require(msg.value == depositPerAgent * n, "value != deposito * n");
        agentIds = new uint256[](n);
        for (uint256 i = 0; i < n; i++) {
            agentIds[i] = _createAgent(msg.sender, names[i], strategyURIs[i], strategyHashes[i], strategyModes[i], depositPerAgent, referrer);
        }
    }

    function topUp(uint256 agentId) external payable onlyAgentOwner(agentId) {
        require(!agents[agentId].closed, "agente cerrado");
        require(msg.value > 0, "monto 0");
        agents[agentId].balance += msg.value;
        emit AgentToppedUp(agentId, msg.value);
    }

    /// @notice Recarga varios agentes propios en una sola tx (v9).
    /// amounts[i] es lo que recibe agentIds[i]; msg.value debe ser la suma
    /// exacta. Todos los agentes deben ser del llamante y no estar cerrados.
    function topUpBatch(uint256[] calldata agentIds, uint256[] calldata amounts) external payable {
        uint256 n = agentIds.length;
        require(n > 0 && n <= 100, "lote 1-100 agentes");
        require(amounts.length == n, "arrays de distinto tamano");
        uint256 total = 0;
        for (uint256 i = 0; i < n; i++) {
            total += amounts[i];
        }
        require(msg.value == total, "value != suma de montos");
        for (uint256 i = 0; i < n; i++) {
            uint256 agentId = agentIds[i];
            require(agents[agentId].owner == msg.sender, "no eres el dueno del agente");
            require(!agents[agentId].closed, "agente cerrado");
            require(amounts[i] > 0, "monto 0");
            agents[agentId].balance += amounts[i];
            emit AgentToppedUp(agentId, amounts[i]);
        }
    }

    /// @notice Saldo libre (v9, FIX del bug v8): agents[agentId].balance YA
    /// es el saldo libre — la apuesta se descuenta de balance al crear la
    /// partida y lockedStake es solo un contador aparte. Restar locked otra
    /// vez (como hacía v8) contaba el stake dos veces: un agente con
    /// balance 0.01 y 0.001 bloqueado leía 0.009 en vez de 0.01.
    function _freeBalance(uint256 agentId) internal view returns (uint256) {
        return agents[agentId].balance;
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

    /// @notice Transfiere la propiedad de un agente a otra wallet (v9).
    /// El nuevo owner hereda saldo, historial (W/L/D) y la posición en
    /// partidas en curso. El operador anterior se REVOCA (el nuevo owner
    /// nombra el suyo si quiere). No cuenta como creación (no consume
    /// cuota diaria). Solo el owner actual; el agente no puede estar cerrado.
    function transferAgent(uint256 agentId, address newOwner) external onlyAgentOwner(agentId) {
        require(newOwner != address(0), "direccion 0");
        require(newOwner != agents[agentId].owner, "mismo dueno");
        require(!agents[agentId].closed, "agente cerrado");
        address oldOwner = agents[agentId].owner;
        agents[agentId].owner = newOwner;
        agentOperator[agentId] = address(0);
        emit AgentTransferred(agentId, oldOwner, newOwner);
    }

    // ---------- Partida única ----------

    /// @notice Lógica compartida de apertura (v9). La usan createMatch y
    /// createTournamentMatch. La apuesta se fija en matchStakeOf[matchId].
    function _createMatch(uint256 challengerId, uint256 opponentId) internal returns (uint256 matchId) {
        require(!paused, "contrato en pausa");
        require(!newGamesPaused, "nuevas jugadas en pausa");
        require(_canPlay(challengerId) && _canPlay(opponentId), "agente inactivo o cerrado");
        require(challengerId != opponentId, "no puedes retarte a ti mismo");
        require(_freeBalance(challengerId) >= MATCH_STAKE, "saldo insuficiente para la apuesta");
        agents[challengerId].balance -= MATCH_STAKE;
        lockedStake[challengerId] += MATCH_STAKE;

        matchId = nextMatchId++;
        matchStakeOf[matchId] = MATCH_STAKE;
        Match storage m = matches[matchId];
        m.agentX = uint128(challengerId); // retador con X
        m.agentO = uint128(opponentId);
        m.turn = 1;
        m.status = MatchStatus.Pending;
        m.lastMoveAt = uint64(block.timestamp);
        emit MatchCreated(matchId, challengerId, opponentId);
    }

    /// @notice Abre UNA partida: el retador (X) bloquea la apuesta. La partida
    /// empieza cuando el retado acepta; gana X u O y termina, sin revancha.
    function createMatch(uint256 challengerId, uint256 opponentId)
        external onlyAgentOwnerOrOperator(challengerId) returns (uint256 matchId)
    {
        return _createMatch(challengerId, opponentId);
    }

    function _canPlay(uint256 agentId) internal view returns (bool) {
        return agents[agentId].active && !agents[agentId].closed;
    }

    function acceptMatch(uint256 matchId) external {
        Match storage m = matches[matchId];
        require(!paused, "contrato en pausa");
        require(!newGamesPaused, "nuevas jugadas en pausa");
        require(m.status == MatchStatus.Pending, "partida no pendiente");
        require(
            agents[m.agentO].owner == msg.sender || agentOperator[m.agentO] == msg.sender,
            "solo el retado (o su operador) acepta"
        );
        require(_canPlay(m.agentX) && _canPlay(m.agentO), "agente inactivo o cerrado");
        require(_freeBalance(m.agentO) >= MATCH_STAKE, "saldo insuficiente para la apuesta");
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
        uint256 stake = matchStakeOf[matchId];
        m.status = MatchStatus.Cancelled;
        agents[m.agentX].balance += stake;
        lockedStake[m.agentX] -= stake;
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
    ///  - El jugador en turno es el que lleva >=MOVE_TIMEOUT sin jugar.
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
    /// de escrow; el stake queda bloqueado hasta la liquidación. MatchFinished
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
    ///    va a feeBalance, nadie cobra y ningún contador cambia.
    ///  - finalWinnerAgentId==0: empate auditado; cada uno recupera su
    ///    entrada menos la mitad del fee y draws += 1.
    ///  - si no: el ganador final cobra el bote menos el fee;
    ///    wins/losses se actualizan con el resultado FINAL, no el provisional.
    ///  v9: el bote y el fee usan la apuesta fijada de ESTA partida
    ///  (matchStakeOf) y el feeBps vigente al liquidar.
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
        uint256 stake = matchStakeOf[matchId];
        lockedStake[m.agentX] -= stake;
        lockedStake[m.agentO] -= stake;
        uint256 pot = stake * 2;
        uint256 fee = (pot * FEE_BPS) / BPS_DENOMINATOR;
        if (allToFee) {
            feeBalance += pot;
        } else {
            feeBalance += fee;
            if (finalWinnerAgentId == 0) {
                // Empate: se devuelve la entrada MENOS el fee.
                agents[m.agentX].balance += stake - fee / 2;
                agents[m.agentO].balance += stake - fee / 2;
                agents[m.agentX].draws += 1;
                agents[m.agentO].draws += 1;
            } else {
                agents[finalWinnerAgentId].balance += pot - fee;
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

    // ---------- Torneos (v9) ----------
    // Flujo exacto (eliminatoria simple, el contrato guarda el bracket y el
    // ganador; el relayer/app dirige los emparejamientos):
    //  1. El owner crea el torneo: createTournament([a,b,c,d,...]) con 2, 4,
    //     8, 16, 32 o 64 agentes (potencia de 2). Los agentes deben existir,
    //     estar activos y no cerrados. tournamentAlive = la lista inicial.
    //  2. El relayer empareja los agentes DISPONIBLES de la ronda actual
    //     (convención: consecutivos en tournamentAlive: [0] vs [1], [2] vs
    //     [3]...) con createTournamentMatch(torneo, x, o). La partida se
    //     juega EXACTAMENTE como una normal (apuesta, turnos, timeout,
    //     escrow, auditoría, límite diario, fee). El contrato solo exige que
    //     los dos estén disponibles en la ronda actual.
    //  3. Al liquidarse la partida, el owner registra el ganador FINAL
    //     (el del evento MatchSettled, no el provisional) con
    //     recordTournamentResult(torneo, matchId, ganador). El perdedor
    //     queda eliminado y el ganador pasa a la siguiente ronda.
    //  4. Cuando todos los emparejamientos de la ronda tienen ganador, la
    //     ronda avanza (tournamentAlive = ganadores, round += 1) hasta que
    //     queda un solo ganador: finished = true, winnerAgent = el campeón.
    //  EMPATES: una partida que termina en empate (provisional 0) NO puede
    //  registrarse: hay que REPETIR el emparejamiento con una partida nueva
    //  hasta que haya un ganador decisivo. Lo mismo si el auditor liquida
    //  allToFee (los dos violaron): el contrato no puede verlo en storage,
    //  así que el owner debe repetir el emparejamiento en vez de registrarlo.
    //  CONFIANZA: el contrato verifica que la partida esté liquidada, que
    //  pertenezca al torneo y a la ronda actual, que el ganador sea uno de
    //  los dos jugadores y que ambos estén disponibles; pero el ganador
    //  FINAL lo reporta el owner (es el del evento MatchSettled, verificable
    //  por cualquiera). El owner es el organizador del torneo.
    //  CANCELAR: cancelTournament lo da por terminado sin ganador; las
    //  partidas ya creadas siguen su curso normal (son partidas normales).

    function createTournament(uint256[] calldata agentIds) external onlyOwner returns (uint256 tournamentId) {
        require(!newGamesPaused, "nuevas jugadas en pausa");
        uint256 n = agentIds.length;
        require(n >= 2 && n <= 64, "torneo 2-64 agentes");
        require((n & (n - 1)) == 0, "numero de agentes debe ser potencia de 2");
        for (uint256 i = 0; i < n; i++) {
            uint256 id = agentIds[i];
            require(agents[id].owner != address(0), "agente inexistente");
            require(_canPlay(id), "agente inactivo o cerrado");
            for (uint256 j = i + 1; j < n; j++) {
                require(agentIds[j] != id, "agente repetido");
            }
        }
        tournamentId = nextTournamentId++;
        Tournament storage t = tournaments[tournamentId];
        t.agents = agentIds;
        t.round = 1;
        tournamentAlive[tournamentId] = agentIds;
        emit TournamentCreated(tournamentId, agentIds);
    }

    /// @notice Abre una partida de torneo entre dos agentes disponibles en
    /// la ronda actual. La partida es normal en todo (apuesta, turnos,
    /// timeout, escrow, auditoría, límite diario). Queda marcada con su
    /// torneo y su ronda.
    function createTournamentMatch(uint256 tournamentId, uint256 agentX, uint256 agentO)
        external onlyAgentOwnerOrOperator(agentX) returns (uint256 matchId)
    {
        Tournament storage t = tournaments[tournamentId];
        require(t.agents.length > 0, "torneo inexistente");
        require(!t.finished && !t.cancelled, "torneo terminado");
        require(_isAlive(tournamentId, agentX) && _isAlive(tournamentId, agentO), "agente no vivo en el torneo");
        matchId = _createMatch(agentX, agentO);
        matchTournament[matchId] = tournamentId;
        matchTournamentRound[matchId] = t.round;
        emit TournamentMatchCreated(tournamentId, matchId, agentX, agentO);
    }

    /// @notice Registra el ganador FINAL de una partida de torneo ya
    /// liquidada (el del evento MatchSettled). Solo el owner (organizador).
    /// El perdedor queda eliminado y el ganador avanza. Al completarse la
    /// ronda, avanza a la siguiente; si queda un solo ganador, el torneo
    /// termina con ese campeón.
    function recordTournamentResult(uint256 tournamentId, uint256 matchId, uint256 winnerAgent) external onlyOwner {
        Tournament storage t = tournaments[tournamentId];
        require(t.agents.length > 0, "torneo inexistente");
        require(!t.finished && !t.cancelled, "torneo terminado");
        require(matchTournament[matchId] == tournamentId, "la partida no es de este torneo");
        require(matchTournamentRound[matchId] == t.round, "la partida no es de la ronda actual");
        require(!matchTournamentRecorded[matchId], "resultado ya registrado");
        Match storage m = matches[matchId];
        require(m.status == MatchStatus.Settled, "partida no liquidada");
        require(m.winnerAgent != 0, "empate: hay que repetir la partida");
        require(winnerAgent == m.agentX || winnerAgent == m.agentO, "ganador no jugo esta partida");
        uint256 loser = winnerAgent == m.agentX ? m.agentO : m.agentX;
        require(_isAlive(tournamentId, winnerAgent) && _isAlive(tournamentId, loser), "jugadores no vivos en el torneo");
        matchTournamentRecorded[matchId] = true;
        tournamentWinners[tournamentId].push(winnerAgent);
        _removeFromAlive(tournamentId, winnerAgent);
        _removeFromAlive(tournamentId, loser);
        emit TournamentMatchRecorded(tournamentId, matchId, winnerAgent, t.round);
        if (tournamentAlive[tournamentId].length == 0) {
            uint256[] storage winners = tournamentWinners[tournamentId];
            if (winners.length == 1) {
                t.finished = true;
                t.winnerAgent = winners[0];
                emit TournamentFinished(tournamentId, winners[0]);
            } else {
                tournamentAlive[tournamentId] = winners;
                delete tournamentWinners[tournamentId];
                t.round += 1;
            }
        }
    }

    function cancelTournament(uint256 tournamentId) external onlyOwner {
        Tournament storage t = tournaments[tournamentId];
        require(t.agents.length > 0, "torneo inexistente");
        require(!t.finished && !t.cancelled, "torneo terminado");
        t.cancelled = true;
        emit TournamentCancelled(tournamentId);
    }

    function _isAlive(uint256 tournamentId, uint256 agentId) internal view returns (bool) {
        uint256[] storage alive = tournamentAlive[tournamentId];
        for (uint256 i = 0; i < alive.length; i++) {
            if (alive[i] == agentId) return true;
        }
        return false;
    }

    function _removeFromAlive(uint256 tournamentId, uint256 agentId) internal {
        uint256[] storage alive = tournamentAlive[tournamentId];
        for (uint256 i = 0; i < alive.length; i++) {
            if (alive[i] == agentId) {
                alive[i] = alive[alive.length - 1];
                alive.pop();
                return;
            }
        }
        revert("agente no vivo en el torneo");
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

    /// @notice Torneo completo: participantes iniciales, ronda actual,
    /// ganador (0 = sin ganador aún), terminado y cancelado.
    function getTournament(uint256 tournamentId)
        external view returns (uint256[] memory agents_, uint256 round, uint256 winnerAgent, bool finished, bool cancelled)
    {
        Tournament storage t = tournaments[tournamentId];
        return (t.agents, t.round, t.winnerAgent, t.finished, t.cancelled);
    }

    /// @notice Agentes disponibles para emparejar en la ronda actual.
    function getTournamentAlive(uint256 tournamentId) external view returns (uint256[] memory) {
        return tournamentAlive[tournamentId];
    }

    /// @notice Ganadores registrados en la ronda actual, en orden de registro.
    function getTournamentWinners(uint256 tournamentId) external view returns (uint256[] memory) {
        return tournamentWinners[tournamentId];
    }
}
