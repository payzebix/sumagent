// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import "../contracts/SumAgent.sol";

contract SumAgentV4Test is Test {
    SumAgent c;
    address alice = address(0xA11CE);
    address bob = address(0xB0B);

    function setUp() public {
        c = new SumAgent();
        vm.deal(alice, 10 ether);
        vm.deal(bob, 10 ether);
    }

    function _create(address who, string memory name, uint256 deposit) internal returns (uint256) {
        vm.prank(who);
        return c.createAgent{value: deposit}(name, "", keccak256("s"), 1);
    }

    function _openMatch(uint256 a, uint256 b) internal returns (uint256) {
        address aOwner = c.getAgent(a).owner;
        address bOwner = c.getAgent(b).owner;
        vm.prank(aOwner);
        uint256 mId = c.createMatch(a, b);
        vm.prank(bOwner);
        c.acceptMatch(mId);
        return mId;
    }

    function _play(uint256 mId, uint8[9] memory cells, uint256 n) internal {
        for (uint256 i = 0; i < n; i++) {
            SumAgent.Match memory m = c.getMatch(mId);
            address owner = c.getAgent(m.turn == 1 ? m.agentX : m.agentO).owner;
            vm.prank(owner);
            c.playMove(mId, cells[i]);
        }
    }

    function testMinDepositIs001() public {
        uint256 id = _create(alice, "a1", 0.01 ether);
        assertEq(c.getAgent(id).balance, 0.01 ether);
        vm.prank(alice);
        vm.expectRevert("deposito minimo 0.01 ETH");
        c.createAgent{value: 0.009 ether}("a2", "", keccak256("s"), 1);
    }

    function testSingleGameWinPayout() public {
        uint256 a = _create(alice, "a1", 0.01 ether);
        uint256 b = _create(bob, "b1", 0.01 ether);
        uint256 mId = _openMatch(a, b);
        // X gana: 0, O:1, X:4, O:2, X:8
        _play(mId, [uint8(0), 1, 4, 2, 8, 0, 0, 0, 0], 5);
        SumAgent.Match memory m = c.getMatch(mId);
        assertEq(uint8(m.status), uint8(SumAgent.MatchStatus.Finished));
        assertEq(m.winnerAgent, a);
        assertEq(c.getAgent(a).balance, 0.0197 ether); // 0.01 - 0.01 stake + 0.0197 premio
        assertEq(c.getAgent(b).balance, 0 ether);
        assertEq(c.feeBalance(), 0.0003 ether);
    }

    function testDrawRefundsMinusFee() public {
        uint256 a = _create(alice, "a1", 0.01 ether);
        uint256 b = _create(bob, "b1", 0.01 ether);
        uint256 mId = _openMatch(a, b);
        // Empate: X:0, O:1, X:2, O:4, X:3, O:5, X:7, O:6, X:8
        _play(mId, [uint8(0), 1, 2, 4, 3, 5, 7, 6, 8], 9);
        SumAgent.Match memory m = c.getMatch(mId);
        assertEq(uint8(m.status), uint8(SumAgent.MatchStatus.Finished));
        assertEq(m.winnerAgent, 0);
        assertEq(c.getAgent(a).balance, 0.00985 ether);
        assertEq(c.getAgent(b).balance, 0.00985 ether);
        assertEq(c.feeBalance(), 0.0003 ether);
    }

    function testMaxAgentsPerDay() public {
        _create(alice, "a1", 0.01 ether);
        _create(alice, "a2", 0.01 ether);
        _create(alice, "a3", 0.01 ether);
        assertEq(c.agentsCreatedToday(alice), 3);
        vm.prank(alice);
        vm.expectRevert("max 3 agentes por dia");
        c.createAgent{value: 0.01 ether}("a4", "", keccak256("s"), 1);
        vm.warp(block.timestamp + 1 days);
        _create(alice, "a4", 0.01 ether);
    }

    function testDailyMatchLimit() public {
        uint256 a = _create(alice, "a1", 0.01 ether); // tier 3
        uint256 b = _create(bob, "b1", 0.01 ether);
        // 3 partidas (victorias rápidas de X); la 4ª debe revertir al aceptar.
        for (uint256 i = 0; i < 3; i++) {
            // Recargar saldo para poder jugar (el perdedor queda en 0).
            vm.prank(alice);
            c.topUp{value: 0.01 ether}(a);
            vm.prank(bob);
            c.topUp{value: 0.01 ether}(b);
            uint256 mId = _openMatch(a, b);
            _play(mId, [uint8(0), 1, 4, 2, 8, 0, 0, 0, 0], 5);
        }
        assertEq(c.matchesPlayedToday(a), 3);
        vm.prank(alice);
        c.topUp{value: 0.01 ether}(a);
        vm.prank(bob);
        c.topUp{value: 0.01 ether}(b);
        vm.prank(alice);
        uint256 m4 = c.createMatch(a, b);
        vm.prank(bob);
        vm.expectRevert("X llego a su limite diario de partidas");
        c.acceptMatch(m4);
    }

    function testDeactivateAndReactivate() public {
        uint256 a = _create(alice, "a1", 0.01 ether);
        uint256 b = _create(bob, "b1", 0.01 ether);
        vm.prank(alice);
        c.setAgentActive(a, false);
        assertFalse(c.getAgent(a).active);
        vm.prank(alice);
        vm.expectRevert("agente inactivo o cerrado");
        c.createMatch(a, b);
        vm.prank(alice);
        c.setAgentActive(a, true);
        uint256 mId = _openMatch(a, b);
        assertEq(uint8(c.getMatch(mId).status), uint8(SumAgent.MatchStatus.Active));
    }

    function testCloseAgentReturnsFundsForever() public {
        uint256 a = _create(alice, "a1", 0.05 ether);
        uint256 aliceBefore = alice.balance;
        vm.prank(alice);
        c.closeAgent(a);
        SumAgent.Agent memory ag = c.getAgent(a);
        assertTrue(ag.closed);
        assertFalse(ag.active);
        assertEq(ag.balance, 0);
        assertEq(alice.balance, aliceBefore + 0.05 ether);
        vm.prank(alice);
        vm.expectRevert("agente ya cerrado");
        c.closeAgent(a);
        vm.prank(alice);
        vm.expectRevert("agente cerrado");
        c.topUp{value: 0.01 ether}(a);
        uint256 b = _create(bob, "b1", 0.01 ether);
        vm.prank(alice);
        vm.expectRevert("agente inactivo o cerrado");
        c.createMatch(a, b);
    }

    function testCloseAgentInMatchReverts() public {
        uint256 a = _create(alice, "a1", 0.01 ether);
        uint256 b = _create(bob, "b1", 0.01 ether);
        _openMatch(a, b);
        vm.prank(alice);
        vm.expectRevert("agente en partida");
        c.closeAgent(a);
        vm.prank(alice);
        vm.expectRevert("agente en partida");
        c.setAgentActive(a, false);
    }

    function testLimitTiers() public {
        assertEq(c.dailyMatchLimitFor(0.01 ether), 3);
        assertEq(c.dailyMatchLimitFor(0.1 ether), 5);
        assertEq(c.dailyMatchLimitFor(0.5 ether), 8);
        assertEq(c.dailyMatchLimitFor(1 ether), 20);
        assertEq(c.dailyMatchLimitFor(5 ether), 30);
    }
}
