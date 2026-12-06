// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import "../contracts/SumAgentV7.sol";

/// @notice Tests v7: escrow + auditoría post-partida, fee 0.5%, freeBalance saturado.
///  - _finish ya NO paga: la partida queda Escrowed (2) con ganador provisional
///    y deadline +1h; los contadores solo se actualizan en la liquidación.
///  - settleMatch: solo auditor. settleDefault: cualquiera tras el deadline.
///  - Status enum v7: Pending=0, Active=1, Escrowed=2, Cancelled=3, Settled=4.
contract SumAgentV7Test is Test {
    SumAgentV7 c;
    address alice = address(0xA11CE);
    address bob = address(0xB0B);
    address relayer = address(0xFE1A7E5);

    function setUp() public {
        c = new SumAgentV7(); // owner + auditor = este contrato de test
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
        assertEq(c.getAgent(a).balance, 0.0599 ether); // 0.05 - 0.01 + 0.0199
        assertEq(c.getAgent(b).balance, 0.04 ether); // 0.05 - 0.01, pierde el stake
        assertEq(c.feeBalance(), 0.0001 ether);
        assertEq(c.FEE_BPS(), 50);
    }

    // ---- 2. Escrow hold ----
    function testEscrowHoldAfterLineWin() public {
        (uint256 mId, uint256 a, uint256 b) = _escrowedLineWin();
        SumAgentV7.Match memory m = c.getMatch(mId);
        assertEq(uint8(m.status), uint8(SumAgentV7.MatchStatus.Escrowed));
        assertEq(uint8(m.status), 2);
        assertEq(m.winnerAgent, a); // ganador PROVISIONAL
        assertEq(m.escrowDeadline, block.timestamp + 1 hours);
        // Sin pago todavía: saldos intactos y stake bloqueado.
        assertEq(c.getAgent(a).balance, 0.04 ether);
        assertEq(c.getAgent(b).balance, 0.04 ether);
        assertEq(c.lockedStake(a), 0.01 ether);
        assertEq(c.lockedStake(b), 0.01 ether);
        assertEq(c.feeBalance(), 0);
        // Contadores NO se tocan en _finish.
        assertEq(c.getAgent(a).wins, 0);
        assertEq(c.getAgent(b).losses, 0);
    }

    // ---- 3. Settle por auditor ----
    function testSettleByAuditorPaysWinner() public {
        (uint256 mId, uint256 a, uint256 b) = _escrowedLineWin();
        c.settleMatch(mId, a, false);
        SumAgentV7.Match memory m = c.getMatch(mId);
        assertEq(uint8(m.status), uint8(SumAgentV7.MatchStatus.Settled));
        assertEq(uint8(m.status), 4);
        assertEq(c.getAgent(a).balance, 0.0599 ether);
        assertEq(c.getAgent(b).balance, 0.04 ether);
        assertEq(c.lockedStake(a), 0);
        assertEq(c.lockedStake(b), 0);
        assertEq(c.getAgent(a).wins, 1);
        assertEq(c.getAgent(b).losses, 1);
        assertEq(c.feeBalance(), 0.0001 ether);
    }

    /// El auditor puede ANULAR el resultado provisional: si X violó su
    /// estrategia, gana O aunque X hizo la línea.
    function testAuditorCanOverturnProvisionalWinner() public {
        (uint256 mId, uint256 a, uint256 b) = _escrowedLineWin();
        c.settleMatch(mId, b, false);
        assertEq(c.getAgent(b).balance, 0.0599 ether);
        assertEq(c.getAgent(a).balance, 0.04 ether);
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
        assertEq(c.getAgent(a).balance, 0.04 ether);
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
        assertEq(c.feeBalance(), 0.02 ether); // bote entero al fee
        assertEq(c.getAgent(a).balance, 0.04 ether); // nadie gana nada
        assertEq(c.getAgent(b).balance, 0.04 ether);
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
        assertEq(c.getAgent(a).balance, 0.04995 ether); // 0.04 + 0.00995
        assertEq(c.getAgent(b).balance, 0.04995 ether);
        assertEq(c.getAgent(a).draws, 1);
        assertEq(c.getAgent(b).draws, 1);
        assertEq(c.feeBalance(), 0.0001 ether);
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
        SumAgentV7.Match memory m = c.getMatch(mId);
        assertEq(uint8(m.status), 2); // Escrowed, no Settled
        assertEq(m.winnerAgent, a); // provisional = rival del idle
        // Sin pago todavía.
        assertEq(c.getAgent(a).balance, 0.04 ether);
        assertEq(c.getAgent(b).balance, 0.04 ether);
        assertEq(c.getAgent(a).wins, 0);
        // El auditor liquida al provisional.
        c.settleMatch(mId, a, false);
        assertEq(c.getAgent(a).balance, 0.0599 ether);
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
        assertEq(c.getAgent(a).balance, 0.0599 ether);
        assertEq(c.getAgent(b).balance, 0.04 ether);
        assertEq(c.getAgent(a).wins, 1);
        assertEq(c.feeBalance(), 0.0001 ether);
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
        assertEq(c.getAgent(a).balance, 0.04995 ether);
        assertEq(c.getAgent(b).balance, 0.04995 ether);
        assertEq(c.getAgent(a).draws, 1);
    }

    // ---- 9. freeBalance saturado ----
    function testFreeBalanceSaturatesInsteadOfReverting() public {
        // Agente con depósito mínimo: crea partida -> balance 0, locked 0.01.
        // En v6, freeBalance() revertía con panic (0 - 0.01); en v7 devuelve 0.
        uint256 a = _create(alice, "a1", 0.01 ether);
        uint256 b = _create(bob, "b1", 0.05 ether);
        vm.prank(alice);
        uint256 mId = c.createMatch(a, b);
        assertEq(c.getAgent(a).balance, 0);
        assertEq(c.lockedStake(a), 0.01 ether);
        assertEq(c.freeBalance(a), 0); // no revierte
        // Retirar 1 wei con saldo libre 0 revierte con el mensaje normal, no panic.
        vm.prank(alice);
        vm.expectRevert("saldo libre insuficiente");
        c.withdraw(a, 1 wei);
        // Y no puede abrir otra partida (saldo libre 0 < 0.01).
        vm.prank(alice);
        vm.expectRevert("saldo insuficiente: 0.01 ETH por partida");
        c.createMatch(a, b);
        // La partida original sigue jugable: el oponente acepta y se juega.
        vm.prank(bob);
        c.acceptMatch(mId);
        assertEq(c.freeBalance(b), 0.03 ether); // 0.05 - 0.01 balance, 0.01 locked
    }

    // ---- 10. Límites diarios, cap 3 agentes/día, operador, pausa ----
    function testMaxThreeAgentsPerOwnerPerDay() public {
        _create(alice, "a1", 0.01 ether);
        _create(alice, "a2", 0.01 ether);
        _create(alice, "a3", 0.01 ether);
        vm.prank(alice);
        vm.expectRevert("max 3 agentes por dia");
        c.createAgent{value: 0.01 ether}("a4", "", keccak256("s"), 1);
        // Al día siguiente (UTC) el contador se resetea.
        vm.warp(block.timestamp + 1 days);
        _create(alice, "a4", 0.01 ether);
    }

    function testDailyMatchLimitByBalance() public {
        // 0.09 ETH: sigue <0.1 -> límite 3/día, pero con saldo libre
        // suficiente para abrir la 4ª partida (el límite se cobra al aceptar).
        uint256 a = _create(alice, "a1", 0.09 ether); // <0.1 ETH -> 3/día
        uint256 b = _create(bob, "b1", 0.09 ether);
        assertEq(c.dailyMatchLimit(a), 3);
        for (uint256 i = 0; i < 3; i++) {
            vm.prank(alice);
            uint256 mId = c.createMatch(a, b);
            vm.prank(bob);
            c.acceptMatch(mId);
        }
        assertEq(c.matchesPlayedToday(a), 3);
        vm.prank(alice);
        uint256 m4 = c.createMatch(a, b);
        vm.prank(bob);
        vm.expectRevert("X llego a su limite diario de partidas");
        c.acceptMatch(m4);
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
        assertEq(c.getAgent(a).balance, 0.04 ether);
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
