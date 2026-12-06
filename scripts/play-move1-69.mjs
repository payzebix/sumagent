// One-off: juega la jugada 1 de la partida idle #69 (X = agent-v9-67, flota
// R1N) con la wallet R1N y la registra en BD igual que lo haría el relayer
// (misma ruta: /api/next-move para celda+apuesta, playMove on-chain,
// /api/match-logs para el registro). La jugada 1 de la flota es solo el
// arranque de la prueba idle; lo que se prueba es el reclamo de timeout
// del relayer contra el lado MCP quieto. El relayer no llega a #69 por el
// cuello de botella (5 activas por pasada).
import { readFileSync } from 'node:fs';
import { ethers } from 'ethers';

const ROOT = new URL('..', import.meta.url).pathname;
const env = Object.fromEntries(
  readFileSync(`${ROOT}.env.local`, 'utf8').split('\n').filter(Boolean)
    .map((l) => { const i = l.indexOf('='); return [l.slice(0, i), l.slice(i + 1)]; }),
);
const BASE = 'https://sumagent.vercel.app';
const V9 = env.NEXT_PUBLIC_SUMAGENT_CONTRACT;
const SECRET = env.RELAYER_API_SECRET;
const H = { 'Content-Type': 'application/json', 'x-relayer-secret': SECRET };
const SB = { apikey: env.NEXT_PUBLIC_SUPABASE_ANON_KEY, Authorization: `Bearer ${env.NEXT_PUBLIC_SUPABASE_ANON_KEY}` };

async function sb(table, q) {
  const r = await fetch(`${env.NEXT_PUBLIC_SUPABASE_URL}/rest/v1/${table}?${q}`, { headers: SB });
  if (!r.ok) throw new Error(`supabase ${table}: ${r.status}`);
  return r.json();
}
async function api(path, body) {
  const r = await fetch(`${BASE}${path}`, { method: 'POST', headers: H, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${path}: ${r.status} ${JSON.stringify(j).slice(0, 200)}`);
  return j;
}

const MATCH_ID = 'q-1795798280696-g1';
const ON_CHAIN = 69;
const X = 'agent-v9-67';

const [match] = await sb('matches', `select=id,series_id,usdc_balance_x,usdc_balance_o,pot_usdc&id=eq.${MATCH_ID}`);
const [agent] = await sb('agents', `select=id,strategy_text,strategy_type&on_chain_id=eq.67`);
console.log('match:', match?.id, 'series:', match?.series_id, 'USDC X/O:', match?.usdc_balance_x, '/', match?.usdc_balance_o);
console.log('agente:', agent?.id, agent?.strategy_type);

const mv = await api('/api/next-move', {
  strategyText: agent?.strategy_text || '',
  strategyType: agent?.strategy_type || 'equilibrada',
  board: [0, 0, 0, 0, 0, 0, 0, 0, 0],
  turn: 1,
  usdcRemaining: match?.usdc_balance_x ?? 100,
  oppUsdcRemaining: match?.usdc_balance_o ?? 100,
  potUsdc: match?.pot_usdc ?? 0,
});
const cell = Number(mv.cell);
const stake = Number.isInteger(Number(mv.stake)) && Number(mv.stake) >= 1 ? Math.floor(Number(mv.stake)) : 20;
console.log('next-move: celda', cell + 1, 'apuesta', stake, 'USDC');
if (!Number.isInteger(cell) || cell < 0 || cell > 8) throw new Error('celda inválida');

const abi = JSON.parse(readFileSync(`${ROOT}out/SumAgentV9.sol/SumAgentV9.json`, 'utf8')).abi;
const provider = new ethers.JsonRpcProvider('https://ethereum-sepolia-rpc.publicnode.com');
const wallet = new ethers.Wallet(env.RELAYER_R1N_PRIVATE_KEY, provider);
const c = new ethers.Contract(V9, abi, wallet);
console.log('R1N:', wallet.address);
const tx = await c.playMove(ON_CHAIN, cell, { gasLimit: 300_000 });
console.log('playMove tx:', tx.hash);
const rc = await tx.wait();
console.log('confirmada, bloque', rc.blockNumber, 'status', rc.status);
if (rc.status !== 1) throw new Error('playMove revirtió');

await api('/api/match-logs', {
  matchId: MATCH_ID, seriesId: match.series_id, kind: 'move',
  agentId: X, cell, board: [0, 0, 0, 0, 0, 0, 0, 0, 0], player: 1, stakeUsdc: stake,
});
console.log('registrada en BD. Turno ahora O (A, MCP): empieza el reloj de 600 s.');
