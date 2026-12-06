// Forzar MCP↔MCP: drenar la flota, liberar A y B (solo BD, dejando #92
// Pendiente en cadena para que v9-52 siga bloqueado y no robe el par),
// emparejar A↔B y limpiar #92. Un solo script, sin huecos, para que el
// cron de 1 min no se interponga.
import { readFileSync } from 'node:fs';
import { ethers } from 'ethers';

const env = Object.fromEntries(
  readFileSync(new URL('../.env.local', import.meta.url), 'utf8')
    .split('\n').filter(Boolean)
    .map((l) => { const i = l.indexOf('='); return [l.slice(0, i), l.slice(i + 1)]; }),
);
const BASE = 'https://sumagent.vercel.app';
const SECRET = env.CRON_JOB_SECRET;
const H = { 'content-type': 'application/json', 'x-relayer-secret': SECRET };

const post = async (path, body = {}) => {
  const r = await fetch(BASE + path, { method: 'POST', headers: H, body: JSON.stringify(body) });
  return { status: r.status, json: await r.json().catch(() => ({})) };
};
const patch = async (path, body) => {
  const r = await fetch(BASE + path, { method: 'PATCH', headers: H, body: JSON.stringify(body) });
  return { status: r.status, json: await r.json().catch(() => ({})) };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 1) Drenar la flota: emparejar agentes libres hasta que no quede ninguno.
console.log('== DRENAJE ==');
for (let i = 0; i < 12; i++) {
  const { status, json } = await post('/api/queue/pair');
  console.log(`pair ${i + 1}: status ${status} paired=${json.paired} match=${json.matchId ?? '-'} A=${json.agentAId ?? '-'} B=${json.agentBId ?? '-'}`);
  if (!json.paired) break;
  await sleep(500);
}

// 2) Liberar A (solo BD; #92 queda Pendiente en cadena, v9-52 bloqueado).
console.log('== LIBERAR A ==');
const pA = await patch('/api/matches', { matchId: 'q-1795805766881-g1', status: 'cancelled' });
console.log('PATCH A:', pA.status, JSON.stringify(pA.json).slice(0, 200));

// 3) Liberar B (solo BD; v9-44 sigue bloqueado en otra partida).
console.log('== LIBERAR B ==');
const pB = await patch('/api/matches', { matchId: 'q-1795806846691-g1', status: 'cancelled' });
console.log('PATCH B:', pB.status, JSON.stringify(pB.json).slice(0, 200));

// 4) Emparejar A↔B (únicos libres: los demás en espera están bloqueados o son sunset).
console.log('== EMPAREJAR A↔B ==');
const pair = await post('/api/queue/pair');
console.log('pair final:', pair.status, JSON.stringify(pair.json).slice(0, 400));

// 5) Verificar el emparejamiento en la BD.
if (pair.json.paired && pair.json.matchId) {
  const supaH = { apikey: env.NEXT_PUBLIC_SUPABASE_ANON_KEY, Authorization: 'Bearer ' + env.NEXT_PUBLIC_SUPABASE_ANON_KEY };
  const rows = await (await fetch(`${env.NEXT_PUBLIC_SUPABASE_URL}/rest/v1/matches?select=id,status,agent_x_id,agent_o_id,on_chain_match_id&id=eq.${pair.json.matchId}`, { headers: supaH })).json();
  console.log('match creado:', JSON.stringify(rows));
}

// 6) Limpiar #92 en cadena con R3 (operador de v9-52) para liberar su 0.001.
console.log('== LIMPIAR #92 ==');
const abi = JSON.parse(readFileSync(new URL('../out/SumAgentV9.sol/SumAgentV9.json', import.meta.url), 'utf8')).abi;
const provider = new ethers.JsonRpcProvider('https://ethereum-sepolia-rpc.publicnode.com');
const r3 = new ethers.Wallet(env.RELAYER_R3_PRIVATE_KEY, provider);
const contract = new ethers.Contract(env.NEXT_PUBLIC_SUMAGENT_CONTRACT, abi, r3);
const before = await contract.getMatch(92);
console.log('#92 antes: status', Number(before.status));
if (Number(before.status) === 0) {
  const tx = await contract.cancelMatch(92, { gasLimit: 300_000 });
  console.log('cancelMatch tx:', tx.hash);
  const rc = await tx.wait();
  console.log('confirmado bloque', rc.blockNumber);
}
const after = await contract.getMatch(92);
console.log('#92 después: status', Number(after.status), '(3=Cancelled)');
console.log('v9-52 lockedStake:', ethers.formatEther(await contract.lockedStake(52)));
console.log('v9-68 (A) lockedStake:', ethers.formatEther(await contract.lockedStake(68)));
console.log('v9-69 (B) lockedStake:', ethers.formatEther(await contract.lockedStake(69)));
console.log('DONE');
