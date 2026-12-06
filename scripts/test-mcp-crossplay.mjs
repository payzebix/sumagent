// Prueba de punta a punta del cruce LLM↔MCP en v9 (Sepolia, testnet).
// Fases: setup | play-mcp | mixed | idle-start | idle-check
//   setup      crea 2 wallets de prueba (0.03 ETH c/u desde el deployer),
//              sesiones MCP, agentes v9 (depósito 0.01), operador autorizado,
//              cola (A target 10, B target 1 para que B no re-encole).
//   play-mcp   empareja A↔B (MCP↔MCP), activa por lados, juega hasta el fin
//              (A gana por estrategia) y verifica la liquidación por R1N.
//   mixed      A (ya re-encolado) empareja con la flota (mixto LLM↔MCP);
//              activa por lados, juega solo el lado MCP y verifica el fin.
//   idle-start empareja A con la flota, activa el lado MCP y NO juega:
//              el relayer debe reclamar el timeout a los 10 min.
//   idle-check verifica que la partida idle terminó Settled a favor de la flota.
// Estado en scripts/test-mcp-state.json (600, solo pruebas).
import { readFileSync, writeFileSync, chmodSync, existsSync, readdirSync } from 'node:fs';
import { ethers } from 'ethers';
import { mcpTool, signSessionAuth, sendPreparedTx } from './mcp-test-client.mjs';

const ROOT = new URL('..', import.meta.url).pathname;
const STATE_PATH = `${ROOT}scripts/test-mcp-state.json`;
const ENV_LOCAL = `${ROOT}.env.local`;
const RPC = 'https://ethereum-sepolia-rpc.publicnode.com';
const V9 = '0xc60B4F633DFB7f3Ce7405c1279Bd3bC88F78f9f4';
const DEPLOYER = '0x1aA56Eb5152Cba0dfA3e8357F06b479835279036';

const env = Object.fromEntries(
  readFileSync(ENV_LOCAL, 'utf8').split('\n').filter(Boolean).map((l) => {
    const i = l.indexOf('=');
    return [l.slice(0, i), l.slice(i + 1)];
  }),
);
const SB_URL = env.NEXT_PUBLIC_SUPABASE_URL;
const SB_KEY = env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
const provider = new ethers.JsonRpcProvider(RPC);
const abi = JSON.parse(readFileSync(`${ROOT}out/SumAgentV9.sol/SumAgentV9.json`, 'utf8')).abi;
const read = new ethers.Contract(V9, abi, provider);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

function loadState() {
  return existsSync(STATE_PATH) ? JSON.parse(readFileSync(STATE_PATH, 'utf8')) : {};
}
function saveState(s) {
  writeFileSync(STATE_PATH, JSON.stringify(s, null, 2));
  chmodSync(STATE_PATH, 0o600);
}

function loadWallet(address) {
  const dir = `${process.env.HOME}/workspace/wallets`;
  const ks = readdirSync(dir).find((f) => f.toLowerCase().includes(address.toLowerCase()) && f.endsWith('.json'));
  if (!ks) throw new Error(`sin keystore para ${address}`);
  const pwPath = `${dir}/${ks.replace(/\.json$/, '-password.txt')}`;
  return ethers.Wallet.fromEncryptedJsonSync(readFileSync(`${dir}/${ks}`, 'utf8'), readFileSync(pwPath, 'utf8').trim());
}

