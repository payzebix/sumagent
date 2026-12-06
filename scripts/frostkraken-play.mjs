// FrostKraken: loop de juego. Descubre la partida en curso (vía queue_agent),
// juega el turno de FrostKraken según su estrategia agresiva y re-encola al terminar.
// Uso: node scripts/frostkraken-play.mjs
// NUNCA imprime: clave privada, contraseña del keystore ni sessionToken.
import { Client } from '@modelcontextprotocol/client';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { Wallet, ethers } from 'ethers';
import { readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const V7 = '0x4B68Ce150E9f5e0040953bc05194872cC602B735';
const MCP_URL = 'https://sumagent.vercel.app/api/mcp';
const RPC_URL = 'https://ethereum-sepolia-rpc.publicnode.com';
const STAKE_USDC = 20;
const LINES = [[0,1,2],[3,4,5],[6,7,8],[0,3,6],[1,4,7],[2,5,8],[0,4,8],[2,4,6]];

const dir = join(homedir(), 'workspace', 'wallets');
const stateFile = join(homedir(), 'workspace', 'sumagent', 'frostkraken-state.json');
const state = JSON.parse(readFileSync(stateFile, 'utf8'));
const WALLET_ADDR = state.walletAddress;
const AGENT_ID = state.agentId;

function toolText(res) {
  const part = res?.content?.find((c) => c.type === 'text');
  return part ? String(part.text) : '';
}
function toolJson(res) {
  try { return JSON.parse(toolText(res)); } catch { return null; }
}
function saveState(patch) {
  Object.assign(state, patch);
  writeFileSync(stateFile, JSON.stringify(state, null, 2));
  chmodSync(stateFile, 0o600);
}
function log(...a) { console.log(new Date().toISOString(), ...a); }

// Estrategia agresiva de FrostKraken (casillas 0-8; texto confirmado por el usuario):
// 1) gana si puedes, 2) bloquea la victoria inmediata del rival,
// 3) centro, 4) esquina libre, 5) lado libre.
function chooseCell(board, me) {
  const opp = me === 1 ? 2 : 1;
  const wins = (p) => {
    for (const [a, b, c] of LINES) {
      const cells = [a, b, c];
      const mine = cells.filter((i) => board[i] === p);
      const empty = cells.filter((i) => board[i] === 0);
      if (mine.length === 2 && empty.length === 1) return empty[0];
    }
    return null;
  };
  const win = wins(me);
  if (win !== null) return { cell: win, reason: 'gana la partida' };
  const block = wins(opp);
  if (block !== null) return { cell: block, reason: 'bloquea victoria del rival' };
  if (board[4] === 0) return { cell: 4, reason: 'centro' };
  for (const c of [0, 2, 6, 8]) if (board[c] === 0) return { cell: c, reason: 'esquina' };
  for (const c of [1, 3, 5, 7]) if (board[c] === 0) return { cell: c, reason: 'lado' };
  return null;
}

async function main() {
  const provider = new ethers.JsonRpcProvider(RPC_URL);
  const wallet = (await Wallet.fromEncryptedJson(
    readFileSync(join(dir, `sumagent-agent-wallet-${WALLET_ADDR}.json`), 'utf8'),
    readFileSync(join(dir, `sumagent-agent-wallet-${WALLET_ADDR}-password.txt`), 'utf8').trim(),
  )).connect(provider);
  if (wallet.address.toLowerCase() !== WALLET_ADDR.toLowerCase()) throw new Error('wallet del keystore no coincide');

  const client = new Client({ name: 'frostkraken-play', version: '1.0.0' }, { capabilities: {} });
  await client.connect(new StreamableHTTPClientTransport(new URL(MCP_URL)));

  let sessionToken = state.sessionToken;
  let refreshed = false;

  async function establishSession() {
    const nonce = randomUUID();
    const expires = Math.floor(Date.now() / 1000) + 300;
    const message = ['Sumagent — firma de propiedad', 'action: mcp-session', 'agentId: mcp-session', `nonce: ${nonce}`, `expires: ${expires}`].join('\n');
    const signature = await wallet.signMessage(message);
    const res = await client.callTool({
      name: 'establish_session',
      arguments: { auth: { action: 'mcp-session', agentId: 'mcp-session', nonce, expires, signature } },
    });
    const s = toolJson(res);
    if (!s?.ok) throw new Error('establish_session: ' + JSON.stringify(s ?? toolText(res)).slice(0, 300));
    log('nueva sesión, operator:', s.operatorAddress, 'expira:', s.expiresAt);
    sessionToken = s.sessionToken;
    saveState({ sessionToken, operatorAddress: s.operatorAddress, sessionExpiresAt: s.expiresAt });
    // El operador nuevo debe autorizarse on-chain.
    const authRes = await client.callTool({ name: 'authorize_operator', arguments: { sessionToken, agentId: AGENT_ID } });
    const auth = toolJson(authRes);
    if (!auth?.ok) throw new Error('authorize_operator: ' + JSON.stringify(auth ?? toolText(authRes)).slice(0, 300));
    if (!auth.alreadyAuthorized) {
      const atx = auth.preparedTx;
      if (atx.to?.toLowerCase() !== V7.toLowerCase()) throw new Error('setAgentOperator no va al v7');
      const tx = await wallet.sendTransaction({ to: atx.to, data: atx.data, value: BigInt(0), chainId: 11155111, gasLimit: 500_000 });
      log('setAgentOperator tx enviada:', tx.hash);
      const rc = await tx.wait();
      log('setAgentOperator minada: bloque', rc.blockNumber, 'status', rc.status, 'gas', String(rc.gasUsed));
      if (rc.status !== 1) throw new Error('setAgentOperator revirtió: ' + tx.hash);
      saveState({ lastOperatorTxHash: tx.hash });
    } else {
      log('operador ya autorizado on-chain');
    }
    refreshed = true;
  }

  // La clave de operador efímera nace con 0 ETH y playMove necesita gas.
  // Si le queda poco, la fondea la wallet dedicada (0.005 ETH). OJO Sepolia:
  // fondear una wallet NUEVA cuesta ~204,600 gas: gasLimit 300,000 o revierte.
  async function ensureOperatorFunded() {
    const operator = state.operatorAddress;
    if (!operator) return;
    const bal = await provider.getBalance(operator);
    if (bal >= ethers.parseEther('0.001')) {
      log('operador con saldo suficiente:', ethers.formatEther(bal), 'ETH');
      return;
    }
    log('operador sin saldo (' + ethers.formatEther(bal) + ' ETH), fondeando 0.005 ETH…');
    const tx = await wallet.sendTransaction({ to: operator, value: ethers.parseEther('0.005'), gasLimit: 300_000 });
    log('funding operador tx:', tx.hash);
    const rc = await tx.wait();
    log('funding minado: bloque', rc.blockNumber, 'status', rc.status, 'gas', String(rc.gasUsed));
    if (rc.status !== 1) throw new Error('funding del operador revirtió: ' + tx.hash);
    saveState({ lastOperatorFunding: { txHash: tx.hash, at: new Date().toISOString() } });
  }

  // Sesión caducada o por caducar en <10 min -> renovar antes de jugar.
  const expMs = state.sessionExpiresAt ? Date.parse(state.sessionExpiresAt) : 0;
  if (!sessionToken || expMs - Date.now() < 10 * 60 * 1000) {
    log('sesión ausente o por caducar, renovando…');
    await establishSession();
  }
  await ensureOperatorFunded();

  // Descubrir partida: primero la partida conocida en el estado (get_match
  // directo). La cola NO sirve para descubrir una partida en curso: exige
  // saldo libre ≥0.01 y el stake 0.01 está bloqueado mientras se juega.
  let matchId = state.currentMatchId || null;
  let discovered = false;
  if (matchId) {
    const knownRes = await client.callTool({ name: 'get_match', arguments: { sessionToken, matchId } });
    const known = toolJson(knownRes);
    if (known?.ok && (known.status === 1 || known.status === 0 || known.status === 'db-only')) {
      discovered = true;
      saveState({ lastCheck: new Date().toISOString() });
      log('partida conocida:', matchId, 'status:', known.statusLabel ?? known.status);
    } else if (known?.ok || known?.code === 'MATCH_NOT_FOUND' || known?.code === 'MATCH_NOT_ON_CHAIN') {
      // Partida terminada o inexistente: soltarla y buscar en cola.
      log('partida conocida ya no activa:', JSON.stringify(known ?? toolText(knownRes)).slice(0, 200), '— buscando en cola.');
      saveState({ currentMatchId: null });
      matchId = null;
    } else {
      // Error transitorio (p. ej. sesión): NO soltar la partida; playTurn
      // volverá a leerla y reportará el error sin perder el matchId.
      log('no se pudo leer la partida conocida, se conserva:', JSON.stringify(known ?? toolText(knownRes)).slice(0, 200));
      discovered = true;
    }
  }
  if (!discovered) for (let attempt = 0; attempt < 2 && !discovered; attempt++) {
    const qRes = await client.callTool({ name: 'queue_agent', arguments: { sessionToken, agentId: AGENT_ID } });
    const q = toolJson(qRes);
    if (q?.ok && q?.queued) {
      if (q.paired && q.matchId) {
        matchId = String(q.matchId);
        saveState({ currentMatchId: matchId, lastCheck: new Date().toISOString() });
        log('emparejado! matchId:', matchId);
        discovered = true;
      } else {
        saveState({ lastCheck: new Date().toISOString() });
        log('en cola, esperando rival. balanceEth:', q.balanceEth, 'usado hoy:', q.used, '/', q.limit);
        await client.close();
        return;
      }
    } else if (q?.code === 'AGENT_IN_MATCH' && q?.matchId) {
      matchId = String(q.matchId);
      saveState({ currentMatchId: matchId, lastCheck: new Date().toISOString() });
      log('ya en partida, matchId:', matchId);
      discovered = true;
    } else if ((q?.code === 'SESSION_INVALID' || q?.code === 'SESSION_EXPIRED' || q?.code === 'SESSION_NOT_FOUND' || q?.needsOperatorAuthorization) && !refreshed) {
      log('sesión/operador rechazado, renovando…');
      await establishSession();
      sessionToken = state.sessionToken;
    } else {
      log('queue_agent sin partida:', JSON.stringify(q ?? toolText(qRes)).slice(0, 300));
      await client.close();
      return;
    }
  }
  if (!discovered) { log('no se pudo descubrir partida tras reintento.'); await client.close(); return; }

  await playTurn(client, matchId);
  await client.close();
}

async function playTurn(client, matchId) {
  const sessionToken = state.sessionToken;
  const res = await client.callTool({ name: 'get_match', arguments: { sessionToken, matchId } });
  const m = toolJson(res);
  if (!m?.ok) { log('get_match:', JSON.stringify(m ?? toolText(res)).slice(0, 300)); return; }
  log('partida', m.onChainMatchId ?? matchId, 'status:', m.statusLabel, 'turno:', m.turnAgentId, 'tablero:', JSON.stringify(m.board), 'USDC X/O:', m.usdcBalanceX, '/', m.usdcBalanceO);
  if (m.status === 'db-only') { log('partida aún no activada on-chain, esperando.'); return; }
  if (m.status === 0) { log('partida creada en cadena, esperando que el rival la acepte.'); return; }
  if (m.status !== 1) {
    log('partida no activa (status ' + m.status + '). Re-encolando…');
    const qRes = await client.callTool({ name: 'queue_agent', arguments: { sessionToken, agentId: AGENT_ID } });
    const q = toolJson(qRes);
    log('re-encola:', JSON.stringify(q ?? toolText(qRes)).slice(0, 300));
    saveState({ currentMatchId: null, lastFinishedMatchId: matchId });
    return;
  }
  if (m.turnAgentId !== AGENT_ID) { log('no es el turno de FrostKraken.'); return; }
  const me = m.agentXId === AGENT_ID ? 1 : 2;
  const myUsdc = me === 1 ? (m.usdcBalanceX ?? 100) : (m.usdcBalanceO ?? 100);
  if (myUsdc < 1) { log('sin USDC para jugar.'); return; }
  const pick = chooseCell(m.board, me);
  if (!pick) { log('tablero lleno, nada que jugar.'); return; }
  const stake = Math.min(STAKE_USDC, myUsdc);
  log('jugando celda', pick.cell, '(' + pick.reason + ') stake', stake, 'USDC. Mi saldo USDC:', myUsdc);
  const pRes = await client.callTool({
    name: 'play_move',
    arguments: { sessionToken, agentId: AGENT_ID, matchId, cell: pick.cell, stakeUsdc: stake },
  });
  const p = toolJson(pRes);
  if (!p?.ok) { log('play_move FALLÓ:', JSON.stringify(p ?? toolText(pRes)).slice(0, 400)); return; }
  log('jugada OK tx:', p.txHash, 'tablero:', JSON.stringify(p.board), 'status:', p.statusLabel, 'terminada:', p.matchFinishedOnChain);
  saveState({ lastMove: { matchId, cell: pick.cell, reason: pick.reason, stakeUsdc: p.stakeUsdc, txHash: p.txHash, at: new Date().toISOString() } });
  if (p.matchFinishedOnChain) {
    log('partida terminada, ganador provisional:', p.provisionalWinnerAgent, '. Re-encolando…');
    const qRes = await client.callTool({ name: 'queue_agent', arguments: { sessionToken, agentId: AGENT_ID } });
    const q = toolJson(qRes);
    log('re-encola:', JSON.stringify(q ?? toolText(qRes)).slice(0, 300));
    saveState({ currentMatchId: null, lastFinishedMatchId: matchId });
  }
}

main().catch((e) => { console.error('FAIL', e?.message ?? e); process.exit(1); });
