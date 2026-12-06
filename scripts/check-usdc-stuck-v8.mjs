// Cuenta partidas v8 terminadas por USDC que quedaron Active en cadena
// con la BD en 'finished' (el bug del `if (isV7)` en /api/matches:
// para v8 el fin por USDC marcaba 'finished' directo en BD sin pasar
// por 'usdc_finished', así que el reclamador nunca las ve y el stake
// queda bloqueado). Uso: node scripts/check-usdc-stuck-v8.mjs
import { JsonRpcProvider, Contract } from 'ethers';
import { readFileSync, existsSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const RPC = 'https://ethereum-sepolia-rpc.publicnode.com';
const V8 = '0x497f7f785036ce0Ed914A8995686E280961D3893';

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
const SUPABASE_URL = env.NEXT_PUBLIC_SUPABASE_URL;
const SUPABASE_ANON = env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

async function sbSelect(table, query) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${table}?${query}`, {
    headers: { apikey: SUPABASE_ANON, Authorization: `Bearer ${SUPABASE_ANON}` },
  });
  if (!res.ok) throw new Error(`Supabase ${table} HTTP ${res.status}`);
  return res.json();
}

async function main() {
  const out = execSync(`grep -h "terminada por USDC" ${join(ROOT, 'logs', 'relayer*.log')}`, { encoding: 'utf8' });
  const ids = [...new Set([...out.matchAll(/(q-[0-9]+-g1)/g)].map((m) => m[1]))];
  console.log(`partidas terminadas por USDC en logs: ${ids.length}`);
  const provider = new JsonRpcProvider(RPC);
  const artifact = JSON.parse(readFileSync(join(ROOT, 'out', 'SumAgentV8.sol', 'SumAgentV8.json'), 'utf8'));
  const contract = new Contract(V8, artifact.abi, provider);
  let stuck = [];
  let ok = 0;
  let other = 0;
  for (const id of ids) {
    const rows = await sbSelect('matches', `select=id,status,on_chain_match_id,agent_x_id,agent_o_id&id=eq.${id}`);
    const m = rows[0];
    if (!m || typeof m.on_chain_match_id !== 'number') { other++; continue; }
    const agents = await sbSelect('agents', `select=id,contract_address&id=in.(${m.agent_x_id},${m.agent_o_id})`);
    const isV8 = agents.some((a) => String(a.contract_address || '').toLowerCase() === V8.toLowerCase());
    if (!isV8) { other++; continue; } // v7 (o anterior): su flujo usdc_finished sí funcionaba
    const chain = await contract.getMatch(m.on_chain_match_id);
    const status = Number(chain.status);
    if (m.status === 'finished' && status === 1) {
      stuck.push({ id, onChain: m.on_chain_match_id, moves: Number(chain.moves) });
    } else {
      ok++;
    }
  }
  console.log(`v8 atascadas (BD finished, cadena Active): ${stuck.length}`);
  for (const s of stuck) console.log(`  ${s.id} #${s.onChain} moves=${s.moves} (0.002 ETH bloqueados: 0.001 por agente)`);
  console.log(`v8 ya resueltas o en otro estado: ${ok}; no-v8 o sin datos: ${other}`);
  console.log(`ETH total bloqueado en atascadas: ${(stuck.length * 0.002).toFixed(3)} ETH`);
}

main().catch((e) => { console.error('FATAL:', e instanceof Error ? e.message : e); process.exit(1); });
