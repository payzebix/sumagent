import { JsonRpcProvider, Contract, formatEther } from 'ethers';
import { readFileSync } from 'node:fs';
const provider = new JsonRpcProvider('https://ethereum-sepolia-rpc.publicnode.com');
const artifact = JSON.parse(readFileSync('out/SumAgent.sol/SumAgent.json', 'utf8'));
const c = new Contract('0x0C58b1C893217F541957a9cFC9a514217e456794', artifact.abi, provider);
const a = await c.getAgent(7);
console.log(JSON.stringify({ name: a.name, balanceEth: Number(formatEther(a.balance)), wins: Number(a.wins), losses: Number(a.losses), draws: Number(a.draws), active: a.active, closed: a.closed }, null, 2));
const m = await c.getMatch(17);
console.log(JSON.stringify({ match17: { agentX: Number(m.agentX), agentO: Number(m.agentO), status: Number(m.status), winnerAgent: Number(m.winnerAgent), moves: Number(m.moves), lastMoveAt: Number(m.lastMoveAt) } }, null, 2));
