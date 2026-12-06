// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import "../contracts/SumAgentV9.sol";

/// @notice Tests v9: todo v8 (escrow + auditoría, fee 0.5%, límites diarios)
/// MÁS: parámetros ajustables, pausa de nuevas jugadas, FIX freeBalance,
/// transferencia de agente, lote, allowlist, torneos y referido.
///  - Los 17 tests de v8 se adaptan aquí: freeBalance ya no satura (el
///    saldo almacenado ES el saldo libre) y los mensajes de error ya no
///    fijan valores (el mínimo, la apuesta y el tope son ajustables).
contract SumAgentV9Test is Test {
    SumAgentV9 c;
    address alice = address(0xA11CE);
    address bob = address(0xB0B);
    address carol = address(0xCA901);
    address dave = address(0xDA9);
    address relayer = address(0xFE1A7E5);

    // Eventos re-declarados para vm.expectEmit (misma firma que en SumAgentV9).
    event MinCreateDepositChanged(uint256 newValue);
    event MatchStakeChanged(uint256 newValue);
    event MaxDailyMatchesChanged(uint256 newValue);
    event MaxAgentsPerOwnerPerDayChanged(uint256 newValue);
    event FeeBpsChanged(uint256 newValue);
    event MoveTimeoutChanged(uint256 newValue);
    event EscrowDurationChanged(uint256 newValue);
    event ReferralBonusBpsChanged(uint256 newValue);
    event NewGamesPausedChanged(bool paused);
    event AllowlistEnabledChanged(bool enabled);
    event AgentTransferred(uint256 indexed agentId, address indexed from, address indexed to);
    event ReferralRewardEarned(address indexed referrer, uint256 indexed agentId, uint256 bonus);

    function setUp() public {
        c = new SumAgentV9(); // owner + auditor = este contrato de test
        vm.deal(alice, 10 ether);
        vm.deal(bob, 10 ether);
        vm.deal(carol, 10 ether);
        vm.deal(dave, 10 ether);
        vm.deal(relayer, 10 ether);
    }

    function _create(address who, string memory name, uint256 deposit) internal returns (uint256) {
        vm.prank(who);
        return c.createAgent{value: deposit}(name, "", keccak256("s"), 1);
    }

    function _createWithReferrer(address who, string memory name, uint256 deposit, address referrer) internal returns (uint256) {
        vm.prank(who);
        return c.createAgentWithReferrer{value: deposit}(name, "", keccak256("s"), 1, referrer);
    }

    function _openMatch(uint256 a, uint256 b) internal returns (uint256) {
        vm.prank(c.getAgent(a).owner);
        uint256 mId = c.createMatch(a, b);
        vm.prank(c.getAgent(b).owner);
        c.acceptMatch(mId);
        return mId;
    }

    /// @notice X gana en línea: X 0,1,2 — O juega 3,4.
    function _lineWinAs(address xOwner, address oOwner, uint256 mId) internal {
        vm.prank(xOwner);
        c.playMove(mId, 0); // X
        vm.prank(oOwner);
        c.playMove(mId, 3); // O
        vm.prank(xOwner);
        c.playMove(mId, 1); // X
        vm.prank(oOwner);
        c.playMove(mId, 4); // O
        vm.prank(xOwner);
        c.playMove(mId, 2); // X gana la fila superior
    }

    /// @notice O gana en línea: O 0,1,2 — X juega 3,4,6.
    function _lineWinOAs(address xOwner, address oOwner, uint256 mId) internal {
        vm.prank(xOwner);
        c.playMove(mId, 3); // X
        vm.prank(oOwner);
        c.playMove(mId, 0); // O
        vm.prank(xOwner);
        c.playMove(mId, 4); // X
        vm.prank(oOwner);
        c.playMove(mId, 1); // O
        vm.prank(xOwner);
        c.playMove(mId, 6); // X
        vm.prank(oOwner);
        c.playMove(mId, 2); // O gana la fila superior
    }

    /// @notice Empate en 9 jugadas: X 0,2,3,7,8 — O 1,4,5,6.
    function _drawGameAs(address xOwner, address oOwner, uint256 mId) internal {
        vm.prank(xOwner);
        c.playMove(mId, 0);
        vm.prank(oOwner);
        c.playMove(mId, 1);
        vm.prank(xOwner);
        c.playMove(mId, 2);
        vm.prank(oOwner);
        c.playMove(mId, 4);
        vm.prank(xOwner);
        c.playMove(mId, 3);
        vm.prank(oOwner);
        c.playMove(mId, 5);
        vm.prank(xOwner);
        c.playMove(mId, 7);
        vm.prank(oOwner);
        c.playMove(mId, 6);
        vm.prank(xOwner);
        c.playMove(mId, 8);
    }

    function _lineWin(uint256 mId) internal {
        _lineWinAs(alice, bob, mId);
    }

    function _drawGame(uint256 mId) internal {
        _drawGameAs(alice, bob, mId);
    }

    function _escrowedLineWin() internal returns (uint256 mId, uint256 a, uint256 b) {
        a = _create(alice, "a1", 0.05 ether);
        b = _create(bob, "b1", 0.05 ether);
        mId = _openMatch(a, b);
        _lineWin(mId);
    }

    function _contains(uint256[] memory arr, uint256 v) internal pure returns (bool) {
        for (uint256 i = 0; i < arr.length; i++) {
            if (arr[i] == v) return true;
        }
        return false;
    }

    // ================================================================
    // 0. Interfaz que lee la app: valores iniciales = v8
    // ================================================================

    function testAppInterfaceGetters() public view {
        assertEq(c.MIN_CREATE_DEPOSIT(), 0.01 ether);
        assertEq(c.MATCH_STAKE(), 0.001 ether);
        assertEq(c.MAX_AGENTS_PER_OWNER_PER_DAY(), 5);
        assertEq(c.FEE_BPS(), 50);
        assertEq(c.MOVE_TIMEOUT(), 600);
        assertEq(c.ESCROW_DURATION(), 3600);
        assertEq(c.BPS_DENOMINATOR(), 10000);
        assertEq(c.MAX_DAILY_MATCHES(), 30);
        assertEq(c.referralBonusBps(), 500);
        assertFalse(c.newGamesPaused());
        assertFalse(c.allowlistEnabled());
        // dailyMatchLimitFor sigue devolviendo lo mismo (ahora es view, no pure).
        assertEq(c.dailyMatchLimitFor(0.01 ether), 10);
        assertEq(c.dailyMatchLimitFor(0.03 ether), 30);
    }

    // ================================================================
    // 1-9. Tests de v8 adaptados a v9 (misma lógica de juego)
    // ================================================================

    function testFeeIsHalfPercent() public {
        (uint256 mId, uint256 a, uint256 b) = _escrowedLineWin();
        c.settleMatch(mId, a, false);
        assertEq(c.getAgent(a).balance, 0.05099 ether);
        assertEq(c.getAgent(b).balance, 0.049 ether);
        assertEq(c.feeBalance(), 0.00001 ether);
        assertEq(c.FEE_BPS(), 50);
    }

    function testEscrowHoldAfterLineWin() public {
        (uint256 mId, uint256 a, uint256 b) = _escrowedLineWin();
        SumAgentV9.Match memory m = c.getMatch(mId);
        assertEq(uint8(m.status), uint8(SumAgentV9.MatchStatus.Escrowed));
        assertEq(uint8(m.status), 2);
        assertEq(m.winnerAgent, a);
        assertEq(m.escrowDeadline, block.timestamp + 1 hours);
        assertEq(c.getAgent(a).balance, 0.049 ether);
        assertEq(c.getAgent(b).balance, 0.049 ether);
        assertEq(c.lockedStake(a), 0.001 ether);
        assertEq(c.lockedStake(b), 0.001 ether);
        assertEq(c.feeBalance(), 0);
        assertEq(c.getAgent(a).wins, 0);
        assertEq(c.getAgent(b).losses, 0);
    }

    function testSettleByAuditorPaysWinner() public {
        (uint256 mId, uint256 a, uint256 b) = _escrowedLineWin();
        c.settleMatch(mId, a, false);
        SumAgentV9.Match memory m = c.getMatch(mId);
        assertEq(uint8(m.status), uint8(SumAgentV9.MatchStatus.Settled));
        assertEq(uint8(m.status), 4);
        assertEq(c.getAgent(a).balance, 0.05099 ether);
        assertEq(c.getAgent(b).balance, 0.049 ether);
        assertEq(c.lockedStake(a), 0);
        assertEq(c.lockedStake(b), 0);
        assertEq(c.getAgent(a).wins, 1);
        assertEq(c.getAgent(b).losses, 1);
        assertEq(c.feeBalance(), 0.00001 ether);
    }

    function testAuditorCanOverturnProvisionalWinner() public {
        (uint256 mId, uint256 a, uint256 b) = _escrowedLineWin();
        c.settleMatch(mId, b, false);
        assertEq(c.getAgent(b).balance, 0.05099 ether);
        assertEq(c.getAgent(a).balance, 0.049 ether);
        assertEq(c.getAgent(b).wins, 1);
        assertEq(c.getAgent(a).losses, 1);
        assertEq(c.getAgent(a).wins, 0);
    }

    function testSettleByNonAuditorReverts() public {
        (uint256 mId, uint256 a, ) = _escrowedLineWin();
        vm.prank(alice);
        vm.expectRevert("solo auditor");
        c.settleMatch(mId, a, false);
        vm.prank(bob);
        vm.expectRevert("solo auditor");
        c.settleMatch(mId, a, false);
        assertEq(uint8(c.getMatch(mId).status), 2);
        assertEq(c.getAgent(a).balance, 0.049 ether);
    }

    function testSettleWithInvalidWinnerReverts() public {
        (uint256 mId, , ) = _escrowedLineWin();
        vm.expectRevert("ganador final invalido");
        c.settleMatch(mId, 999, false);
    }

    function testBothViolateAllToFee() public {
        (uint256 mId, uint256 a, uint256 b) = _escrowedLineWin();
        c.settleMatch(mId, a, true);
        assertEq(uint8(c.getMatch(mId).status), 4);
        assertEq(c.feeBalance(), 0.002 ether);
        assertEq(c.getAgent(a).balance, 0.049 ether);
        assertEq(c.getAgent(b).balance, 0.049 ether);
        assertEq(c.getAgent(a).wins, 0);
        assertEq(c.getAgent(b).wins, 0);
        assertEq(c.lockedStake(a), 0);
        assertEq(c.lockedStake(b), 0);
    }

    function testDrawSettle() public {
        uint256 a = _create(alice, "a1", 0.05 ether);
        uint256 b = _create(bob, "b1", 0.05 ether);
        uint256 mId = _openMatch(a, b);
        _drawGame(mId);
        assertEq(uint8(c.getMatch(mId).status), 2);
        assertEq(c.getMatch(mId).winnerAgent, 0);
        c.settleMatch(mId, 0, false);
        assertEq(uint8(c.getMatch(mId).status), 4);
        assertEq(c.getAgent(a).balance, 0.049995 ether);
        assertEq(c.getAgent(b).balance, 0.049995 ether);
        assertEq(c.getAgent(a).draws, 1);
        assertEq(c.getAgent(b).draws, 1);
        assertEq(c.feeBalance(), 0.00001 ether);
    }

    function testTimeoutGoesToEscrow() public {
        uint256 a = _create(alice, "a1", 0.05 ether);
        uint256 b = _create(bob, "b1", 0.05 ether);
        uint256 mId = _openMatch(a, b);
        vm.prank(alice);
        c.playMove(mId, 0);
        vm.warp(block.timestamp + 601);
        vm.prank(alice);
        c.claimTimeout(mId);
        SumAgentV9.Match memory m = c.getMatch(mId);
        assertEq(uint8(m.status), 2);
        assertEq(m.winnerAgent, a);
        assertEq(c.getAgent(a).balance, 0.049 ether);
        assertEq(c.getAgent(b).balance, 0.049 ether);
        assertEq(c.getAgent(a).wins, 0);
        c.settleMatch(mId, a, false);
        assertEq(c.getAgent(a).balance, 0.05099 ether);
        assertEq(c.getAgent(a).wins, 1);
    }

    function testIdlePlayerCannotClaimTimeout() public {
        uint256 a = _create(alice, "a1", 0.05 ether);
        uint256 b = _create(bob, "b1", 0.05 ether);
        uint256 mId = _openMatch(a, b);
        vm.prank(alice);
        c.playMove(mId, 0);
        vm.warp(block.timestamp + 601);
        vm.prank(bob);
        vm.expectRevert("solo el rival del jugador en turno (o su operador) reclama");
        c.claimTimeout(mId);
        assertEq(uint8(c.getMatch(mId).status), 1);
    }

    function testSettleDefaultAfterDeadline() public {
        (uint256 mId, uint256 a, uint256 b) = _escrowedLineWin();
        vm.prank(bob);
        vm.expectRevert("escrow aun no vence");
        c.settleDefault(mId);
        vm.warp(block.timestamp + 3599);
        vm.prank(bob);
        vm.expectRevert("escrow aun no vence");
        c.settleDefault(mId);
        vm.warp(block.timestamp + 1);
        vm.prank(bob);
        c.settleDefault(mId);
        assertEq(uint8(c.getMatch(mId).status), 4);
        assertEq(c.getAgent(a).balance, 0.05099 ether);
        assertEq(c.getAgent(b).balance, 0.049 ether);
        assertEq(c.getAgent(a).wins, 1);
        assertEq(c.feeBalance(), 0.00001 ether);
        vm.expectRevert("partida no en escrow");
        c.settleMatch(mId, a, false);
        vm.expectRevert("partida no en escrow");
        c.settleDefault(mId);
    }

    function testSettleDefaultDrawPaysSplit() public {
        uint256 a = _create(alice, "a1", 0.05 ether);
        uint256 b = _create(bob, "b1", 0.05 ether);
        uint256 mId = _openMatch(a, b);
        _drawGame(mId);
        vm.warp(block.timestamp + 3601);
        vm.prank(relayer);
        c.settleDefault(mId);
        assertEq(c.getAgent(a).balance, 0.049995 ether);
        assertEq(c.getAgent(b).balance, 0.049995 ether);
        assertEq(c.getAgent(a).draws, 1);
    }

    /// @notice v9: freeBalance ES el saldo almacenado (no hay saturación:
    /// el saldo nunca baja de 0 y el stake ya se descontó al crear la
    /// partida). El último assert cambia vs v8: 0.049, no 0.048.
    function testFreeBalanceIsTrueBalance() public {
        uint256 a = _create(alice, "a1", 0.01 ether);
        uint256 b = _create(bob, "b1", 0.05 ether);
        vm.prank(alice);
        c.withdraw(a, 0.009 ether);
        assertEq(c.getAgent(a).balance, 0.001 ether);
        assertEq(c.freeBalance(a), 0.001 ether);
        vm.prank(bob);
        uint256 mId = c.createMatch(b, a);
        vm.prank(alice);
        c.acceptMatch(mId);
        assertEq(c.getAgent(a).balance, 0);
        assertEq(c.lockedStake(a), 0.001 ether);
        assertEq(c.freeBalance(a), 0);
        vm.prank(alice);
        vm.expectRevert("saldo libre insuficiente");
        c.withdraw(a, 1 wei);
        vm.prank(alice);
        vm.expectRevert("saldo insuficiente para la apuesta");
        c.createMatch(a, b);
        vm.prank(bob);
        c.playMove(mId, 0);
        // v9: el saldo libre de b es su balance (0.049), no balance - locked (0.048).
        assertEq(c.freeBalance(b), 0.049 ether);
        // Escenario del bug v8: agente en partida con balance 0.01 y 0.001
        // bloqueado leía 0.009; en v9 lee 0.01 (su saldo libre real).
        uint256 x = _create(alice, "x1", 0.01 ether);
        uint256 y = _create(bob, "y1", 0.01 ether);
        vm.prank(alice);
        c.createMatch(x, y);
        assertEq(c.getAgent(x).balance, 0.009 ether);
        assertEq(c.freeBalance(x), 0.009 ether);
        vm.prank(alice);
        c.topUp{value: 0.001 ether}(x);
        assertEq(c.getAgent(x).balance, 0.01 ether);
        assertEq(c.freeBalance(x), 0.01 ether); // en v8 era 0.009 (bug)
    }

    function testMaxFiveAgentsPerOwnerPerDay() public {
        _create(alice, "a1", 0.01 ether);
        _create(alice, "a2", 0.01 ether);
        _create(alice, "a3", 0.01 ether);
        _create(alice, "a4", 0.01 ether);
        _create(alice, "a5", 0.01 ether);
        vm.prank(alice);
        vm.expectRevert("maximo de agentes por dia alcanzado");
        c.createAgent{value: 0.01 ether}("a6", "", keccak256("s"), 1);
        vm.warp(block.timestamp + 1 days);
        _create(alice, "a6", 0.01 ether);
    }

    function testDailyMatchLimitByBalance() public {
        assertEq(c.dailyMatchLimitFor(0.01 ether), 10);
        assertEq(c.dailyMatchLimitFor(0.005 ether), 5);
        assertEq(c.dailyMatchLimitFor(0.03 ether), 30);
        assertEq(c.dailyMatchLimitFor(0.05 ether), 30);
        assertEq(c.dailyMatchLimitFor(0), 0);
        uint256 a = _create(alice, "a1", 0.01 ether);
        uint256 b = _create(bob, "b1", 0.05 ether);
        vm.prank(alice);
        c.withdraw(a, 0.008 ether);
        assertEq(c.dailyMatchLimit(a), 2);
        for (uint256 i = 0; i < 2; i++) {
            vm.prank(alice);
            uint256 mId = c.createMatch(a, b);
            vm.prank(bob);
            c.acceptMatch(mId);
            _drawGame(mId);
            c.settleMatch(mId, 0, false);
        }
        assertEq(c.matchesPlayedToday(a), 2);
        vm.prank(alice);
        uint256 m3 = c.createMatch(a, b);
        vm.prank(bob);
        vm.expectRevert("X llego a su limite diario de partidas");
        c.acceptMatch(m3);
    }

    function testOperatorRules() public {
        uint256 a = _create(alice, "a1", 0.05 ether);
        uint256 b = _create(bob, "b1", 0.05 ether);
        vm.prank(bob);
        vm.expectRevert("no eres el dueno del agente");
        c.setAgentOperator(a, relayer);
        vm.prank(alice);
        c.setAgentOperator(a, relayer);
        assertEq(c.agentOperator(a), relayer);
        vm.prank(relayer);
        uint256 mId = c.createMatch(a, b);
        vm.prank(relayer);
        vm.expectRevert("no eres el dueno del agente");
        c.withdraw(a, 0.01 ether);
        vm.prank(relayer);
        vm.expectRevert("no eres el dueno del agente");
        c.closeAgent(a);
        vm.prank(bob);
        c.setAgentOperator(b, relayer);
        vm.prank(relayer);
        c.acceptMatch(mId);
        assertEq(uint8(c.getMatch(mId).status), 1);
    }

    function testPauseScope() public {
        uint256 a = _create(alice, "a1", 0.05 ether);
        uint256 b = _create(bob, "b1", 0.05 ether);
        vm.prank(bob);
        vm.expectRevert("solo owner");
        c.setPaused(true);
        c.setPaused(true);
        assertTrue(c.paused());
        vm.prank(alice);
        vm.expectRevert("contrato en pausa");
        c.createMatch(a, b);
        vm.prank(alice);
        c.withdraw(a, 0.01 ether);
        assertEq(c.getAgent(a).balance, 0.04 ether);
        vm.prank(bob);
        c.topUp{value: 0.01 ether}(b);
        assertEq(c.getAgent(b).balance, 0.06 ether);
        vm.prank(alice);
        c.setAgentActive(a, false);
        assertFalse(c.getAgent(a).active);
        c.setPaused(false);
        vm.prank(alice);
        c.setAgentActive(a, true);
        vm.prank(alice);
        uint256 mId = c.createMatch(a, b);
        vm.prank(bob);
        c.acceptMatch(mId);
        assertEq(uint8(c.getMatch(mId).status), 1);
    }

    function testAuditorRole() public {
        assertEq(c.auditor(), address(this));
        assertEq(c.owner(), address(this));
        vm.prank(bob);
        vm.expectRevert("solo owner");
        c.setAuditor(bob);
        c.setAuditor(relayer);
        assertEq(c.auditor(), relayer);
        (uint256 mId, uint256 a, ) = _escrowedLineWin();
        vm.expectRevert("solo auditor");
        c.settleMatch(mId, a, false);
        vm.prank(relayer);
        c.settleMatch(mId, a, false);
        assertEq(uint8(c.getMatch(mId).status), 4);
    }

    // ================================================================
    // 10. Setters: solo owner, evento, valor efectivo, validación
    // ================================================================

    function testSettersOnlyOwner() public {
        vm.startPrank(bob);
        vm.expectRevert("solo owner");
        c.setMinCreateDeposit(0.02 ether);
        vm.expectRevert("solo owner");
        c.setMatchStake(0.002 ether);
        vm.expectRevert("solo owner");
        c.setMaxDailyMatches(20);
        vm.expectRevert("solo owner");
        c.setMaxAgentsPerOwnerPerDay(3);
        vm.expectRevert("solo owner");
        c.setFeeBps(100);
        vm.expectRevert("solo owner");
        c.setMoveTimeout(300);
        vm.expectRevert("solo owner");
        c.setEscrowDuration(1800);
        vm.expectRevert("solo owner");
        c.setReferralBonusBps(100);
        vm.expectRevert("solo owner");
        c.setNewGamesPaused(true);
        vm.expectRevert("solo owner");
        c.setAllowlistEnabled(true);
        vm.expectRevert("solo owner");
        c.setAllowed(alice, true);
        address[] memory accounts = new address[](1);
        accounts[0] = alice;
        vm.expectRevert("solo owner");
        c.setAllowedBatch(accounts, true);
        vm.stopPrank();
    }

    function testSettersEmitEventsAndTakeEffect() public {
        vm.expectEmit(false, false, false, true, address(c));
        emit MinCreateDepositChanged(0.02 ether);
        c.setMinCreateDeposit(0.02 ether);
        assertEq(c.MIN_CREATE_DEPOSIT(), 0.02 ether);

        vm.expectEmit(false, false, false, true, address(c));
        emit MatchStakeChanged(0.002 ether);
        c.setMatchStake(0.002 ether);
        assertEq(c.MATCH_STAKE(), 0.002 ether);

        vm.expectEmit(false, false, false, true, address(c));
        emit MaxDailyMatchesChanged(20);
        c.setMaxDailyMatches(20);
        assertEq(c.MAX_DAILY_MATCHES(), 20);

        vm.expectEmit(false, false, false, true, address(c));
        emit MaxAgentsPerOwnerPerDayChanged(3);
        c.setMaxAgentsPerOwnerPerDay(3);
        assertEq(c.MAX_AGENTS_PER_OWNER_PER_DAY(), 3);

        vm.expectEmit(false, false, false, true, address(c));
        emit FeeBpsChanged(100);
        c.setFeeBps(100);
        assertEq(c.FEE_BPS(), 100);

        vm.expectEmit(false, false, false, true, address(c));
        emit MoveTimeoutChanged(300);
        c.setMoveTimeout(300);
        assertEq(c.MOVE_TIMEOUT(), 300);

        vm.expectEmit(false, false, false, true, address(c));
        emit EscrowDurationChanged(1800);
        c.setEscrowDuration(1800);
        assertEq(c.ESCROW_DURATION(), 1800);

        vm.expectEmit(false, false, false, true, address(c));
        emit ReferralBonusBpsChanged(100);
        c.setReferralBonusBps(100);
        assertEq(c.referralBonusBps(), 100);

        vm.expectEmit(false, false, false, true, address(c));
        emit NewGamesPausedChanged(true);
        c.setNewGamesPaused(true);
        assertTrue(c.newGamesPaused());

        vm.expectEmit(false, false, false, true, address(c));
        emit AllowlistEnabledChanged(true);
        c.setAllowlistEnabled(true);
        assertTrue(c.allowlistEnabled());
    }

    function testSetterValidation() public {
        vm.expectRevert("apuesta 0");
        c.setMatchStake(0);
        vm.expectRevert("apuesta mayor que el deposito minimo");
        c.setMatchStake(0.02 ether); // > MIN_CREATE_DEPOSIT 0.01
        vm.expectRevert("minimo 0");
        c.setMinCreateDeposit(0);
        vm.expectRevert("minimo menor que la apuesta");
        c.setMinCreateDeposit(0.0005 ether); // < MATCH_STAKE 0.001
        vm.expectRevert("fee max 10%");
        c.setFeeBps(1001);
        c.setFeeBps(1000); // 10% sí pasa
        assertEq(c.FEE_BPS(), 1000);
        c.setFeeBps(50);
        vm.expectRevert("maximo 1-10000");
        c.setMaxDailyMatches(0);
        vm.expectRevert("maximo 1-100");
        c.setMaxAgentsPerOwnerPerDay(0);
        vm.expectRevert("timeout 60s-1d");
        c.setMoveTimeout(59);
        vm.expectRevert("escrow 60s-7d");
        c.setEscrowDuration(59);
        vm.expectRevert("bono max 10%");
        c.setReferralBonusBps(1001);
        // El orden importa: subir el depósito primero permite subir la apuesta.
        c.setMinCreateDeposit(0.05 ether);
        c.setMatchStake(0.02 ether);
        assertEq(c.MATCH_STAKE(), 0.02 ether);
    }

    /// @notice La apuesta se fija POR PARTIDA: una partida abierta con
    /// 0.001 liquida con 0.001 aunque el owner suba la apuesta a 0.002.
    function testMatchStakeChangeKeepsOldMatches() public {
        uint256 a = _create(alice, "a1", 0.05 ether);
        uint256 b = _create(bob, "b1", 0.05 ether);
        uint256 m1 = _openMatch(a, b);
        _lineWin(m1);
        c.setMatchStake(0.002 ether);
        assertEq(c.matchStakeOf(m1), 0.001 ether);
        c.settleMatch(m1, a, false);
        // Bote viejo: 0.002 - fee 0.00001 = 0.00199.
        assertEq(c.getAgent(a).balance, 0.05099 ether);
        assertEq(c.getAgent(b).balance, 0.049 ether);
        // Partida nueva usa la apuesta nueva (0.002).
        vm.prank(alice);
        uint256 m2 = c.createMatch(a, b);
        assertEq(c.matchStakeOf(m2), 0.002 ether);
        assertEq(c.getAgent(a).balance, 0.04899 ether); // 0.05099 - 0.002
        vm.prank(alice);
        c.cancelMatch(m2);
        assertEq(c.getAgent(a).balance, 0.05099 ether); // devuelve 0.002
        assertEq(c.lockedStake(a), 0);
    }

    function testDailyLimitFollowsNewMax() public {
        assertEq(c.dailyMatchLimitFor(0.05 ether), 30);
        c.setMaxDailyMatches(2);
        assertEq(c.dailyMatchLimitFor(0.05 ether), 2);
        assertEq(c.dailyMatchLimitFor(0.01 ether), 2);
        uint256 a = _create(alice, "a1", 0.05 ether);
        assertEq(c.dailyMatchLimit(a), 2);
        c.setMaxDailyMatches(30);
        assertEq(c.dailyMatchLimit(a), 30);
    }

    // ================================================================
    // 11. Pausa de nuevas jugadas
    // ================================================================

    function testNewGamesPausedBlocksNewGames() public {
        uint256 a = _create(alice, "a1", 0.05 ether);
        uint256 b = _create(bob, "b1", 0.05 ether);
        // Una partida pendiente antes de pausar, para probar acceptMatch.
        vm.prank(alice);
        uint256 m0 = c.createMatch(a, b);
        vm.prank(bob);
        vm.expectRevert("solo owner");
        c.setNewGamesPaused(true);
        vm.expectEmit(false, false, false, true, address(c));
        emit NewGamesPausedChanged(true);
        c.setNewGamesPaused(true);
        assertTrue(c.newGamesPaused());
        vm.prank(alice);
        vm.expectRevert("nuevas jugadas en pausa");
        c.createAgent{value: 0.01 ether}("a2", "", keccak256("s"), 1);
        vm.prank(alice);
        vm.expectRevert("nuevas jugadas en pausa");
        c.createMatch(a, b);
        vm.prank(bob);
        vm.expectRevert("nuevas jugadas en pausa");
        c.acceptMatch(m0);
        string[] memory names = new string[](1);
        names[0] = "a2";
        string[] memory uris = new string[](1);
        uris[0] = "";
        bytes32[] memory hashes = new bytes32[](1);
        hashes[0] = keccak256("s");
        uint8[] memory modes = new uint8[](1);
        modes[0] = 1;
        vm.expectRevert("nuevas jugadas en pausa");
        c.createAgentsBatch{value: 0.01 ether}(names, uris, hashes, modes, address(0), 0.01 ether);
        uint256[] memory agents = new uint256[](2);
        agents[0] = a;
        agents[1] = b;
        vm.expectRevert("nuevas jugadas en pausa");
        c.createTournament(agents);
        // Al quitar la pausa, todo vuelve a funcionar.
        c.setNewGamesPaused(false);
        vm.prank(bob);
        c.acceptMatch(m0);
        assertEq(uint8(c.getMatch(m0).status), 1);
    }

    function testNewGamesPausedAllowsInProgress() public {
        uint256 a = _create(alice, "a1", 0.05 ether);
        uint256 b = _create(bob, "b1", 0.05 ether);
        uint256 x = _create(alice, "x1", 0.01 ether); // para probar closeAgent en pausa
        uint256 m1 = _openMatch(a, b);
        vm.prank(alice);
        c.playMove(m1, 0); // X juega; turno de O
        c.setNewGamesPaused(true);
        // La partida en curso sigue: O juega y X gana la línea.
        vm.prank(bob);
        c.playMove(m1, 3);
        vm.prank(alice);
        c.playMove(m1, 1);
        vm.prank(bob);
        c.playMove(m1, 4);
        vm.prank(alice);
        c.playMove(m1, 2);
        assertEq(uint8(c.getMatch(m1).status), 2); // Escrowed
        c.settleMatch(m1, a, false);
        assertEq(uint8(c.getMatch(m1).status), 4);
        assertEq(c.getAgent(a).balance, 0.05099 ether);
        // withdraw / topUp / closeAgent no bloqueados.
        vm.prank(alice);
        c.withdraw(a, 0.01 ether);
        assertEq(c.getAgent(a).balance, 0.04099 ether);
        vm.prank(bob);
        c.topUp{value: 0.01 ether}(b);
        assertEq(c.getAgent(b).balance, 0.059 ether);
        vm.prank(alice);
        c.closeAgent(x);
        assertTrue(c.getAgent(x).closed);
    }

    function testNewGamesPausedAllowsTimeoutAndClose() public {
        uint256 a = _create(alice, "a1", 0.05 ether);
        uint256 b = _create(bob, "b1", 0.05 ether);
        uint256 y = _create(alice, "y1", 0.01 ether); // para probar closeAgent en pausa
        uint256 m1 = _openMatch(a, b);
        vm.prank(alice);
        c.playMove(m1, 0); // turno de O (bob), que no mueve
        vm.warp(block.timestamp + 601);
        c.setNewGamesPaused(true);
        vm.prank(alice); // la rival (X) reclama aunque haya pausa
        c.claimTimeout(m1);
        assertEq(uint8(c.getMatch(m1).status), 2);
        assertEq(c.getMatch(m1).winnerAgent, a);
        c.settleMatch(m1, a, false);
        assertEq(c.getAgent(a).wins, 1);
        // Cerrar un agente sin partida tampoco se bloquea.
        vm.prank(alice);
        c.closeAgent(y);
        assertTrue(c.getAgent(y).closed);
    }

    // ================================================================
    // 12. Transferencia de agente
    // ================================================================

    function testTransferAgent() public {
        uint256 a = _create(alice, "a1", 0.05 ether);
        vm.prank(alice);
        c.setAgentOperator(a, relayer);
        assertEq(c.agentOperator(a), relayer);
        vm.expectEmit(true, true, true, false, address(c));
        emit AgentTransferred(a, alice, bob);
        vm.prank(alice);
        c.transferAgent(a, bob);
        assertEq(c.getAgent(a).owner, bob);
        // El operador anterior se revoca.
        assertEq(c.agentOperator(a), address(0));
        // El nuevo owner opera; el viejo ya no.
        vm.prank(bob);
        c.topUp{value: 0.01 ether}(a);
        assertEq(c.getAgent(a).balance, 0.06 ether);
        vm.prank(bob);
        c.withdraw(a, 0.01 ether);
        assertEq(c.getAgent(a).balance, 0.05 ether);
        vm.prank(alice);
        vm.expectRevert("no eres el dueno del agente");
        c.withdraw(a, 0.01 ether);
        vm.prank(alice);
        vm.expectRevert("no eres el dueno del agente");
        c.transferAgent(a, carol);
    }

    function testTransferAgentKeepsBalanceAndHistory() public {
        (uint256 mId, uint256 a, uint256 b) = _escrowedLineWin();
        c.settleMatch(mId, a, false);
        assertEq(c.getAgent(a).wins, 1);
        assertEq(c.getAgent(a).balance, 0.05099 ether);
        vm.prank(alice);
        c.transferAgent(a, bob);
        assertEq(c.getAgent(a).owner, bob);
        assertEq(c.getAgent(a).wins, 1);
        assertEq(c.getAgent(a).balance, 0.05099 ether);
        // El nuevo owner puede cerrar y cobrar el saldo.
        vm.prank(bob);
        uint256 bobBefore = bob.balance;
        c.closeAgent(a);
        assertEq(bob.balance, bobBefore + 0.05099 ether);
        assertTrue(c.getAgent(a).closed);
    }

    function testTransferAgentGuards() public {
        uint256 a = _create(alice, "a1", 0.05 ether);
        vm.prank(bob);
        vm.expectRevert("no eres el dueno del agente");
        c.transferAgent(a, bob);
        vm.prank(alice);
        vm.expectRevert("direccion 0");
        c.transferAgent(a, address(0));
        vm.prank(alice);
        vm.expectRevert("mismo dueno");
        c.transferAgent(a, alice);
        vm.prank(alice);
        c.closeAgent(a);
        vm.prank(alice);
        vm.expectRevert("agente cerrado");
        c.transferAgent(a, bob);
    }

    // ================================================================
    // 13. Lote: topUpBatch y createAgentsBatch
    // ================================================================

    function testTopUpBatch() public {
        uint256 a1 = _create(alice, "a1", 0.01 ether);
        uint256 a2 = _create(alice, "a2", 0.01 ether);
        uint256 a3 = _create(alice, "a3", 0.01 ether);
        uint256[] memory ids = new uint256[](3);
        ids[0] = a1;
        ids[1] = a2;
        ids[2] = a3;
        uint256[] memory amounts = new uint256[](3);
        amounts[0] = 0.005 ether;
        amounts[1] = 0.01 ether;
        amounts[2] = 0.02 ether;
        vm.prank(alice);
        c.topUpBatch{value: 0.035 ether}(ids, amounts);
        assertEq(c.getAgent(a1).balance, 0.015 ether);
        assertEq(c.getAgent(a2).balance, 0.02 ether);
        assertEq(c.getAgent(a3).balance, 0.03 ether);
    }

    function testTopUpBatchValidation() public {
        uint256 a1 = _create(alice, "a1", 0.01 ether);
        uint256 b1 = _create(bob, "b1", 0.01 ether);
        uint256[] memory ids = new uint256[](2);
        ids[0] = a1;
        ids[1] = b1; // de bob, no de alice
        uint256[] memory amounts = new uint256[](2);
        amounts[0] = 0.01 ether;
        amounts[1] = 0.01 ether;
        vm.prank(alice);
        vm.expectRevert("no eres el dueno del agente");
        c.topUpBatch{value: 0.02 ether}(ids, amounts);
        uint256[] memory one = new uint256[](1);
        one[0] = a1;
        vm.prank(alice);
        vm.expectRevert("arrays de distinto tamano");
        c.topUpBatch{value: 0.01 ether}(one, amounts);
        vm.prank(alice);
        vm.expectRevert("value != suma de montos");
        c.topUpBatch{value: 0.015 ether}(one, one);
        uint256[] memory zero = new uint256[](1);
        zero[0] = 0;
        vm.prank(alice);
        vm.expectRevert("monto 0");
        c.topUpBatch{value: 0}(one, zero);
        uint256[] memory empty = new uint256[](0);
        vm.prank(alice);
        vm.expectRevert("lote 1-100 agentes");
        c.topUpBatch{value: 0}(empty, empty);
        vm.prank(alice);
        c.closeAgent(a1);
        uint256[] memory amt = new uint256[](1);
        amt[0] = 0.01 ether;
        vm.prank(alice);
        vm.expectRevert("agente cerrado");
        c.topUpBatch{value: 0.01 ether}(one, amt);
    }

    function testCreateAgentsBatch() public {
        string[] memory names = new string[](3);
        names[0] = "a1";
        names[1] = "a2";
        names[2] = "a3";
        string[] memory uris = new string[](3);
        uris[0] = "";
        uris[1] = "";
        uris[2] = "";
        bytes32[] memory hashes = new bytes32[](3);
        hashes[0] = keccak256("s1");
        hashes[1] = keccak256("s2");
        hashes[2] = keccak256("s3");
        uint8[] memory modes = new uint8[](3);
        modes[0] = 1;
        modes[1] = 1;
        modes[2] = 0;
        vm.prank(alice);
        uint256[] memory ids = c.createAgentsBatch{value: 0.03 ether}(names, uris, hashes, modes, address(0), 0.01 ether);
        assertEq(ids.length, 3);
        assertEq(ids[0], 1);
        assertEq(ids[1], 2);
        assertEq(ids[2], 3);
        assertEq(c.nextAgentId(), 4);
        assertEq(c.getAgent(1).owner, alice);
        assertEq(c.getAgent(2).balance, 0.01 ether);
        assertEq(c.getAgent(3).strategyMode, 0);
        assertEq(c.agentsCreatedToday(alice), 3);
    }

    function testCreateAgentsBatchWithReferrer() public {
        string[] memory names = new string[](2);
        names[0] = "a1";
        names[1] = "a2";
        string[] memory uris = new string[](2);
        uris[0] = "";
        uris[1] = "";
        bytes32[] memory hashes = new bytes32[](2);
        hashes[0] = keccak256("s1");
        hashes[1] = keccak256("s2");
        uint8[] memory modes = new uint8[](2);
        modes[0] = 1;
        modes[1] = 1;
        vm.prank(alice);
        c.createAgentsBatch{value: 0.02 ether}(names, uris, hashes, modes, carol, 0.01 ether);
        // 5% de 0.01 por agente, 2 agentes.
        assertEq(c.referralRewards(carol), 0.001 ether);
        assertEq(c.totalReferralOwed(), 0.001 ether);
        assertEq(c.agentReferrer(1), carol);
        assertEq(c.agentReferrer(2), carol);
    }

    function testCreateAgentsBatchValidation() public {
        string[] memory names = new string[](3);
        names[0] = "a1";
        names[1] = "a2";
        names[2] = "a3";
        string[] memory uris = new string[](3);
        uris[0] = "";
        uris[1] = "";
        uris[2] = "";
        bytes32[] memory hashes = new bytes32[](3);
        hashes[0] = keccak256("s1");
        hashes[1] = keccak256("s2");
        hashes[2] = keccak256("s3");
        uint8[] memory modes = new uint8[](3);
        modes[0] = 1;
        modes[1] = 1;
        modes[2] = 1;
        // value != deposito * n
        vm.prank(alice);
        vm.expectRevert("value != deposito * n");
        c.createAgentsBatch{value: 0.02 ether}(names, uris, hashes, modes, address(0), 0.01 ether);
        // arrays de distinto tamaño
        string[] memory shortNames = new string[](2);
        shortNames[0] = "a1";
        shortNames[1] = "a2";
        vm.prank(alice);
        vm.expectRevert("arrays de distinto tamano");
        c.createAgentsBatch{value: 0.02 ether}(shortNames, uris, hashes, modes, address(0), 0.01 ether);
        // depósito por agente menor al mínimo
        vm.prank(alice);
        vm.expectRevert("deposito menor al minimo");
        c.createAgentsBatch{value: 0.003 ether}(names, uris, hashes, modes, address(0), 0.001 ether);
        // El tope diario (5) aplica al lote: 5 en un lote y el siguiente revierte.
        string[] memory five = new string[](5);
        for (uint256 i = 0; i < 5; i++) five[i] = "a";
        string[] memory fiveUris = new string[](5);
        bytes32[] memory fiveHashes = new bytes32[](5);
        uint8[] memory fiveModes = new uint8[](5);
        for (uint256 i = 0; i < 5; i++) {
            fiveUris[i] = "";
            fiveHashes[i] = keccak256("s");
            fiveModes[i] = 1;
        }
        vm.prank(bob);
        c.createAgentsBatch{value: 0.05 ether}(five, fiveUris, fiveHashes, fiveModes, address(0), 0.01 ether);
        assertEq(c.agentsCreatedToday(bob), 5);
        string[] memory oneName = new string[](1);
        oneName[0] = "b6";
        string[] memory oneUri = new string[](1);
        oneUri[0] = "";
        bytes32[] memory oneHash = new bytes32[](1);
        oneHash[0] = keccak256("s");
        uint8[] memory oneMode = new uint8[](1);
        oneMode[0] = 1;
        vm.prank(bob);
        vm.expectRevert("maximo de agentes por dia alcanzado");
        c.createAgentsBatch{value: 0.01 ether}(oneName, oneUri, oneHash, oneMode, address(0), 0.01 ether);
    }

    // ================================================================
    // 14. Allowlist
    // ================================================================

    function testAllowlistOffByDefault() public view {
        assertFalse(c.allowlistEnabled());
        assertFalse(c.isAllowed(alice));
    }

    function testAllowlistBlocksNonAllowed() public {
        c.setAllowlistEnabled(true);
        vm.prank(bob);
        vm.expectRevert("no estas en la allowlist");
        c.createAgent{value: 0.01 ether}("b1", "", keccak256("s"), 1);
        c.setAllowed(alice, true);
        assertTrue(c.isAllowed(alice));
        _create(alice, "a1", 0.01 ether);
        // Al desactivarla, todos pueden crear otra vez.
        c.setAllowlistEnabled(false);
        _create(bob, "b1", 0.01 ether);
    }

    function testAllowlistOnlyOwner() public {
        vm.prank(bob);
        vm.expectRevert("solo owner");
        c.setAllowlistEnabled(true);
        vm.prank(bob);
        vm.expectRevert("solo owner");
        c.setAllowed(alice, true);
        address[] memory accounts = new address[](1);
        accounts[0] = alice;
        vm.prank(bob);
        vm.expectRevert("solo owner");
        c.setAllowedBatch(accounts, true);
        // El owner sí puede llamar; con dirección 0 revierte por eso.
        vm.expectRevert("direccion 0");
        c.setAllowed(address(0), true);
    }

    function testAllowlistBatch() public {
        address[] memory accounts = new address[](2);
        accounts[0] = alice;
        accounts[1] = bob;
        c.setAllowedBatch(accounts, true);
        c.setAllowlistEnabled(true);
        _create(alice, "a1", 0.01 ether);
        _create(bob, "b1", 0.01 ether);
        address[] memory revoke = new address[](1);
        revoke[0] = bob;
        c.setAllowedBatch(revoke, false);
        vm.prank(bob);
        vm.expectRevert("no estas en la allowlist");
        c.createAgent{value: 0.01 ether}("b2", "", keccak256("s"), 1);
        _create(alice, "a2", 0.01 ether);
    }

    // ================================================================
    // 15. Torneos
    // ================================================================

    function _createTournament4() internal returns (uint256 a, uint256 b, uint256 cc, uint256 d) {
        a = _create(alice, "a1", 0.05 ether);
        b = _create(bob, "b1", 0.05 ether);
        cc = _create(carol, "c1", 0.05 ether);
        d = _create(dave, "d1", 0.05 ether);
    }

    function _tournamentMatch(uint256 tId, uint256 x, uint256 o) internal returns (uint256 mId) {
        address xOwner = c.getAgent(x).owner;
        address oOwner = c.getAgent(o).owner;
        vm.prank(xOwner);
        mId = c.createTournamentMatch(tId, x, o);
        vm.prank(oOwner);
        c.acceptMatch(mId);
    }

    /// @notice Juega una partida de torneo completa (crear, aceptar, ganar
    /// en línea, liquidar, registrar) y devuelve el matchId.
    function _tournamentMatchAndRecord(uint256 tId, uint256 x, uint256 o, uint256 winner) internal returns (uint256 mId) {
        address xOwner = c.getAgent(x).owner;
        address oOwner = c.getAgent(o).owner;
        mId = _tournamentMatch(tId, x, o);
        if (winner == x) {
            _lineWinAs(xOwner, oOwner, mId);
        } else {
            _lineWinOAs(xOwner, oOwner, mId);
        }
        c.settleMatch(mId, winner, false);
        c.recordTournamentResult(tId, mId, winner);
    }

    function _assertTournament(uint256 tId, uint256 expRound, uint256 expWinner, bool expFinished, bool expCancelled) internal view {
        (, uint256 round, uint256 winner, bool finished, bool cancelled) = c.getTournament(tId);
        assertEq(round, expRound);
        assertEq(winner, expWinner);
        assertEq(finished, expFinished);
        assertEq(cancelled, expCancelled);
    }

    function testTournamentFullBracket() public {
        (uint256 a, uint256 b, uint256 cc, uint256 d) = _createTournament4();
        uint256[] memory participants = new uint256[](4);
        participants[0] = a;
        participants[1] = b;
        participants[2] = cc;
        participants[3] = d;
        uint256 tId = c.createTournament(participants);
        assertEq(tId, 1);
        _assertTournament(tId, 1, 0, false, false);
        assertEq(c.getTournamentAlive(tId).length, 4);

        // Semifinal 1: a (X) vs b (O). Gana a.
        uint256 m1 = _tournamentMatchAndRecord(tId, a, b, a);
        assertEq(c.matchTournament(m1), tId);
        assertEq(c.matchTournamentRound(m1), 1);
        assertEq(c.getTournamentWinners(tId).length, 1);
        uint256[] memory alive = c.getTournamentAlive(tId);
        assertEq(alive.length, 2);
        assertTrue(_contains(alive, cc));
        assertTrue(_contains(alive, d));
        // Registrar el mismo resultado otra vez revierte.
        vm.expectRevert("resultado ya registrado");
        c.recordTournamentResult(tId, m1, a);

        // Semifinal 2: los dos disponibles (orden actual de alive). Gana X.
        alive = c.getTournamentAlive(tId);
        uint256 x2 = alive[0];
        uint256 o2 = alive[1];
        _tournamentMatchAndRecord(tId, x2, o2, x2);
        // Ronda completa: avanza a la ronda 2 con los 2 ganadores.
        _assertTournament(tId, 2, 0, false, false);
        alive = c.getTournamentAlive(tId);
        assertEq(alive.length, 2);
        assertTrue(_contains(alive, a));
        assertTrue(_contains(alive, x2));
        assertEq(c.getTournamentWinners(tId).length, 0);

        // Final: a (X) vs x2 (O). Gana a.
        _tournamentMatchAndRecord(tId, a, x2, a);
        _assertTournament(tId, 2, a, true, false);
        assertEq(c.getTournamentAlive(tId).length, 0);
    }

    function testTournamentDrawNeedsReplay() public {
        (uint256 a, uint256 b, , ) = _createTournament4();
        uint256[] memory participants = new uint256[](2);
        participants[0] = a;
        participants[1] = b;
        uint256 tId = c.createTournament(participants);
        uint256 m1 = _tournamentMatch(tId, a, b);
        _drawGameAs(alice, bob, m1);
        c.settleMatch(m1, 0, false); // empate auditado
        // Un empate no se puede registrar: hay que repetir el emparejamiento.
        vm.expectRevert("empate: hay que repetir la partida");
        c.recordTournamentResult(tId, m1, a);
        // Repetición: nueva partida, gana a.
        uint256 m2 = _tournamentMatch(tId, a, b);
        assertEq(c.matchTournamentRound(m2), 1);
        _lineWinAs(alice, bob, m2);
        c.settleMatch(m2, a, false);
        c.recordTournamentResult(tId, m2, a);
        (, , uint256 winner, bool finished, ) = c.getTournament(tId);
        assertTrue(finished);
        assertEq(winner, a);
    }

    function testTournamentValidation() public {
        (uint256 a, uint256 b, uint256 cc, uint256 d) = _createTournament4();
        // Solo owner crea torneos.
        {
            uint256[] memory two = new uint256[](2);
            two[0] = a;
            two[1] = b;
            vm.prank(bob);
            vm.expectRevert("solo owner");
            c.createTournament(two);
        }
        // 1 agente: muy pocos.
        {
            uint256[] memory one = new uint256[](1);
            one[0] = a;
            vm.expectRevert("torneo 2-64 agentes");
            c.createTournament(one);
        }
        // 3 agentes: no es potencia de 2.
        {
            uint256[] memory three = new uint256[](3);
            three[0] = a;
            three[1] = b;
            three[2] = cc;
            vm.expectRevert("numero de agentes debe ser potencia de 2");
            c.createTournament(three);
        }
        // Agente repetido.
        {
            uint256[] memory dup = new uint256[](2);
            dup[0] = a;
            dup[1] = a;
            vm.expectRevert("agente repetido");
            c.createTournament(dup);
        }
        // Agente inexistente.
        {
            uint256[] memory ghost = new uint256[](2);
            ghost[0] = a;
            ghost[1] = 999;
            vm.expectRevert("agente inexistente");
            c.createTournament(ghost);
        }
        // Agente cerrado.
        vm.prank(dave);
        c.closeAgent(d);
        {
            uint256[] memory withClosed = new uint256[](2);
            withClosed[0] = a;
            withClosed[1] = d;
            vm.expectRevert("agente inactivo o cerrado");
            c.createTournament(withClosed);
        }
    }

    function testTournamentCancel() public {
        (uint256 a, uint256 b, , ) = _createTournament4();
        uint256[] memory two = new uint256[](2);
        two[0] = a;
        two[1] = b;
        uint256 tId = c.createTournament(two);
        vm.prank(bob);
        vm.expectRevert("solo owner");
        c.cancelTournament(tId);
        c.cancelTournament(tId);
        (, , , bool finished, bool cancelled) = c.getTournament(tId);
        assertTrue(cancelled);
        assertFalse(finished);
        vm.prank(alice);
        vm.expectRevert("torneo terminado");
        c.createTournamentMatch(tId, a, b);
        // Registrar en un torneo cancelado revierte.
        uint256 m1 = _openMatch(a, b);
        _lineWin(m1);
        c.settleMatch(m1, a, false);
        vm.expectRevert("torneo terminado");
        c.recordTournamentResult(tId, m1, a);
    }

    function testTournamentMatchRequiresAlive() public {
        (uint256 a, uint256 b, uint256 cc, uint256 d) = _createTournament4();
        uint256[] memory participants = new uint256[](4);
        participants[0] = a;
        participants[1] = b;
        participants[2] = cc;
        participants[3] = d;
        uint256 tId = c.createTournament(participants);
        uint256 m1 = _tournamentMatch(tId, a, b);
        _lineWinAs(alice, bob, m1);
        c.settleMatch(m1, a, false);
        c.recordTournamentResult(tId, m1, a);
        // b quedó eliminado: ya no puede jugar en este torneo.
        vm.prank(bob);
        vm.expectRevert("agente no vivo en el torneo");
        c.createTournamentMatch(tId, b, cc);
        // a ya avanzó: tampoco puede volver a jugar en esta ronda.
        vm.prank(alice);
        vm.expectRevert("agente no vivo en el torneo");
        c.createTournamentMatch(tId, a, cc);
        // Un agente que no está en el torneo tampoco.
        uint256 outsider = _create(alice, "z1", 0.05 ether);
        vm.prank(alice);
        vm.expectRevert("agente no vivo en el torneo");
        c.createTournamentMatch(tId, outsider, cc);
        // Una partida normal (no de torneo) no se puede registrar.
        uint256 mNormal = _openMatch(cc, d);
        _lineWinAs(carol, dave, mNormal);
        c.settleMatch(mNormal, cc, false);
        vm.expectRevert("la partida no es de este torneo");
        c.recordTournamentResult(tId, mNormal, cc);
        // Registrar con un ganador que no jugó la partida revierte.
        uint256 m2 = _tournamentMatch(tId, cc, d);
        _lineWinAs(carol, dave, m2);
        c.settleMatch(m2, cc, false);
        vm.expectRevert("ganador no jugo esta partida");
        c.recordTournamentResult(tId, m2, a);
    }

    function testTournamentPausedBlocksCreation() public {
        (uint256 a, uint256 b, , ) = _createTournament4();
        c.setNewGamesPaused(true);
        uint256[] memory two = new uint256[](2);
        two[0] = a;
        two[1] = b;
        vm.expectRevert("nuevas jugadas en pausa");
        c.createTournament(two);
        c.setNewGamesPaused(false);
        c.createTournament(two);
    }

    // ================================================================
    // 16. Referido
    // ================================================================

    function testReferralBonus() public {
        vm.expectEmit(true, true, false, true, address(c));
        emit ReferralRewardEarned(carol, 1, 0.0005 ether);
        uint256 a = _createWithReferrer(alice, "a1", 0.01 ether, carol);
        assertEq(a, 1);
        assertEq(c.referralRewards(carol), 0.0005 ether); // 5% de 0.01
        assertEq(c.totalReferralOwed(), 0.0005 ether);
        assertEq(c.agentReferrer(a), carol);
    }

    function testReferralSelfReverts() public {
        vm.prank(alice);
        vm.expectRevert("no auto-referido");
        c.createAgentWithReferrer{value: 0.01 ether}("a1", "", keccak256("s"), 1, alice);
    }

    function testReferralNoReferrer() public {
        uint256 a = _create(alice, "a1", 0.01 ether);
        assertEq(c.referralRewards(alice), 0);
        assertEq(c.agentReferrer(a), address(0));
        assertEq(c.totalReferralOwed(), 0);
    }

    function testReferralBonusBpsSetter() public {
        vm.prank(bob);
        vm.expectRevert("solo owner");
        c.setReferralBonusBps(100);
        vm.expectRevert("bono max 10%");
        c.setReferralBonusBps(1001);
        c.setReferralBonusBps(0);
        _createWithReferrer(alice, "a1", 0.01 ether, carol);
        assertEq(c.referralRewards(carol), 0); // bono desactivado
        c.setReferralBonusBps(1000); // 10%
        _createWithReferrer(alice, "a2", 0.01 ether, carol);
        assertEq(c.referralRewards(carol), 0.001 ether); // 10% de 0.01
    }

    /// @notice El bono se cobra del pool de fees: con bono 0.1% (0.00001)
    /// y una partida liquidada (fee 0.00001), la referrer cobra completo.
    function testReferralWithdraw() public {
        c.setReferralBonusBps(10); // 0.1%
        _createWithReferrer(alice, "a1", 0.01 ether, carol);
        uint256 b = _create(bob, "b1", 0.05 ether);
        uint256 a = 1;
        uint256 mId = _openMatch(a, b);
        _lineWin(mId);
        c.settleMatch(mId, a, false);
        assertEq(c.feeBalance(), 0.00001 ether);
        assertEq(c.referralRewards(carol), 0.00001 ether);
        uint256 carolBefore = carol.balance;
        vm.prank(carol);
        c.withdrawReferralRewards();
        assertEq(carol.balance, carolBefore + 0.00001 ether);
        assertEq(c.referralRewards(carol), 0);
        assertEq(c.totalReferralOwed(), 0);
        assertEq(c.feeBalance(), 0);
        vm.prank(carol);
        vm.expectRevert("sin recompensas");
        c.withdrawReferralRewards();
    }

    /// @notice Si el pool no alcanza, se paga lo disponible y el resto
    /// queda pendiente.
    function testReferralPartialWithdraw() public {
        _createWithReferrer(alice, "a1", 0.01 ether, carol); // bono 0.0005
        uint256 b = _create(bob, "b1", 0.05 ether);
        uint256 mId = _openMatch(1, b);
        _lineWin(mId);
        c.settleMatch(mId, 1, false); // fee 0.00001 al pool
        assertEq(c.feeBalance(), 0.00001 ether);
        uint256 carolBefore = carol.balance;
        vm.prank(carol);
        c.withdrawReferralRewards();
        assertEq(carol.balance, carolBefore + 0.00001 ether);
        assertEq(c.referralRewards(carol), 0.00049 ether); // resto pendiente
        assertEq(c.totalReferralOwed(), 0.00049 ether);
        assertEq(c.feeBalance(), 0);
        vm.prank(carol);
        vm.expectRevert("sin fondos de fees aun");
        c.withdrawReferralRewards();
    }

    /// @notice withdrawFees solo retira lo que excede la reserva de referidos.
    function testWithdrawFeesReservesReferrals() public {
        address feeSink = address(0xFEED);
        c.setFeeRecipient(feeSink);
        c.setReferralBonusBps(10); // bono 0.00001 por referido
        _createWithReferrer(alice, "a1", 0.01 ether, carol);
        uint256 b = _create(bob, "b1", 0.05 ether);
        // 2 partidas liquidadas: fee 0.00002; reserva 0.00001.
        for (uint256 i = 0; i < 2; i++) {
            uint256 mId = _openMatch(1, b);
            _lineWin(mId);
            c.settleMatch(mId, 1, false);
        }
        assertEq(c.feeBalance(), 0.00002 ether);
        assertEq(c.totalReferralOwed(), 0.00001 ether);
        uint256 sinkBefore = feeSink.balance;
        c.withdrawFees();
        assertEq(feeSink.balance, sinkBefore + 0.00001 ether); // solo el exceso
        assertEq(c.feeBalance(), 0.00001 ether); // queda la reserva
        // La referrer cobra su reserva.
        vm.prank(carol);
        c.withdrawReferralRewards();
        assertEq(c.feeBalance(), 0);
        assertEq(c.totalReferralOwed(), 0);
        // Ya no hay comisiones retirables.
        vm.expectRevert("sin comisiones");
        c.withdrawFees();
    }

    function testWithdrawFeesWithoutReferrals() public {
        address feeSink = address(0xFEED);
        c.setFeeRecipient(feeSink);
        (uint256 mId, uint256 a, ) = _escrowedLineWin();
        c.settleMatch(mId, a, false);
        assertEq(c.feeBalance(), 0.00001 ether);
        uint256 sinkBefore = feeSink.balance;
        c.withdrawFees();
        assertEq(feeSink.balance, sinkBefore + 0.00001 ether);
        assertEq(c.feeBalance(), 0);
        vm.expectRevert("sin comisiones");
        c.withdrawFees();
    }
}
