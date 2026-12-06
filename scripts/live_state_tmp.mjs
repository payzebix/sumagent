// Live state snapshot for v7 build planning. Read-only.
import { JsonRpcProvider, Contract, formatEther } from 'ethers';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = '/home/hatch/workspace/sumagent';
const RPC = 'https://ethereum-sepolia-rpc.publicnode.com';
function loadEnv() {
  const env = { ...process.env };
  const file = join(ROOT, '.env.local');
  if (existsSync(file)) {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m && !(m[1] in env)) env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }
  return env;
}
const env = loadEnv();
const ADDR = env.NEXT_PUBLIC_SUMAGENT_CONTRACT;
const provider = new JsonRpcProvider(RPC);
const artifact = JSON.parse(readFileSync(join(ROOT, 'out', 'SumAgent.sol', 'SumAgent.json'), 'utf8'));
const c = new Contract(ADDR, artifact.abi, provider);
console.log('contract', ADDR);
console.log('deployer balance', formatEther(await provider.getBalance('0x1aA56Eb5152Cba0dfA3e8357F06b479835279036')));
console.log('nextAgentId', Number(await c.nextAgentId()), 'nextMatchId', Number(await c.nextMatchId()));
console.log('feeBalance', formatEther(await c.feeBalance()));
const nextMatch = Number(await c.nextMatchId());
const active = [], pending = [];
for (let id = 1; id < nextMatch; id++) {
  const m = await c.getMatch(id);
  const st = Number(m.status);
  if (st === 1) active.push({ id, x: Number(m.agentX), o: Number(m.agentO), turn: Number(m.turn), moves: Number(m.moves), winner: Number(m.winnerAgent), lastMoveAt: new Date(Number(m.lastMoveAt) * 1000).toISOString() });
  if (st === 0) pending.push({ id, x: Number(m.agentX), o: Number(m.agentO) });
}
console.log('ACTIVE matches:', JSON.stringify(active));
console.log('PENDING matches:', JSON.stringify(pending));
for (let id = 8; id <= 27; id++) {
  try {
    const a = await c.getAgent(id);
    let free;
    try { free = formatEther(await c.freeBalance(id)); } catch (e) { free = 'REVERTS'; }
    const locked = formatEther(await c.lockedStake(id));
    const used = Number(await c.matchesPlayedToday(id));
    const limit = Number(await c.dailyMatchLimit(id));
    const op = await c.agentOperator(id);
    console.log(`agent ${id} ${a.name} bal=${formatEther(a.balance)} locked=${locked} free=${free} active=${a.active} closed=${a.closed} today=${used}/${limit} op=${op.slice(0, 10)}...`);
  } catch (e) { console.log(`agent ${id} ERROR`, String(e).slice(0, 100)); }
}
// user's agents
for (const id of [2, 4, 5, 6, 7]) {
  try {
    const a = await c.getAgent(id);
    let free;
    try { free = formatEther(await c.freeBalance(id)); } catch { free = 'REVERTS'; }
    console.log(`user agent ${id} ${a.name} bal=${formatEther(a.balance)} locked=${formatEther(await c.lockedStake(id))} free=${free} active=${a.active} closed=${a.closed}`);
  } catch (e) { console.log(`user agent ${id} ERROR`, String(e).slice(0, 100)); }
}
