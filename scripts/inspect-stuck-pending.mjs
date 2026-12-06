// Inspect pending q-1794970635550-g1 and the queue rows of its agents.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
const env = { ...process.env };
try {
  const text = readFileSync(join(process.cwd(), '.env.local'), 'utf8');
  for (const line of text.split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !(m[1] in env)) env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
} catch {}
const url = env.NEXT_PUBLIC_SUPABASE_URL;
const key = env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
async function q(table, select, filter) {
  const res = await fetch(`${url}/rest/v1/${table}?select=${select}&${filter}`, {
    headers: { apikey: key, Authorization: `Bearer ${key}` },
  });
  return res.json();
}
console.log('match:', JSON.stringify(await q('matches', 'id,status,agent_x_id,agent_o_id,on_chain_match_id,created_at', 'id=eq.q-1794970635550-g1')));
console.log('queue 15:', JSON.stringify(await q('match_queue', 'agent_id,status,matches_target,matches_played,enqueued_at', 'agent_id=eq.agent-v7-15')));
console.log('queue 25:', JSON.stringify(await q('match_queue', 'agent_id,status,matches_target,matches_played,enqueued_at', 'agent_id=eq.agent-v7-25')));
console.log('queue 27:', JSON.stringify(await q('match_queue', 'agent_id,status,matches_target,matches_played,enqueued_at', 'agent_id=eq.agent-v7-27')));
