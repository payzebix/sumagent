// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import "../contracts/SumAgent.sol";

/// @notice Tests v6: claimTimeout corregido (C-01) + pausa de emergencia (C-03).
///  - El ganador del timeout es el RIVAL del jugador en turno (el que espera),
///    y solo ese rival (o su operador) puede reclamar.
///  - La pausa bloquea createMatch/acceptMatch/playMove/claimTimeout y NUNCA
///    bloquea withdraw/closeAgent/topUp/setAgentActive/setAgentOperator.
contract SumAgentV6Test is Test {
    SumAgent c;
    address alice = address(0xA11CE);
    address bob = address(0xB0B);
    address relayer = address(0xFE1A7E5);

    function setUp() public {
        c = new SumAgent();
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

    /// @notice X juega la primera jugada y O se queda quieto 10 min.
    /// Devuelve (matchId, agentX, agentO) con turn = O.
    function _stalledMatch() internal returns (uint256 mId, uint256 a, uint256 b) {
        a = _create(alice, "a1", 0.05 ether);
        b = _create(bob, "b1", 0.05 ether);
        mId = _openMatch(a, b);
        vm.prank(alice);
        c.playMove(mId, 0); // X juega; ahora es turno de O
        vm.warp(block.timestamp + 601); // O lleva >10 min sin jugar
    }

    /// (a) La víctima (X, que espera) reclama el timeout y gana 0.0197 ETH.
    function testTimeoutVictimClaimsAndWins() public {
        (uint256 mId, uint256 a, uint256 b) = _stalledMatch();
        vm.prank(alice);
        c.claimTimeout(mId);
        SumAgent.Match memory m = c.getMatch(mId);
        assertEq(uint8(m.status), uint8(SumAgent.MatchStatus.Finished));
        assertEq(m.winnerAgent, a);
        assertEq(c.getAgent(a).balance, 0.0597 ether); // 0.05 - 0.01 + 0.0197
        assertEq(c.getAgent(b).balance, 0.04 ether); // 0.05 - 0.01, pierde el stake
        assertEq(c.getAgent(a).wins, 1);
        assertEq(c.getAgent(b).losses, 1);
        assertEq(c.feeBalance(), 0.0003 ether);
    }

    /// (b) El jugador que no mueve (O, en turno) NO puede reclamar.
    function testIdlePlayerCannotClaimTimeout() public {
        (uint256 mId, , ) = _stalledMatch();
        vm.prank(bob);
        vm.expectRevert("solo el rival del jugador en turno (o su operador) reclama");
        c.claimTimeout(mId);
        // La partida sigue activa: nadie cobró.
        assertEq(uint8(c.getMatch(mId).status), uint8(SumAgent.MatchStatus.Active));
    }

    /// (c) El operador puede reclamar el timeout por la víctima.
    function testOperatorClaimsTimeoutForVictim() public {
        (uint256 mId, uint256 a, ) = _stalledMatch();
        vm.prank(alice);
        c.setAgentOperator(a, relayer);
        vm.prank(relayer);
        c.claimTimeout(mId);
        assertEq(c.getMatch(mId).winnerAgent, a);
        assertEq(c.getAgent(a).balance, 0.0597 ether);
    }

    /// (d) Reclamar antes de 10 min revierte; justo a los 600 s ya funciona.
    function testClaimTimeoutBefore10MinReverts() public {
        uint256 a = _create(alice, "a1", 0.05 ether);
        uint256 b = _create(bob, "b1", 0.05 ether);
        uint256 mId = _openMatch(a, b);
        vm.prank(alice);
        c.playMove(mId, 0);
        vm.warp(block.timestamp + 599);
        vm.prank(alice);
        vm.expectRevert("aun no hay timeout");
        c.claimTimeout(mId);
        vm.warp(block.timestamp + 1); // 600 s exactos desde la última jugada
        vm.prank(alice);
        c.claimTimeout(mId);
        assertEq(c.getMatch(mId).winnerAgent, a);
    }

    /// (e) La pausa bloquea createMatch/acceptMatch/playMove/claimTimeout
    /// y el unpause lo restaura todo.
    function testPauseBlocksGameplayAndUnpauseRestores() public {
        uint256 a = _create(alice, "a1", 0.05 ether);
        uint256 b = _create(bob, "b1", 0.05 ether);

        // createMatch bloqueado
        c.setPaused(true);
        assertTrue(c.paused());
        vm.prank(alice);
        vm.expectRevert("contrato en pausa");
        c.createMatch(a, b);

        // acceptMatch bloqueado
        c.setPaused(false);
        vm.prank(alice);
        uint256 mId = c.createMatch(a, b);
        c.setPaused(true);
        vm.prank(bob);
        vm.expectRevert("contrato en pausa");
        c.acceptMatch(mId);

        // playMove bloqueado
        c.setPaused(false);
        vm.prank(bob);
        c.acceptMatch(mId);
        c.setPaused(true);
        vm.prank(alice);
        vm.expectRevert("contrato en pausa");
        c.playMove(mId, 0);

        // claimTimeout bloqueado
        c.setPaused(false);
        vm.prank(alice);
        c.playMove(mId, 0);
        vm.warp(block.timestamp + 601);
        c.setPaused(true);
        vm.prank(alice);
        vm.expectRevert("contrato en pausa");
        c.claimTimeout(mId);

        // Unpause: todo vuelve a funcionar
        c.setPaused(false);
        assertFalse(c.paused());
        vm.prank(alice);
        c.claimTimeout(mId);
        assertEq(c.getMatch(mId).winnerAgent, a);
        vm.prank(alice);
        uint256 m2 = c.createMatch(a, b);
        vm.prank(bob);
        c.acceptMatch(m2);
        vm.prank(alice);
        c.playMove(m2, 4);
        assertEq(c.getMatch(m2).moves, 1);
    }

    /// (f) La pausa NO bloquea withdraw ni closeAgent (ni topUp ni apagar).
    function testPauseDoesNotBlockWithdrawOrClose() public {
        uint256 a = _create(alice, "a1", 0.05 ether);
        uint256 b = _create(bob, "b1", 0.05 ether);
        c.setPaused(true);

        uint256 aliceBefore = alice.balance;
        vm.prank(alice);
        c.withdraw(a, 0.01 ether);
        assertEq(c.getAgent(a).balance, 0.04 ether);
        assertEq(alice.balance, aliceBefore + 0.01 ether);

        vm.prank(bob);
        c.topUp{value: 0.01 ether}(b);
        assertEq(c.getAgent(b).balance, 0.06 ether);

        vm.prank(alice);
        c.setAgentActive(a, false);
        assertFalse(c.getAgent(a).active);

        uint256 bobBefore = bob.balance;
        vm.prank(bob);
        c.closeAgent(b);
        assertTrue(c.getAgent(b).closed);
        assertEq(c.getAgent(b).balance, 0);
        assertEq(bob.balance, bobBefore + 0.06 ether);
    }

    function testOnlyOwnerCanPause() public {
        vm.prank(bob);
        vm.expectRevert("solo owner");
        c.setPaused(true);
        c.setPaused(true);
        assertTrue(c.paused());
        c.setPaused(false);
        assertFalse(c.paused());
    }
}
