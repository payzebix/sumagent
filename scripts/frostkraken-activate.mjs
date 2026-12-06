// FrostKraken: activa la partida pendiente q-1794924724685-g1 on-chain.
// 1) La wallet dedicada (dueña de FrostKraken, retador X) llama createMatch(25, 24).
// 2) Sincroniza la BD con PATCH /api/matches (firma match-write del dueño).
// 3) Espera a que el relayer acepte como operador de SharpScorpion (O).
// Uso: node scripts/frostkraken-activate.mjs
// NUNCA imprime: clave privada, contraseña del keystore ni sessionToken.
import { Client } from '@modelcontextprotocol/client';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { Wallet, ethers } from 'ethers';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const V7 = '0x4B68Ce150E9f5e0040953bc05194872cC602B735';
const MCP_URL = 'https://sumagent.vercel.app/api/mcp';
const API_URL = 'https://sumagent.vercel.app/api/matches';
const RPC_URL = 'https://ethereum-sepolia-rpc.publicnode.com';
const MATCH_ID = 'q-1794924724685-g1';
const AGENT_ID = 'agent-v7-25';
const X_ONCHAIN = 25;
const O_ONCHAIN = 24;

const dir = join(homedir(), 'workspace', 'wallets');
const stateFile = join(homedir(), 'workspace', 'sumagent', 'frostkraken-state.json');
const state = JSON.parse(readFileSync(stateFile, 'utf8'));
const WALLET_ADDR = state.walletAddress;

