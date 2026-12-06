// Encola un rival v6 para LunarFox escribiendo la fila de match_queue
// directo en Supabase (mismo patrón que el runonce de LunarFox y que
// migrate-v6-v7.mjs: REST con la anon key de .env.local).
// Uso: node scripts/enqueue-v6-rival.mjs [agentId] [target]
// No firma nada en cadena.
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = '/home/hatch/workspace/sumagent';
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
const SB_KEY = (env.NEXT_PUBLIC_SUPABASE_ANON_KEY || '').trim();
const agentId = process.argv[2] || 'agent-v6-11';
const target = Number(process.argv[3] || 3);

async function sb(method, table, query, body) {
  const res = await fetch(`${SB_URL}/rest/v1/${table}?${query}`, {
    method,
    headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, 'Content-Type': 'application/json', Prefer: 'return=representation' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Supabase ${method} ${table} HTTP ${res.status}: ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}

const rows = await sb('GET', 'match_queue', `select=agent_id,status,matches_target,matches_played,enqueued_at&agent_id=eq.${agentId}`);
const row = rows[0];
if (!row) throw new Error(`no hay fila match_queue para ${agentId}`);
if (row.status === 'waiting' || row.status === 'matched') {
  console.log(`ya en cola: ${agentId} status=${row.status} target=${row.matches_target} played=${row.matches_played}`);
  process.exit(0);
}
const now = new Date().toISOString();
const updated = await sb('PATCH', 'match_queue', `agent_id=eq.${agentId}`, { status: 'waiting', matches_target: target, matches_played: 0, enqueued_at: now });
console.log(`encolado: ${JSON.stringify(updated[0])}`);
