// One-off check for job sumagent-requeue-lunarfox-20261117.
// Read-only: on-chain eligibility for LunarFox (v6 #7) + match_queue rows.
// NEVER prints secrets; only key presence.
import { JsonRpcProvider, Contract, formatEther } from 'ethers';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const RPC = 'https://ethereum-sepolia-rpc.publicnode.com';
const V6 = '0x0C58b1C893217F541957a9cFC9a514217e456794';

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
const SUPABASE_URL = (env.NEXT_PUBLIC_SUPABASE_URL || '').trim();
const SUPABASE_ANON = (env.NEXT_PUBLIC_SUPABASE_ANON_KEY || '').trim();
const HAS_SERVICE_KEY = Boolean((env.SUPABASE_SERVICE_ROLE_KEY || '').trim());

const provider = new JsonRpcProvider(RPC);
const artifact = JSON.parse(readFileSync(join(ROOT, 'out', 'SumAgent.sol', 'SumAgent.json'), 'utf8'));
const contract = new Contract(V6, artifact.abi, provider);

async function sbSelect(table, query) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${table}?${query}`, {
    headers: { apikey: SUPABASE_ANON, Authorization: `Bearer ${SUPABASE_ANON}` },
  });
  if (!res.ok) throw new Error(`Supabase ${table} HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

const out = { utcNow: new Date().toISOString(), serviceRoleKeyPresent: HAS_SERVICE_KEY };

// 1) On-chain eligibility (v6 contract, agent #7)
try {
  const free = await contract.freeBalance(7);
  const used = await contract.matchesPlayedToday(7);
  const limit = await contract.dailyMatchLimit(7);
  out.onChain = {
    freeBalanceEth: Number(formatEther(free)),
    matchesPlayedToday: Number(used),
    dailyMatchLimit: Number(limit),
    eligible: Number(formatEther(free)) >= 0.01 && Number(used) < Number(limit),
  };
} catch (e) {
  out.onChain = { error: String(e).slice(0, 300) };
}

// Agent raw state for context (balance / locked stake / inMatch)
try {
  const agent = await contract.getAgent(7);
  out.agent = {
    balanceEth: Number(formatEther(agent.balance ?? agent[0] ?? 0n)),
    lockedStakeEth: Number(formatEther(agent.lockedStake ?? agent[1] ?? 0n)),
    closed: Boolean(agent.closed ?? agent[2] ?? false),
  };
} catch (e) {
  out.agent = { error: String(e).slice(0, 200) };
}

// 2) match_queue rows (read-only, anon key)
try {
  const rows = await sbSelect(
    'match_queue',
    'select=agent_id,status,matches_target,matches_played,enqueued_at&agent_id=in.(agent-v6-7,agent-v6-11)',
  );
  out.queueRows = rows;
} catch (e) {
  out.queueRows = { error: String(e).slice(0, 300) };
}

console.log(JSON.stringify(out, null, 2));
