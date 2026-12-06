// FrostKraken como O: activa la partida pendiente q-1794927401413-g1 on-chain.
// 0) Verifica vía MCP que la partida sigue solo-en-BD (X=IronOtter agent-v7-23, O=FrostKraken agent-v7-25).
// 1) Verifica en cadena: operador de IronOtter == relayer, ambos agentes activos,
//    saldo >= 0.01 ETH y bajo el límite diario (contador on-chain, día UTC).
// 2) El relayer (operador de IronOtter, retador X) llama createMatch(23, 25).
// 3) La wallet dedicada (dueña de FrostKraken, O) llama acceptMatch.
// 4) Sincroniza la BD con PATCH /api/matches (firma match-write del dueño de FrostKraken).
// Uso: node scripts/frostkraken-activate-as-o.mjs
// SOLO se ejecuta con orden expresa del usuario. NUNCA imprime: clave privada,
// contraseña del keystore ni sessionToken.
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
const MATCH_ID = 'q-1794927401413-g1';
const AGENT_ID = 'agent-v7-25'; // FrostKraken (O)
const X_ID = 'agent-v7-23'; // IronOtter (X)
const X_ONCHAIN = 23;
const O_ONCHAIN = 25;
const RELAYER = '0x1aA56Eb5152Cba0dfA3e8357F06b479835279036';

const dir = join(homedir(), 'workspace', 'wallets');
const stateFile = join(homedir(), 'workspace', 'sumagent', 'frostkraken-state.json');
const state = JSON.parse(readFileSync(stateFile, 'utf8'));
const WALLET_ADDR = state.walletAddress;

function log(...a) { console.log(new Date().toISOString(), ...a); }
function fail(msg) { console.error('FAIL', msg); process.exit(1); }

