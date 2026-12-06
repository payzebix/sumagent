// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import "../contracts/SumAgentV8.sol";

/// @notice Tests v7: escrow + auditoría post-partida, fee 0.5%, freeBalance saturado.
///  - _finish ya NO paga: la partida queda Escrowed (2) con ganador provisional
///    y deadline +1h; los contadores solo se actualizan en la liquidación.
///  - settleMatch: solo auditor. settleDefault: cualquiera tras el deadline.
///  - Status enum v7: Pending=0, Active=1, Escrowed=2, Cancelled=3, Settled=4.
contract SumAgentV8Test is Test {
    SumAgentV8 c;
    address alice = address(0xA11CE);
    address bob = address(0xB0B);
    address relayer = address(0xFE1A7E5);

    function setUp() public {
        c = new SumAgentV8(); // owner + auditor = este contrato de test
        vm.deal(alice, 10 ether);
        vm.deal(bob, 10 ether);
        vm.deal(relayer, 10 ether);
    }

    function _create(address who, string memory name, uint256 deposit) internal returns (uint256) {
        vm.prank(who);
        return c.createAgent{value: deposit}(name, "", keccak256("s"), 1);
    }

    function _openMatch(uint256 a, uint256 b) internal returns (uint256) {
        vm.prank(c.getAgent(a).owner);
        uint256 mId = c.createMatch(a, b);
        vm.prank(c.getAgent(b).owner);
        c.acceptMatch(mId);
        return mId;
    }

    /// @notice X gana en línea: X 0,1,2 — O juega 3,4.
    function _lineWin(uint256 mId) internal {
        vm.prank(alice);
        c.playMove(mId, 0); // X
        vm.prank(bob);
        c.playMove(mId, 3); // O
        vm.prank(alice);
        c.playMove(mId, 1); // X
        vm.prank(bob);
        c.playMove(mId, 4); // O
        vm.prank(alice);
        c.playMove(mId, 2); // X gana la fila superior
    }

    /// @notice Empate en 9 jugadas: X 0,2,3,7,8 — O 1,4,5,6.
    function _drawGame(uint256 mId) internal {
        vm.prank(alice);
        c.playMove(mId, 0);
        vm.prank(bob);
        c.playMove(mId, 1);
        vm.prank(alice);
        c.playMove(mId, 2);
        vm.prank(bob);
        c.playMove(mId, 4);
        vm.prank(alice);
        c.playMove(mId, 3);
        vm.prank(bob);
        c.playMove(mId, 5);
        vm.prank(alice);
        c.playMove(mId, 7);
        vm.prank(bob);
        c.playMove(mId, 6);
        vm.prank(alice);
        c.playMove(mId, 8);
    }

    function _escrowedLineWin() internal returns (uint256 mId, uint256 a, uint256 b) {
        a = _create(alice, "a1", 0.05 ether);
        b = _create(bob, "b1", 0.05 ether);
        mId = _openMatch(a, b);
        _lineWin(mId);
    }

    // ---- 1. Fee 0.5% ----
    function testFeeIsHalfPercent() public {
        (uint256 mId, uint256 a, uint256 b) = _escrowedLineWin();
        c.settleMatch(mId, a, false);
        assertEq(c.getAgent(a).balance, 0.05099 ether); // 0.05 - 0.01 + 0.0199
        assertEq(c.getAgent(b).balance, 0.049 ether); // 0.05 - 0.001, pierde el stake
        assertEq(c.feeBalance(), 0.00001 ether);
        assertEq(c.FEE_BPS(), 50);
    }

    // ---- 2. Escrow hold ----
    function testEscrowHoldAfterLineWin() public {
        (uint256 mId, uint256 a, uint256 b) = _escrowedLineWin();
        SumAgentV8.Match memory m = c.getMatch(mId);
        assertEq(uint8(m.status), uint8(SumAgentV8.MatchStatus.Escrowed));
        assertEq(uint8(m.status), 2);
        assertEq(m.winnerAgent, a); // ganador PROVISIONAL
        assertEq(m.escrowDeadline, block.timestamp + 1 hours);
        // Sin pago todavía: saldos intactos y stake bloqueado.
        assertEq(c.getAgent(a).balance, 0.049 ether);
        assertEq(c.getAgent(b).balance, 0.049 ether);
        assertEq(c.lockedStake(a), 0.001 ether);
        assertEq(c.lockedStake(b), 0.001 ether);
        assertEq(c.feeBalance(), 0);
        // Contadores NO se tocan en _finish.
        assertEq(c.getAgent(a).wins, 0);
        assertEq(c.getAgent(b).losses, 0);
    }

    // ---- 3. Settle por auditor ----
    function testSettleByAuditorPaysWinner() public {
        (uint256 mId, uint256 a, uint256 b) = _escrowedLineWin();
        c.settleMatch(mId, a, false);
        SumAgentV8.Match memory m = c.getMatch(mId);
        assertEq(uint8(m.status), uint8(SumAgentV8.MatchStatus.Settled));
        assertEq(uint8(m.status), 4);
        assertEq(c.getAgent(a).balance, 0.05099 ether);
        assertEq(c.getAgent(b).balance, 0.049 ether);
        assertEq(c.lockedStake(a), 0);
        assertEq(c.lockedStake(b), 0);
        assertEq(c.getAgent(a).wins, 1);
        assertEq(c.getAgent(b).losses, 1);
        assertEq(c.feeBalance(), 0.00001 ether);
    }

    /// El auditor puede ANULAR el resultado provisional: si X violó su
    /// estrategia, gana O aunque X hizo la línea.
    function testAuditorCanOverturnProvisionalWinner() public {
        (uint256 mId, uint256 a, uint256 b) = _escrowedLineWin();
        c.settleMatch(mId, b, false);
        assertEq(c.getAgent(b).balance, 0.05099 ether);
        assertEq(c.getAgent(a).balance, 0.049 ether);
        assertEq(c.getAgent(b).wins, 1);
        assertEq(c.getAgent(a).losses, 1);
        assertEq(c.getAgent(a).wins, 0);
    }

    // ---- 4. Settle por no-auditor revierte ----
    function testSettleByNonAuditorReverts() public {
        (uint256 mId, uint256 a, ) = _escrowedLineWin();
        vm.prank(alice);
        vm.expectRevert("solo auditor");
        c.settleMatch(mId, a, false);
        vm.prank(bob);
        vm.expectRevert("solo auditor");
        c.settleMatch(mId, a, false);
        // Sigue en escrow, sin pagar.
        assertEq(uint8(c.getMatch(mId).status), 2);
        assertEq(c.getAgent(a).balance, 0.049 ether);
    }

    function testSettleWithInvalidWinnerReverts() public {
        (uint256 mId, , ) = _escrowedLineWin();
        vm.expectRevert("ganador final invalido");
        c.settleMatch(mId, 999, false);
    }

    // ---- 5. Ambos violaron: todo al fee ----
    function testBothViolateAllToFee() public {
        (uint256 mId, uint256 a, uint256 b) = _escrowedLineWin();
        c.settleMatch(mId, a, true);
        assertEq(uint8(c.getMatch(mId).status), 4);
        assertEq(c.feeBalance(), 0.002 ether); // bote entero al fee
        assertEq(c.getAgent(a).balance, 0.049 ether); // nadie gana nada
        assertEq(c.getAgent(b).balance, 0.049 ether);
        assertEq(c.getAgent(a).wins, 0);
        assertEq(c.getAgent(b).wins, 0);
        assertEq(c.lockedStake(a), 0);
        assertEq(c.lockedStake(b), 0);
    }

    // ---- 6. Empate liquidado ----
    function testDrawSettle() public {
        uint256 a = _create(alice, "a1", 0.05 ether);
        uint256 b = _create(bob, "b1", 0.05 ether);
        uint256 mId = _openMatch(a, b);
        _drawGame(mId);
        assertEq(uint8(c.getMatch(mId).status), 2);
        assertEq(c.getMatch(mId).winnerAgent, 0);
        c.settleMatch(mId, 0, false);
        assertEq(uint8(c.getMatch(mId).status), 4);
        assertEq(c.getAgent(a).balance, 0.049995 ether); // 0.04 + 0.000995
        assertEq(c.getAgent(b).balance, 0.049995 ether);
        assertEq(c.getAgent(a).draws, 1);
        assertEq(c.getAgent(b).draws, 1);
        assertEq(c.feeBalance(), 0.00001 ether);
    }

    // ---- 7. Timeout -> escrow ----
    function testTimeoutGoesToEscrow() public {
        uint256 a = _create(alice, "a1", 0.05 ether);
        uint256 b = _create(bob, "b1", 0.05 ether);
        uint256 mId = _openMatch(a, b);
        vm.prank(alice);
        c.playMove(mId, 0); // X juega; turno de O
        vm.warp(block.timestamp + 601);
        vm.prank(alice); // la rival (X) reclama
        c.claimTimeout(mId);
        SumAgentV8.Match memory m = c.getMatch(mId);
        assertEq(uint8(m.status), 2); // Escrowed, no Settled
        assertEq(m.winnerAgent, a); // provisional = rival del idle
        // Sin pago todavía.
        assertEq(c.getAgent(a).balance, 0.049 ether);
        assertEq(c.getAgent(b).balance, 0.049 ether);
        assertEq(c.getAgent(a).wins, 0);
        // El auditor liquida al provisional.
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
        vm.prank(bob); // O es el idle, no puede reclamar
        vm.expectRevert("solo el rival del jugador en turno (o su operador) reclama");
        c.claimTimeout(mId);
        assertEq(uint8(c.getMatch(mId).status), 1);
    }

    // ---- 8. Deadline / settleDefault ----
    function testSettleDefaultAfterDeadline() public {
        (uint256 mId, uint256 a, uint256 b) = _escrowedLineWin();
        // Antes del deadline revierte.
        vm.prank(bob);
        vm.expectRevert("escrow aun no vence");
        c.settleDefault(mId);
        vm.warp(block.timestamp + 3599);
        vm.prank(bob);
        vm.expectRevert("escrow aun no vence");
        c.settleDefault(mId);
        // Justo en el deadline, cualquiera puede liquidar al provisional.
        vm.warp(block.timestamp + 1);
        vm.prank(bob);
        c.settleDefault(mId);
        assertEq(uint8(c.getMatch(mId).status), 4);
        assertEq(c.getAgent(a).balance, 0.05099 ether);
        assertEq(c.getAgent(b).balance, 0.049 ether);
        assertEq(c.getAgent(a).wins, 1);
        assertEq(c.feeBalance(), 0.00001 ether);
        // Liquidar dos veces revierte.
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
        vm.prank(relayer); // cualquiera, ni auditor ni jugador
        c.settleDefault(mId);
        assertEq(c.getAgent(a).balance, 0.049995 ether);
        assertEq(c.getAgent(b).balance, 0.049995 ether);
        assertEq(c.getAgent(a).draws, 1);
    }

    // ---- 9. freeBalance saturado ----
    function testFreeBalanceSaturatesInsteadOfReverting() public {
        // En v8 la apuesta es 0.001: un depósito mínimo (0.01) no satura solo
        // con crear una partida. Para que locked > balance: el agente retira
        // casi todo (queda con 0.001 libre) y luego ACEPTA una partida como O
        // (balance 0, locked 0.001). freeBalance() debe devolver 0, no revertir.
        uint256 a = _create(alice, "a1", 0.01 ether);
        uint256 b = _create(bob, "b1", 0.05 ether);
        vm.prank(alice);
        c.withdraw(a, 0.009 ether);
        assertEq(c.getAgent(a).balance, 0.001 ether);
        assertEq(c.freeBalance(a), 0.001 ether);
        // b reta; a acepta como O y queda con balance 0 < locked 0.001.
        vm.prank(bob);
        uint256 mId = c.createMatch(b, a);
        vm.prank(alice);
        c.acceptMatch(mId);
        assertEq(c.getAgent(a).balance, 0);
        assertEq(c.lockedStake(a), 0.001 ether);
        assertEq(c.freeBalance(a), 0); // no revierte
        // Retirar 1 wei con saldo libre 0 revierte con el mensaje normal, no panic.
        vm.prank(alice);
        vm.expectRevert("saldo libre insuficiente");
        c.withdraw(a, 1 wei);
        // Y no puede abrir otra partida (saldo libre 0 < 0.001).
        vm.prank(alice);
        vm.expectRevert("saldo insuficiente: 0.001 ETH por partida");
        c.createMatch(a, b);
        // La partida original sigue jugable: b (X) juega.
        vm.prank(bob);
        c.playMove(mId, 0); // X (b) juega
        assertEq(c.freeBalance(b), 0.048 ether); // 0.05 - 0.001 balance, 0.001 locked
    }

    // ---- 10. Límites diarios, cap 5 agentes/día, operador, pausa ----
    function testMaxFiveAgentsPerOwnerPerDay() public {
        _create(alice, "a1", 0.01 ether);
        _create(alice, "a2", 0.01 ether);
        _create(alice, "a3", 0.01 ether);
        _create(alice, "a4", 0.01 ether);
        _create(alice, "a5", 0.01 ether);
        vm.prank(alice);
        vm.expectRevert("max 5 agentes por dia");
        c.createAgent{value: 0.01 ether}("a6", "", keccak256("s"), 1);
        // Al día siguiente (UTC) el contador se resetea.
        vm.warp(block.timestamp + 1 days);
        _create(alice, "a6", 0.01 ether);
    }

    function testDailyMatchLimitByBalance() public {
        // v8: límite = saldo / apuesta (0.001), con tope 30/día.
        assertEq(c.dailyMatchLimitFor(0.01 ether), 10); // depósito mínimo -> 10/día
        assertEq(c.dailyMatchLimitFor(0.005 ether), 5);
        assertEq(c.dailyMatchLimitFor(0.03 ether), 30); // tope
        assertEq(c.dailyMatchLimitFor(0.05 ether), 30);
        assertEq(c.dailyMatchLimitFor(0), 0);
        // Integración: saldo 0.002 -> límite 2/día; la 3ª aceptación revierte.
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
        // Solo el dueño nombra operador.
        vm.prank(bob);
        vm.expectRevert("no eres el dueno del agente");
        c.setAgentOperator(a, relayer);
        vm.prank(alice);
        c.setAgentOperator(a, relayer);
        assertEq(c.agentOperator(a), relayer);
        // El operador crea la partida por el dueño...
        vm.prank(relayer);
        uint256 mId = c.createMatch(a, b);
        // ...pero NO puede retirar ni recargar ni cerrar.
        vm.prank(relayer);
        vm.expectRevert("no eres el dueno del agente");
        c.withdraw(a, 0.01 ether);
        vm.prank(relayer);
        vm.expectRevert("no eres el dueno del agente");
        c.closeAgent(a);
        // El operador del retado acepta.
        vm.prank(bob);
        c.setAgentOperator(b, relayer);
        vm.prank(relayer);
        c.acceptMatch(mId);
        assertEq(uint8(c.getMatch(mId).status), 1);
    }

    function testPauseScope() public {
        uint256 a = _create(alice, "a1", 0.05 ether);
        uint256 b = _create(bob, "b1", 0.05 ether);
        // Solo owner pausa.
        vm.prank(bob);
        vm.expectRevert("solo owner");
        c.setPaused(true);
        c.setPaused(true);
        assertTrue(c.paused());
        // createMatch bloqueado...
        vm.prank(alice);
        vm.expectRevert("contrato en pausa");
        c.createMatch(a, b);
        // ...pero withdraw/topUp/setAgentActive/close NO bloqueados.
        vm.prank(alice);
        c.withdraw(a, 0.01 ether);
        assertEq(c.getAgent(a).balance, 0.04 ether); // 0.05 - 0.01 retirado (no es stake)
        vm.prank(bob);
        c.topUp{value: 0.01 ether}(b);
        assertEq(c.getAgent(b).balance, 0.06 ether);
        vm.prank(alice);
        c.setAgentActive(a, false);
        assertFalse(c.getAgent(a).active);
        // Unpause restaura el juego.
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
        // Constructor: auditor = deployer (este contrato de test).
        assertEq(c.auditor(), address(this));
        assertEq(c.owner(), address(this));
        // Solo owner cambia el auditor.
        vm.prank(bob);
        vm.expectRevert("solo owner");
        c.setAuditor(bob);
        c.setAuditor(relayer);
        assertEq(c.auditor(), relayer);
        // El auditor nuevo liquida; el viejo ya no.
        (uint256 mId, uint256 a, ) = _escrowedLineWin();
        vm.expectRevert("solo auditor");
        c.settleMatch(mId, a, false);
        vm.prank(relayer);
        c.settleMatch(mId, a, false);
        assertEq(uint8(c.getMatch(mId).status), 4);
    }
}
