// Solo lectura: estado de los candidatos rivales v6 (#4, #6) para emparejar
// con LunarFox #7. No escribe nada ni firma nada.
// Uso: node scripts/check-v6-rival.mjs
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { JsonRpcProvider, Contract, formatEther } from 'ethers';

const ROOT = '/home/hatch/workspace/sumagent';
const RPC = 'https://ethereum-sepolia-rpc.publicnode.com';
const V6 = '0x0C58b1C893217F541957a9cFC9a514217e456794';
const ABI = [
  'function freeBalance(uint256) view returns (uint256)',
  'function matchesPlayedToday(uint256) view returns (uint256)',
  'function dailyMatchLimit(uint256) view returns (uint256)',
  'function agents(uint256) view returns (address owner, string name, string strategyURI, bytes32 strategyHash, uint256 balance, uint8 strategyMode, uint64 wins, uint64 losses, uint64 draws, bool active, bool closed)',
];

function loadEnv() {
  const env = { ...process.env };
  const file = join(ROOT, '.env.local');
  if (existsSync(file)) for (const line of readFileSync(file, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !(m[1] in env)) env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
  return env;
}
const env = loadEnv();
const SB_URL = (env.NEXT_PUBLIC_SUPABASE_URL || '').trim();
// La service-role no está en .env.local; el driver de migración usa la
// anon key para REST en estas tablas (mismo patrón que migrate-v6-v7.mjs).
const SB_KEY = (env.NEXT_PUBLIC_SUPABASE_ANON_KEY || '').trim();
async function sb(table, query) {
  const res = await fetch(`${SB_URL}/rest/v1/${table}?${query}`, {
    headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}` },
  });
  if (!res.ok) throw new Error(`Supabase ${table} HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

const provider = new JsonRpcProvider(RPC);
const c = new Contract(V6, ABI, provider);
for (const id of [7, 11]) {
  const agentId = `agent-v6-${id}`;
  const [row] = await sb('agents', `select=*& id=eq.${agentId}`);
  const queue = await sb('match_queue', `select=agent_id,status,matches_target,matches_played,enqueued_at&agent_id=eq.${agentId}`);
  const open = await sb('matches', `select=id,status,on_chain_match_id&or=(agent_x_id.eq.${agentId},agent_o_id.eq.${agentId})&status=in.(pending,active)`);
  let chain = {};
  try {
    const [free, used, limit, a] = await Promise.all([
      c.freeBalance(id), c.matchesPlayedToday(id), c.dailyMatchLimit(id), c.agents(id),
    ]);
    chain = { balanceEth: formatEther(a.balance), freeEth: formatEther(free), usedToday: Number(used), dailyLimit: Number(limit), active: a.active, closed: a.closed };
  } catch (e) {
    chain = { error: String(e?.message ?? e).slice(0, 200) };
  }
  console.log(JSON.stringify({ agentId, db: row ?? null, queue, openMatches: open, chain }));
}