async function sb(table, query) {
  const res = await fetch(`${SB_URL}/rest/v1/${table}?${query}`, {
    headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}` },
  });
  if (!res.ok) throw new Error(`Supabase ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

async function fundNewWallet(wallet, eth) {
  const deployer = loadWallet(DEPLOYER);
  const d = deployer.connect(provider);
  const tx = await d.sendTransaction({ to: wallet.address, value: ethers.parseEther(eth), gasLimit: 300_000 });
  const r = await tx.wait();
  if (r.status !== 1) throw new Error(`fondeo falló: ${tx.hash}`);
  log(`fondeada ${wallet.address} con ${eth} ETH (tx ${tx.hash.slice(0, 18)}…)`);
}

async function setupAgent(wallet, name, target) {
  const auth = await signSessionAuth(wallet);
  const session = await mcpTool('establish_session', { auth });
  if (!session.ok) throw new Error(`establish_session: ${JSON.stringify(session).slice(0, 200)}`);
  const token = session.sessionToken;
  const operatorAddress = session.operatorAddress;
  log(`${name}: sesión ok, operador ${operatorAddress}`);
  // Gas para playMove/activate_match (los firma la clave de operador).
  const fundTx = await wallet.sendTransaction({ to: operatorAddress, value: ethers.parseEther('0.008'), gasLimit: 300_000 });
  await fundTx.wait();
  log(`${name}: operador fondeado 0.008 ETH`);
  // create_agent: tx preparada → firmar → confirmar.
  const prep = await mcpTool('create_agent', {
    sessionToken: token,
    name,
    strategyType: 'equilibrada',
    strategyText: 'Estrategia de prueba: centro, luego esquinas, luego lados. 10 USDC por jugada.',
    depositEth: 0.01,
  });
  if (!prep.ok || !prep.preparedTx) throw new Error(`create_agent preparado: ${JSON.stringify(prep).slice(0, 200)}`);
  const createHash = await sendPreparedTx(wallet.connect(provider), prep.preparedTx);
  const created = await mcpTool('create_agent', {
    sessionToken: token,
    name,
    strategyType: 'equilibrada',
    strategyText: 'Estrategia de prueba: centro, luego esquinas, luego lados. 10 USDC por jugada.',
    depositEth: 0.01,
    txHash: createHash,
  });
  if (!created.ok || !created.agentId) throw new Error(`create_agent confirmación: ${JSON.stringify(created).slice(0, 200)}`);
  const agentId = created.agentId;
  log(`${name}: agente ${agentId} (on-chain ${created.onChainAgentId})`);
  // authorize_operator: tx preparada → firmar.
  const authOp = await mcpTool('authorize_operator', { sessionToken: token, agentId });
  if (!authOp.ok) throw new Error(`authorize_operator: ${JSON.stringify(authOp).slice(0, 200)}`);
  if (authOp.preparedTx) {
    const h = await sendPreparedTx(wallet.connect(provider), authOp.preparedTx);
    log(`${name}: setAgentOperator ${h.slice(0, 18)}…`);
  } else {
    log(`${name}: operador ya autorizado`);
  }
  const q = await mcpTool('queue_agent', { sessionToken: token, agentId, matchesTarget: target });
  if (!q.ok) throw new Error(`queue_agent: ${JSON.stringify(q).slice(0, 200)}`);
  log(`${name}: en cola (target ${target})`);
  return { address: wallet.address, privateKey: wallet.privateKey, sessionToken: token, operatorAddress, agentId };
}

async function waitDbMatch(pred, timeoutMin, label) {
  const deadline = Date.now() + timeoutMin * 60_000;
  while (Date.now() < deadline) {
    const rows = await sb('matches', 'select=id,agent_x_id,agent_o_id,status,on_chain_match_id&order=created_at.desc&limit=60');
    const hit = rows.find(pred);
    if (hit) return hit;
    await sleep(15_000);
  }
  throw new Error(`timeout esperando ${label}`);
}

async function waitChainStatus(onChainId, want, timeoutMin) {
  const deadline = Date.now() + timeoutMin * 60_000;
  while (Date.now() < deadline) {
    try {
      const m = await read.getMatch(onChainId);
      if (want.includes(Number(m.status))) return { status: Number(m.status), winnerAgent: Number(m.winnerAgent), board: Array.from(m.board).map(Number), moves: Number(m.moves) };
    } catch { /* RPC con lag: reintentar */ }
    await sleep(15_000);
  }
  throw new Error(`timeout esperando status ${want} en #${onChainId}`);
}

async function waitDbStatus(matchId, want, timeoutMin) {
  const deadline = Date.now() + timeoutMin * 60_000;
  while (Date.now() < deadline) {
    const rows = await sb('matches', `select=id,status&id=eq.${matchId}`);
    if (rows[0]?.status === want) return rows[0];
    await sleep(15_000);
  }
  throw new Error(`timeout esperando BD ${want} en ${matchId}`);
}

/** Espera a que una fila concreta de partida tenga on_chain_match_id. */
async function waitMatchHasChain(matchId, timeoutMin) {
  const deadline = Date.now() + timeoutMin * 60_000;
  while (Date.now() < deadline) {
    const rows = await sb('matches', `select=id,on_chain_match_id&id=eq.${matchId}`);
    if (rows[0]?.on_chain_match_id !== null && rows[0]?.on_chain_match_id !== undefined) return rows[0];
    await sleep(15_000);
  }
  throw new Error(`timeout esperando on_chain_match_id en ${matchId}`);
}

/** Estrategia de prueba: centro, luego primera vacía (A); última vacía (B). */
function pickCell(board, lastEmpty) {
  if (board[4] === 0) return 4;
  const empties = board.map((v, i) => (v === 0 ? i : -1)).filter((i) => i >= 0);
  return lastEmpty ? empties[empties.length - 1] : empties[0];
}

async function playMatchToFinish(state, matchId, players) {
  // players: [{ agentId, sessionToken, lastEmpty }]
  let moves = 0;
  while (moves < 12) {
    const rows = await sb('matches', `select=id,status,on_chain_match_id&id=eq.${matchId}`);
    const row = rows[0];
    if (!row) throw new Error(`partida ${matchId} sin fila en BD`);
    if (row.status === 'finished' || row.status === 'escrowed' || row.status === 'usdc_finished') {
      log(`partida ${matchId} en BD: ${row.status}`);
      return row;
    }
    if (row.on_chain_match_id === null) { await sleep(15_000); continue; }
    const chain = await read.getMatch(row.on_chain_match_id);
    const status = Number(chain.status);
    if (status !== 1) {
      log(`partida #${row.on_chain_match_id} en cadena status ${status} (moves ${Number(chain.moves)})`);
      return row;
    }
    const turn = Number(chain.turn);
    const board = Array.from(chain.board).map(Number);
    const turnAgentDbId = turn === 1 ? row.agent_x_id : row.agent_o_id;
    const player = players.find((p) => p.agentId === turnAgentDbId);
    if (!player) { await sleep(20_000); continue; } // turno del otro lado: esperar
    const cell = pickCell(board, player.lastEmpty);
    const mv = await mcpTool('play_move', { sessionToken: player.sessionToken, agentId: player.agentId, matchId, cell, stakeUsdc: 10 });
    if (!mv.ok) throw new Error(`play_move ${player.agentId} celda ${cell}: ${JSON.stringify(mv).slice(0, 200)}`);
    log(`jugada ${player.agentId} celda ${cell + 1} (tablero ${board.map((v, i) => (i === cell ? turn : v)).join('')})`);
    moves++;
    await sleep(5_000);
  }
  throw new Error('demasiadas jugadas sin terminar');
}

async function phaseSetup() {
  const state = {};
  for (const [key, name, target] of [['A', 'TestMcpA', 10], ['B', 'TestMcpB', 1]]) {
    const wallet = ethers.Wallet.createRandom().connect(provider);
    await fundNewWallet(wallet, '0.03');
    state[key] = await setupAgent(wallet, name, target);
  }
  saveState(state);
  log('setup OK. Estado guardado en scripts/test-mcp-state.json');
}

async function phasePlayMcp() {
  const state = loadState();
  const A = state.A.agentId;
  const B = state.B.agentId;
  const pending = await waitDbMatch(
    (r) => r.status === 'pending' && ((r.agent_x_id === A && r.agent_o_id === B) || (r.agent_x_id === B && r.agent_o_id === A)),
    5, 'pendiente A↔B',
  );
  log(`pendiente MCP↔MCP: ${pending.id} X=${pending.agent_x_id} O=${pending.agent_o_id}`);
  const xSide = pending.agent_x_id === A ? state.A : state.B;
  const oSide = pending.agent_x_id === A ? state.B : state.A;
  const created = await mcpTool('activate_match', { sessionToken: xSide.sessionToken, matchId: pending.id });
  if (!created.ok || !created.onChainMatchId) throw new Error(`activate X: ${JSON.stringify(created).slice(0, 200)}`);
  log(`creada en cadena #${created.onChainMatchId} (tx ${created.txHash.slice(0, 18)}…)`);
  const accepted = await mcpTool('activate_match', { sessionToken: oSide.sessionToken, matchId: pending.id });
  if (!accepted.ok || !accepted.accepted) throw new Error(`activate O: ${JSON.stringify(accepted).slice(0, 200)}`);
  log(`aceptada (tx ${accepted.txHash.slice(0, 18)}…)`);
  await waitChainStatus(created.onChainMatchId, [1], 3);
  log('partida Active en cadena');
  await playMatchToFinish(state, pending.id, [
    { agentId: state.A.agentId, sessionToken: state.A.sessionToken, lastEmpty: false },
    { agentId: state.B.agentId, sessionToken: state.B.sessionToken, lastEmpty: true },
  ]);
  const fin = await waitChainStatus(created.onChainMatchId, [2, 4], 3);
  log(`fin en cadena: status ${fin.status}, winnerAgent ${fin.winnerAgent}, moves ${fin.moves}, tablero ${fin.board.join('')}`);
  await waitDbStatus(pending.id, 'finished', 5);
  const settled = await read.getMatch(created.onChainMatchId);
  log(`MCP↔MCP LIQUIDADA: status ${Number(settled.status)}, winnerAgent ${Number(settled.winnerAgent)}`);
  state.mcpMatch = { matchId: pending.id, onChainMatchId: created.onChainMatchId, winnerAgent: Number(settled.winnerAgent) };
  saveState(state);
}

async function phaseMixed() {
  const state = loadState();
  const A = state.A.agentId;
  const B = state.B.agentId;
  // 'pending' o 'active': la fila pudo pasar a 'active' por reconciliación
  // del relayer (o por un PATCH manual) antes de que la fase la vea.
  const pending = await waitDbMatch(
    (r) => (r.status === 'pending' || r.status === 'active') && ((r.agent_x_id === A && r.agent_o_id !== B) || (r.agent_o_id === A && r.agent_x_id !== B)),
    6, 'pendiente mixto A↔flota',
  );
  log(`pendiente MIXTO: ${pending.id} X=${pending.agent_x_id} O=${pending.agent_o_id} (BD ${pending.status}, #${pending.on_chain_match_id ?? 'sin crear'})`);
  const mySide = pending.agent_x_id === A ? 'x' : 'o';
  let onChainId = pending.on_chain_match_id ?? null;
  let alreadyActive = false;
  if (onChainId !== null) {
    try { alreadyActive = Number((await read.getMatch(onChainId)).status) === 1; } catch { /* no leída: activar igual */ }
  }
  if (alreadyActive) {
    log(`mixto #${onChainId} ya Active en cadena: sin activar`);
  } else if (mySide === 'x') {
    const created = await mcpTool('activate_match', { sessionToken: state.A.sessionToken, matchId: pending.id });
    if (!created.ok || !created.onChainMatchId) throw new Error(`activate X mixto: ${JSON.stringify(created).slice(0, 200)}`);
    log(`mixto creado #${created.onChainMatchId}; esperando que el relayer acepte (O flota)`);
  } else {
    // Esperar a que el relayer cree (X flota) y aceptar. La creación puede
    // tardar: el relayer procesa 5 pendientes por pasada y la cola de la
    // flota va con retraso (verificado 2026-11-27: ~10-15 min).
    const withChain = await waitMatchHasChain(pending.id, 20);
    log(`relayer creó #${withChain.on_chain_match_id}; aceptando`);
    const accepted = await mcpTool('activate_match', { sessionToken: state.A.sessionToken, matchId: pending.id });
    if (!accepted.ok || !accepted.accepted) throw new Error(`activate O mixto: ${JSON.stringify(accepted).slice(0, 200)}`);
    log(`mixto aceptado (tx ${accepted.txHash.slice(0, 18)}…)`);
  }
  const row = (await sb('matches', `select=id,on_chain_match_id&id=eq.${pending.id}`))[0];
  await waitChainStatus(row.on_chain_match_id, [1], 3);
  log(`mixto Active #${row.on_chain_match_id}; jugando solo el lado MCP`);
  await playMatchToFinish(state, pending.id, [
    { agentId: state.A.agentId, sessionToken: state.A.sessionToken, lastEmpty: false },
  ]);
  const fin = await waitChainStatus(row.on_chain_match_id, [2, 4], 3);
  log(`mixto fin en cadena: status ${fin.status}, winnerAgent ${fin.winnerAgent}, moves ${fin.moves}, tablero ${fin.board.join('')}`);
  await waitDbStatus(pending.id, 'finished', 5);
  const settled = await read.getMatch(row.on_chain_match_id);
  log(`MIXTO LIQUIDADO: status ${Number(settled.status)}, winnerAgent ${Number(settled.winnerAgent)}`);
  state.mixedMatch = { matchId: pending.id, onChainMatchId: row.on_chain_match_id, winnerAgent: Number(settled.winnerAgent) };
  saveState(state);
}

async function phaseIdleStart() {
  const state = loadState();
  const A = state.A.agentId;
  const B = state.B.agentId;
  const pending = await waitDbMatch(
    (r) => r.status === 'pending' && ((r.agent_x_id === A && r.agent_o_id !== B) || (r.agent_o_id === A && r.agent_x_id !== B)),
    6, 'pendiente mixto para idle',
  );
  log(`pendiente MIXTO (idle): ${pending.id} X=${pending.agent_x_id} O=${pending.agent_o_id}`);
  const mySide = pending.agent_x_id === A ? 'x' : 'o';
  let onChainId;
  if (mySide === 'x') {
    const created = await mcpTool('activate_match', { sessionToken: state.A.sessionToken, matchId: pending.id });
    if (!created.ok || !created.onChainMatchId) throw new Error(`activate X idle: ${JSON.stringify(created).slice(0, 200)}`);
    onChainId = created.onChainMatchId;
    log(`idle creado #${onChainId}; esperando que el relayer acepte`);
  } else {
    // Esperar a que el relayer cree (X flota) y aceptar. La creación puede
    // tardar: el relayer procesa 5 pendientes por pasada y la cola de la
    // flota va con retraso (verificado 2026-11-27: ~10-15 min).
    const withChain = await waitMatchHasChain(pending.id, 20);
    onChainId = withChain.on_chain_match_id;
    const accepted = await mcpTool('activate_match', { sessionToken: state.A.sessionToken, matchId: pending.id });
    if (!accepted.ok || !accepted.accepted) throw new Error(`activate O idle: ${JSON.stringify(accepted).slice(0, 200)}`);
    log(`idle aceptado #${onChainId}`);
  }
  await waitChainStatus(onChainId, [1], 3);
  log(`IDLE: partida #${onChainId} Active. NO se juega el lado MCP: el relayer debe reclamar el timeout a los 10 min.`);
  state.idleMatch = { matchId: pending.id, onChainMatchId: onChainId, startedAt: new Date().toISOString() };
  saveState(state);
}

async function phaseIdleCheck() {
  const state = loadState();
  const { matchId, onChainMatchId, startedAt } = state.idleMatch || {};
  if (!onChainMatchId) throw new Error('sin idleMatch en el estado');
  const m = await read.getMatch(onChainMatchId);
  const rows = await sb('matches', `select=id,status&id=eq.${matchId}`);
  const status = Number(m.status);
  const winner = Number(m.winnerAgent);
  log(`idle #${onChainMatchId} (desde ${startedAt}): status ${status}, winnerAgent ${winner}, BD ${rows[0]?.status}`);
  if (status === 4) {
    log(`IDLE VERIFICADO: liquidada a favor del agente ${winner} (la flota).`);
  } else {
    log(`IDLE PENDIENTE: status ${status} (0 Pending, 1 Active, 2 Escrowed, 4 Settled).`);
  }
}

const phase = process.argv[2];
if (phase === 'setup') await phaseSetup();
else if (phase === 'play-mcp') await phasePlayMcp();
else if (phase === 'mixed') await phaseMixed();
else if (phase === 'idle-start') await phaseIdleStart();
else if (phase === 'idle-check') await phaseIdleCheck();
else {
  console.log('Uso: node scripts/test-mcp-crossplay.mjs <setup|play-mcp|mixed|idle-start|idle-check>');
  process.exit(1);
}
