// Verificación SOLO LECTURA de los listados de /agents para una wallet.
// Replica exactamente los predicados de la UI tras el fix:
//   bulkClose = contrato viejo (≠ v7) Y NO cerrado en cadena
//   jugable   = NO cerrado en cadena (pestaña activa + "Mis agentes" cola)
// Uso: node scripts/verify-agent-lists.mjs [ownerAddress]
// Sin firmar nada, sin escribir nada.
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { JsonRpcProvider, Contract, formatEther } from 'ethers';

const ROOT = '/home/hatch/workspace/sumagent';
const RPC = 'https://ethereum-sepolia-rpc.publicnode.com';
const V7 = '0x4B68Ce150E9f5e0040953bc05194872cC602B735';
const V6 = '0x0C58b1C893217F541957a9cFC9a514217e456794';
const ABI = [
  'function getAgent(uint256 agentId) view returns (tuple(address owner, string name, string strategyURI, bytes32 strategyHash, uint256 balance, uint8 strategyMode, uint64 wins, uint64 losses, uint64 draws, bool active, bool closed))',
  'function freeBalance(uint256 agentId) view returns (uint256)',
];
const OWNER = (process.argv[2] || '0x898116872cC7A0C093Bfaec82d9ddD3F0dE65A0a').toLowerCase();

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
async function sb(table, query) {
  const res = await fetch(`${SB_URL}/rest/v1/${table}?${query}`, {
    headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}` },
  });
  if (!res.ok) throw new Error(`Supabase ${table} HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

const rowsAll = await sb('agents', `select=id,on_chain_id,contract_address,owner_address,name,balance_eth&order=id.asc`);
// Igual que la app (fetchAgentsFromSupabase + filtro en JS): el
// owner_address en BD puede estar en checksum o minúsculas según la
// época; PostgREST eq es sensible a mayúsculas, así que se filtra aquí.
const rows = rowsAll.filter((r) => (r.owner_address || '').toLowerCase() === OWNER);
const provider = new JsonRpcProvider(RPC);
const byContract = new Map();
function contractFor(addr) {
  if (!byContract.has(addr)) byContract.set(addr, new Contract(addr, ABI, provider));
  return byContract.get(addr);
}

const out = [];
for (const r of rows) {
  const contract = (r.contract_address || '').toLowerCase();
  const isOld = contract && contract !== V7.toLowerCase();
  let closed = null, chainBal = null, free = null, err = null;
  if (typeof r.on_chain_id === 'number' && contract) {
    try {
      const c = contractFor(contract);
      const g = await c.getAgent(r.on_chain_id);
      closed = Boolean(g.closed);
      chainBal = formatEther(g.balance);
      try { free = formatEther(await c.freeBalance(r.on_chain_id)); } catch { free = 'REVERTS'; }
    } catch (e) {
      err = String(e?.message ?? e).slice(0, 120);
    }
  }
  const inBulk = isOld && closed !== true;
  const playable = closed !== true;
  out.push({ id: r.id, name: r.name, contract: contract.slice(0, 6), isOld, closed, dbBal: r.balance_eth, chainBal, free, inBulk, playable, err });
}

console.log('wallet:', OWNER);
console.log('--- cierre masivo (bulkCloseAgents: viejo Y no cerrado) ---');
for (const a of out.filter((x) => x.inBulk)) console.log(`  LISTAR  ${a.id} ${a.name} db=${a.dbBal} chain=${a.chainBal} free=${a.free}`);
for (const a of out.filter((x) => x.isOld && !x.inBulk)) console.log(`  excluir ${a.id} ${a.name} (cerrado=${a.closed})`);
console.log('--- jugable (playableAgents: no cerrado) ---');
for (const a of out.filter((x) => x.playable)) console.log(`  LISTAR  ${a.id} ${a.name}`);
for (const a of out.filter((x) => !x.playable)) console.log(`  excluir ${a.id} ${a.name} (cerrado)`);
const stale = out.filter((x) => x.closed === true && Number(x.dbBal) !== 0);
console.log('--- saldos BD obsoletos en cerrados (db != 0) ---');
console.log(stale.length ? stale.map((x) => `  ${x.id} ${x.name} db=${x.dbBal}`).join('\n') : '  ninguno');
const errs = out.filter((x) => x.err);
if (errs.length) console.log('--- errores de lectura ---', errs.map((x) => `${x.id}: ${x.err}`).join(' | '));