const ABI = [
  'function createMatch(uint256 challengerId, uint256 opponentId) returns (uint256 matchId)',
  'function getMatch(uint256 matchId) view returns (tuple(uint128 agentX, uint128 agentO, uint8 turn, uint8 status, uint8 winnerAgent, uint64 lastMoveAt, uint256 escrowDeadline, uint256[9] board, uint8 moves))',
  'function getAgent(uint256 agentId) view returns (tuple(address owner, string name, string strategyURI, bytes32 strategyHash, uint256 balance, uint8 strategyMode, uint64 wins, uint64 losses, uint64 draws, bool active, bool closed))',
  'function nextMatchId() view returns (uint256)',
  'event MatchCreated(uint256 indexed matchId, uint256 indexed challengerId, uint256 indexed opponentId)',
];
function log(...a) { console.log(new Date().toISOString(), ...a); }
function fail(msg) { console.error('FAIL', msg); process.exit(1); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const provider = new ethers.JsonRpcProvider(RPC_URL);
  const wallet = (await Wallet.fromEncryptedJson(
    readFileSync(join(dir, `sumagent-agent-wallet-${WALLET_ADDR}.json`), 'utf8'),
    readFileSync(join(dir, `sumagent-agent-wallet-${WALLET_ADDR}-password.txt`), 'utf8').trim(),
  )).connect(provider);
  if (wallet.address.toLowerCase() !== WALLET_ADDR.toLowerCase()) fail('wallet del keystore no coincide');
  const contract = new ethers.Contract(V7, ABI, wallet);
  const readContract = new ethers.Contract(V7, ABI, provider);

  // 0) Verificar que la partida sigue solo-en-BD y FrostKraken es X.
  const client = new Client({ name: 'frostkraken-activate', version: '1.0.0' }, { capabilities: {} });
  await client.connect(new StreamableHTTPClientTransport(new URL(MCP_URL)));
  const getRes = await client.callTool({ name: 'get_match', arguments: { sessionToken: state.sessionToken, matchId: MATCH_ID } });
  const part = getRes?.content?.find((c) => c.type === 'text');
  const m = part ? JSON.parse(part.text) : null;
  if (!m?.ok) fail('get_match: ' + (part ? part.text : 'sin respuesta').slice(0, 300));
  log('partida:', m.status, 'X:', m.agentXId, 'O:', m.agentOId, 'onChain:', m.onChainMatchId);
  if (m.onChainMatchId !== null) { log('la partida YA está en cadena (#' + m.onChainMatchId + '), nada que crear.'); await client.close(); return; }
  if (m.agentXId !== AGENT_ID) fail('FrostKraken no es X en esta partida; createMatch lo debe llamar el retador.');
  const agent = await readContract.getAgent(X_ONCHAIN);
  log('FrostKraken balance on-chain:', ethers.formatEther(agent.balance), 'activo:', agent.active);
  if (!agent.active) fail('agente no activo');
  if (agent.balance < ethers.parseEther('0.01')) fail('saldo insuficiente para el stake 0.01');

  // 1) createMatch con la wallet dedicada (dueña de X).
  const tx = await contract.createMatch(X_ONCHAIN, O_ONCHAIN, { gasLimit: 1_500_000 });
  log('createMatch tx enviada:', tx.hash);
  const receipt = await tx.wait();
  log('createMatch minada: bloque', receipt.blockNumber, 'status', receipt.status, 'gas usado', String(receipt.gasUsed));
  if (receipt.status !== 1) fail('createMatch revirtió: ' + tx.hash);
  let onChainMatchId = null;
  for (const l of receipt?.logs ?? []) {
    try {
      const parsed = contract.interface.parseLog(l);
      if (parsed?.name === 'MatchCreated') { onChainMatchId = Number(parsed.args.matchId); break; }
    } catch { /* log de otro contrato */ }
  }
  if (onChainMatchId === null) onChainMatchId = Number(await readContract.nextMatchId?.() ?? 0) - 1;
  log('partida creada on-chain #', onChainMatchId);
  const chain0 = await readContract.getMatch(onChainMatchId);
  log('estado en cadena: status', Number(chain0.status), '(0=Pending) X:', Number(chain0.agentX), 'O:', Number(chain0.agentO));

  // 2) Sincronizar la BD: PATCH /api/matches con firma match-write del dueño.
  const nonce = randomUUID();
  const expires = Math.floor(Date.now() / 1000) + 300;
  const message = ['Sumagent — firma de propiedad', 'action: match-write', `agentId: ${AGENT_ID}`, `scope: ${MATCH_ID}`, `nonce: ${nonce}`, `expires: ${expires}`].join('\n');
  const signature = await wallet.signMessage(message);
  const patchRes = await fetch(API_URL, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      matchId: MATCH_ID, status: 'active', onChainMatchId,
      auth: { action: 'match-write', agentId: AGENT_ID, scope: MATCH_ID, nonce, expires, signature },
    }),
  });
  const patchJson = await patchRes.json().catch(() => ({}));
  log('PATCH /api/matches:', patchRes.status, JSON.stringify(patchJson).slice(0, 300));
  if (!patchRes.ok || patchJson.ok !== true) fail('PATCH falló: ' + JSON.stringify(patchJson).slice(0, 300));

  // 3) Esperar a que el relayer acepte (operador de O) — hasta ~5 min.
  for (let i = 0; i < 15; i++) {
    await sleep(20_000);
    const r = await client.callTool({ name: 'get_match', arguments: { sessionToken: state.sessionToken, matchId: MATCH_ID } });
    const p = r?.content?.find((c) => c.type === 'text');
    const mm = p ? JSON.parse(p.text) : null;
    if (mm?.ok) {
      log(`espera accept (${i + 1}/15): status=${mm.status} (${mm.statusLabel}) onChain=#${mm.onChainMatchId} turno=${mm.turnAgentId}`);
      if (mm.status === 1) {
        log('PARTIDA ACTIVA. Turno de FrostKraken:', mm.turnAgentId === AGENT_ID);
        console.log('RESUMEN onChainMatchId=' + mm.onChainMatchId + ' createMatchTx=' + tx.hash);
        await client.close();
        return;
      }
      if (mm.status !== 0) fail('estado inesperado en cadena: ' + mm.status + ' ' + (mm.statusLabel ?? ''));
    }
  }
  fail('el relayer no aceptó la partida en ~5 min; quedó creada on-chain #' + onChainMatchId + ' en Pending. Revisar.');
}

main().catch((e) => { console.error('FAIL', e?.message ?? e); process.exit(1); });
