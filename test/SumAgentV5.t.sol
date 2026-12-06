// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import "../contracts/SumAgent.sol";

/// @notice Tests v5: el operador juega las partidas por el dueño, sin tocar fondos.
contract SumAgentV5Test is Test {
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

    function testOnlyOwnerSetsOperator() public {
        uint256 a = _create(alice, "a1", 0.05 ether);
        vm.prank(bob);
        vm.expectRevert("no eres el dueno del agente");
        c.setAgentOperator(a, relayer);
        vm.prank(alice);
        c.setAgentOperator(a, relayer);
        assertEq(c.agentOperator(a), relayer);
        // Revocar
        vm.prank(alice);
        c.setAgentOperator(a, address(0));
        assertEq(c.agentOperator(a), address(0));
    }

    function testOperatorPlaysFullMatch() public {
        uint256 a = _create(alice, "a1", 0.05 ether);
        uint256 b = _create(bob, "b1", 0.05 ether);
        vm.prank(alice);
        c.setAgentOperator(a, relayer);
        vm.prank(bob);
        c.setAgentOperator(b, relayer);

        // El relayer crea y acepta por ambos, sin que firmen los dueños
        vm.prank(relayer);
        uint256 mId = c.createMatch(a, b);
        vm.prank(relayer);
        c.acceptMatch(mId);

        // X gana: 0, O:1, X:4, O:2, X:8 — todo firmado por el relayer
        uint8[5] memory cells = [uint8(0), 1, 4, 2, 8];
        for (uint256 i = 0; i < 5; i++) {
            vm.prank(relayer);
            c.playMove(mId, cells[i]);
        }
        SumAgent.Match memory m = c.getMatch(mId);
        assertEq(uint8(m.status), uint8(SumAgent.MatchStatus.Finished));
        assertEq(m.winnerAgent, a);
        assertEq(c.getAgent(a).balance, 0.0597 ether); // 0.05 - 0.01 + 0.0197
        assertEq(c.getAgent(b).balance, 0.04 ether);
    }

    function testOperatorCannotWithdraw() public {
        uint256 a = _create(alice, "a1", 0.05 ether);
        vm.prank(alice);
        c.setAgentOperator(a, relayer);
        vm.prank(relayer);
        vm.expectRevert("no eres el dueno del agente");
        c.withdraw(a, 0.01 ether);
        vm.prank(relayer);
        vm.expectRevert("no eres el dueno del agente");
        c.closeAgent(a);
    }

    function testStrangerCannotPlay() public {
        uint256 a = _create(alice, "a1", 0.05 ether);
        uint256 b = _create(bob, "b1", 0.05 ether);
        vm.prank(alice);
        c.setAgentOperator(a, relayer);
        vm.prank(bob);
        c.setAgentOperator(b, relayer);
        vm.prank(relayer);
        uint256 mId = c.createMatch(a, b);
        vm.prank(relayer);
        c.acceptMatch(mId);
        address stranger = address(0x57A6E5);
        vm.prank(stranger);
        vm.expectRevert("no es tu turno / no eres ese agente ni su operador");
        c.playMove(mId, 0);
    }

    function testRevokedOperatorCannotPlay() public {
        uint256 a = _create(alice, "a1", 0.05 ether);
        uint256 b = _create(bob, "b1", 0.05 ether);
        vm.prank(alice);
        c.setAgentOperator(a, relayer);
        vm.prank(bob);
        c.setAgentOperator(b, relayer);
        vm.prank(relayer);
        uint256 mId = c.createMatch(a, b);
        vm.prank(relayer);
        c.acceptMatch(mId);
        vm.prank(alice);
        c.setAgentOperator(a, address(0));
        vm.prank(relayer);
        vm.expectRevert("no es tu turno / no eres ese agente ni su operador");
        c.playMove(mId, 0);
    }
}