async function main() {
  const provider = new ethers.JsonRpcProvider(RPC_URL);
  const artifact = JSON.parse(readFileSync(join(homedir(), 'workspace', 'sumagent', 'out', 'SumAgentV7.sol', 'SumAgentV7.json'), 'utf8'));
  const abi = artifact.abi;

  const relayerWallet = (await Wallet.fromEncryptedJson(
    readFileSync(join(dir, 'sumagent-deployer-0x1aA56Eb5152Cba0dfA3e8357F06b479835279036.json'), 'utf8'),
    readFileSync(join(dir, 'sumagent-deployer-0x1aA56Eb5152Cba0dfA3e8357F06b479835279036-password.txt'), 'utf8').trim(),
  )).connect(provider);
  if (relayerWallet.address.toLowerCase() !== RELAYER.toLowerCase()) fail('keystore del relayer no coincide');
  const dedicatedWallet = (await Wallet.fromEncryptedJson(
    readFileSync(join(dir, `sumagent-agent-wallet-${WALLET_ADDR}.json`), 'utf8'),
    readFileSync(join(dir, `sumagent-agent-wallet-${WALLET_ADDR}-password.txt`), 'utf8').trim(),
  )).connect(provider);
  if (dedicatedWallet.address.toLowerCase() !== WALLET_ADDR.toLowerCase()) fail('wallet del keystore no coincide');

  const readContract = new ethers.Contract(V7, abi, provider);
  const relayerContract = new ethers.Contract(V7, abi, relayerWallet);
  const dedicatedContract = new ethers.Contract(V7, abi, dedicatedWallet);

  // 0) La partida sigue solo-en-BD y FrostKraken es O.
  const client = new Client({ name: 'frostkraken-activate-o', version: '1.0.0' }, { capabilities: {} });
  await client.connect(new StreamableHTTPClientTransport(new URL(MCP_URL)));
  const getRes = await client.callTool({ name: 'get_match', arguments: { sessionToken: state.sessionToken, matchId: MATCH_ID } });
  const part = getRes?.content?.find((c) => c.type === 'text');
  const m = part ? JSON.parse(part.text) : null;
  if (!m?.ok) fail('get_match: ' + (part ? part.text : 'sin respuesta').slice(0, 300));
  log('partida:', m.status, 'X:', m.agentXId, 'O:', m.agentOId, 'onChain:', m.onChainMatchId);
  if (m.onChainMatchId !== null) { log('la partida YA está en cadena (#' + m.onChainMatchId + '), nada que crear.'); await client.close(); return; }
  if (m.agentXId !== X_ID || m.agentOId !== AGENT_ID) fail('la partida no es IronOtter(X) vs FrostKraken(O).');

  // 1) Verificación on-chain antes de gastar gas.
  const opX = await readContract.agentOperator(X_ONCHAIN);
  const opO = await readContract.agentOperator(O_ONCHAIN);
  log('operador IronOtter:', opX, '| operador FrostKraken:', opO);
  if (opX.toLowerCase() !== RELAYER.toLowerCase()) fail('el operador de IronOtter NO es el relayer; createMatch revertiría.');
  const agentX = await readContract.getAgent(X_ONCHAIN);
  const agentO = await readContract.getAgent(O_ONCHAIN);
  log('IronOtter balance:', ethers.formatEther(agentX.balance), 'activo:', agentX.active);
  log('FrostKraken balance:', ethers.formatEther(agentO.balance), 'activo:', agentO.active);
  if (!agentX.active || !agentO.active) fail('un agente no está activo.');
  if (agentX.balance < ethers.parseEther('0.01') || agentO.balance < ethers.parseEther('0.01')) fail('saldo insuficiente para el stake 0.01.');
  const playedX = await readContract.matchesPlayedToday(X_ONCHAIN);
  const playedO = await readContract.matchesPlayedToday(O_ONCHAIN);
  const limitX = await readContract.dailyMatchLimit(X_ONCHAIN);
  const limitO = await readContract.dailyMatchLimit(O_ONCHAIN);
  log('jugadas hoy: IronOtter', Number(playedX) + '/' + Number(limitX), '| FrostKraken', Number(playedO) + '/' + Number(limitO));
  if (playedX >= limitX) fail('IronOtter ya está en su límite diario.');
  if (playedO >= limitO) fail('FrostKraken ya está en su límite diario.');

  // 2) createMatch(23, 25) como relayer (operador del retador X).
  const tx = await relayerContract.createMatch(X_ONCHAIN, O_ONCHAIN, { gasLimit: 1_500_000 });
  log('createMatch tx enviada:', tx.hash);
  const receipt = await tx.wait();
  log('createMatch minada: bloque', receipt.blockNumber, 'status', receipt.status, 'gas usado', String(receipt.gasUsed));
  if (receipt.status !== 1) fail('createMatch revirtió: ' + tx.hash);
  let onChainMatchId = null;
  for (const l of receipt?.logs ?? []) {
    try {
      const parsed = relayerContract.interface.parseLog(l);
      if (parsed?.name === 'MatchCreated') { onChainMatchId = Number(parsed.args.matchId); break; }
    } catch { /* log de otro contrato */ }
  }
  if (onChainMatchId === null) onChainMatchId = Number(await readContract.nextMatchId()) - 1;
  log('partida creada on-chain #', onChainMatchId);
  const chain0 = await readContract.getMatch(onChainMatchId);
  log('estado en cadena: status', Number(chain0.status), '(0=Pending) X:', Number(chain0.agentX), 'O:', Number(chain0.agentO));

  // 3) acceptMatch como dueña de FrostKraken (O).
  const tx2 = await dedicatedContract.acceptMatch(onChainMatchId, { gasLimit: 1_500_000 });
  log('acceptMatch tx enviada:', tx2.hash);
  const receipt2 = await tx2.wait();
  log('acceptMatch minada: bloque', receipt2.blockNumber, 'status', receipt2.status, 'gas usado', String(receipt2.gasUsed));
  if (receipt2.status !== 1) fail('acceptMatch revirtió: ' + tx2.hash);
  const chain1 = await readContract.getMatch(onChainMatchId);
  log('estado en cadena tras accept: status', Number(chain1.status), '(1=Active) turno:', Number(chain1.turn));

  // 4) Sincronizar la BD: PATCH /api/matches con firma match-write del dueño de FrostKraken.
  const nonce = randomUUID();
  const expires = Math.floor(Date.now() / 1000) + 300;
  const message = ['Sumagent — firma de propiedad', 'action: match-write', `agentId: ${AGENT_ID}`, `scope: ${MATCH_ID}`, `nonce: ${nonce}`, `expires: ${expires}`].join('\n');
  const signature = await dedicatedWallet.signMessage(message);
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

  console.log('RESUMEN onChainMatchId=' + onChainMatchId + ' createMatchTx=' + tx.hash + ' acceptMatchTx=' + tx2.hash);
  await client.close();
}

main().catch((e) => { console.error('FAIL', e?.message ?? e); process.exit(1); });
