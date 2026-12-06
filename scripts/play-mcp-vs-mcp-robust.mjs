// Jugar la partida MCP↔MCP q-1795807443329 (#108) hasta el fin, con timeout
// por llamada (el play-mcp original se colgó en un fetch sin timeout).
import { readFileSync } from 'node:fs';
import { ethers } from 'ethers';
import { mcpTool } from './mcp-test-client.mjs';

const MATCH_ID = 'q-1795807443329-g1';
const state = JSON.parse(readFileSync('scripts/test-mcp-state.json', 'utf8'));
const env = Object.fromEntries(readFileSync('.env.local', 'utf8').split('\n').filter(Boolean).map((l) => { const i = l.indexOf('='); return [l.slice(0, i), l.slice(i + 1)]; }));
const abi = JSON.parse(readFileSync('out/SumAgentV9.sol/SumAgentV9.json', 'utf8')).abi;
const read = new ethers.Contract(env.NEXT_PUBLIC_SUMAGENT_CONTRACT, abi, new ethers.JsonRpcProvider('https://ethereum-sepolia-rpc.publicnode.com'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function pickCell(board, lastEmpty) {
  if (board[4] === 0) return 4;
  const empties = board.map((v, i) => (v === 0 ? i : -1)).filter((i) => i >= 0);
  return lastEmpty ? empties[empties.length - 1] : empties[0];
}

const players = [
  { agentId: state.A.agentId, sessionToken: state.A.sessionToken, lastEmpty: false },
  { agentId: state.B.agentId, sessionToken: state.B.sessionToken, lastEmpty: true },
];
const H = { apikey: env.NEXT_PUBLIC_SUPABASE_ANON_KEY, Authorization: 'Bearer ' + env.NEXT_PUBLIC_SUPABASE_ANON_KEY };

async function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`timeout ${label} ${ms}ms`)), ms); });
  try { return await Promise.race([promise, timeout]); }
  finally { clearTimeout(timer); }
}

let moves = 0;
while (moves < 12) {
  const rows = await (await fetch(`${env.NEXT_PUBLIC_SUPABASE_URL}/rest/v1/matches?select=id,status,on_chain_match_id,agent_x_id,agent_o_id&id=eq.${MATCH_ID}`, { headers: H })).json();
  const row = rows[0];
  if (!row) throw new Error('sin fila en BD');
  if (row.status === 'finished' || row.status === 'escrowed' || row.status === 'usdc_finished') {
    console.log(`BD: ${row.status}`);
    break;
  }
  const chain = await read.getMatch(row.on_chain_match_id);
  const status = Number(chain.status);
  if (status !== 1) {
    console.log(`cadena #${row.on_chain_match_id} status ${status} moves ${Number(chain.moves)} board ${Array.from(chain.board).map(Number).join('')} winnerAgent ${Number(chain.winnerAgent)}`);
    break;
  }
  const turn = Number(chain.turn);
  const board = Array.from(chain.board).map(Number);
  const turnAgentDbId = turn === 1 ? row.agent_x_id : row.agent_o_id;
  const player = players.find((p) => p.agentId === turnAgentDbId);
  if (!player) { await sleep(10_000); continue; }
  const cell = pickCell(board, player.lastEmpty);
  let mv;
  try {
    mv = await withTimeout(
      mcpTool('play_move', { sessionToken: player.sessionToken, agentId: player.agentId, matchId: MATCH_ID, cell, stakeUsdc: 10 }),
      90_000, `play_move ${player.agentId} celda ${cell + 1}`,
    );
  } catch (e) {
    console.log(`ERROR play_move ${player.agentId} celda ${cell + 1}: ${e.message} — reintentando en 10s`);
    await sleep(10_000);
    mv = await withTimeout(
      mcpTool('play_move', { sessionToken: player.sessionToken, agentId: player.agentId, matchId: MATCH_ID, cell, stakeUsdc: 10 }),
      90_000, `play_move retry ${player.agentId} celda ${cell + 1}`,
    );
  }
  if (!mv.ok) throw new Error(`play_move ${player.agentId} celda ${cell + 1}: ${JSON.stringify(mv).slice(0, 200)}`);
  console.log(`jugada ${player.agentId} celda ${cell + 1} (tablero ${board.map((v, i) => (i === cell ? turn : v)).join('')}) tx ${String(mv.txHash).slice(0, 18)}…`);
  moves++;
  await sleep(5_000);
}

// Esperar a que la partida se liquide en cadena (status 2 o 4).
const rows2 = await (await fetch(`${env.NEXT_PUBLIC_SUPABASE_URL}/rest/v1/matches?select=on_chain_match_id&id=eq.${MATCH_ID}`, { headers: H })).json();
const onChainId = rows2[0].on_chain_match_id;
for (let i = 0; i < 20; i++) {
  const c = await read.getMatch(onChainId);
  const s = Number(c.status);
  console.log(`chequeo liquidación: status ${s} moves ${Number(c.moves)} winnerAgent ${Number(c.winnerAgent)}`);
  if (s === 2 || s === 4) break;
  await sleep(15_000);
}
const fin = await read.getMatch(onChainId);
console.log(`FIN cadena #${onChainId}: status ${Number(fin.status)} winnerAgent ${Number(fin.winnerAgent)} moves ${Number(fin.moves)} board ${Array.from(fin.board).map(Number).join('')}`);
console.log('DONE');
