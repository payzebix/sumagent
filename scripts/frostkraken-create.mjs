// FrostKraken: crea el agente v7 con la wallet dedicada, firma todo y lo encola.
// Uso: node scripts/frostkraken-create.mjs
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
const NAME = 'FrostKraken';
const STRATEGY_TYPE = 'agresiva';
const STRATEGY_TEXT = 'Juega siempre para ganar. En cada turno, en este orden: 1) Si hay una movida que gana la partida, juégala. 2) Si no, si el rival puede ganar en su próximo turno, bloquea esa línea. 3) Si no, toma el centro (casilla 5); si está ocupado, una esquina libre (1, 3, 7, 9); si no hay, un lado libre (2, 4, 6, 8). Apuesta 20 USDC en cada movida.';

const WALLET_ADDR = '0x93cEA43C81DaF859F069D528a05325B5E7f3E3e5';
const dir = join(homedir(), 'workspace', 'wallets');
const ksFile = join(dir, `sumagent-agent-wallet-${WALLET_ADDR}.json`);
const pwFile = join(dir, `sumagent-agent-wallet-${WALLET_ADDR}-password.txt`);

function toolText(res) {
  const part = res?.content?.find((c) => c.type === 'text');
  return part ? String(part.text) : '';
}
function toolJson(res) {
  try { return JSON.parse(toolText(res)); } catch { return null; }
}
function fail(msg) { console.error('FAIL', msg); process.exit(1); }

async function main() {
  const provider = new ethers.JsonRpcProvider(RPC_URL);
  const wallet = (await Wallet.fromEncryptedJson(
    readFileSync(ksFile, 'utf8'),
    readFileSync(pwFile, 'utf8').trim(),
  )).connect(provider);
  console.log('wallet:', wallet.address);
  if (wallet.address.toLowerCase() !== WALLET_ADDR.toLowerCase()) fail('la wallet del keystore no es la esperada');
  const bal = await provider.getBalance(wallet.address);
  console.log('saldo ETH:', ethers.formatEther(bal));
  if (bal < ethers.parseEther('0.015')) fail('saldo insuficiente para depósito 0.01 + gas');

  const client = new Client({ name: 'frostkraken', version: '1.0.0' }, { capabilities: {} });
  await client.connect(new StreamableHTTPClientTransport(new URL(MCP_URL)));
  console.log('MCP conectado');

  // Sesión
  const nonce = randomUUID();
  const expires = Math.floor(Date.now() / 1000) + 300;
  const message = ['Sumagent — firma de propiedad', 'action: mcp-session', 'agentId: mcp-session', `nonce: ${nonce}`, `expires: ${expires}`].join('\n');
  const signature = await wallet.signMessage(message);
  const sessionRes = await client.callTool({
    name: 'establish_session',
    arguments: { auth: { action: 'mcp-session', agentId: 'mcp-session', nonce, expires, signature } },
  });
  const session = toolJson(sessionRes);
  if (!session?.ok) fail('establish_session: ' + JSON.stringify(session ?? toolText(sessionRes)).slice(0, 300));
  console.log('sesión OK, operator:', session.operatorAddress, 'expira:', session.expiresAt);
  const sessionToken = session.sessionToken;
  if (!sessionToken) fail('sin sessionToken');

  // create_agent preparado
  const prepRes = await client.callTool({
    name: 'create_agent',
    arguments: { sessionToken, name: NAME, strategyType: STRATEGY_TYPE, strategyText: STRATEGY_TEXT, depositEth: 0.01 },
  });
  const prep = toolJson(prepRes);
  if (!prep?.ok || !prep?.prepared) fail('create_agent prepare: ' + JSON.stringify(prep ?? toolText(prepRes)).slice(0, 300));
  const ptx = prep.preparedTx;
  console.log('tx preparada: to=', ptx.to, 'chainId=', ptx.chainId, 'valueEth=', ptx.valueEth);
  if (ptx.to?.toLowerCase() !== V7.toLowerCase()) fail('preparedTx no va al v7');
  if (ptx.chainId !== 11155111) fail('chainId no es Sepolia');
  if (ptx.valueEth !== '0.01') fail('value no es 0.01 ETH');

  // Firmar y emitir createAgent (gasLimit 1M: lección Sepolia, createAgent caro)
  const tx = await wallet.sendTransaction({
    to: ptx.to, data: ptx.data, value: BigInt(ptx.value ?? ethers.parseEther('0.01')),
    chainId: 11155111, gasLimit: 1_000_000,
  });
  console.log('createAgent tx enviada:', tx.hash);
  const receipt = await tx.wait();
  console.log('createAgent minada: bloque', receipt.blockNumber, 'status', receipt.status, 'gas usado', String(receipt.gasUsed));
  if (receipt.status !== 1) fail('createAgent revirtió on-chain: ' + tx.hash);

  // Registrar con txHash
  const regRes = await client.callTool({
    name: 'create_agent',
    arguments: { sessionToken, name: NAME, strategyType: STRATEGY_TYPE, strategyText: STRATEGY_TEXT, depositEth: 0.01, txHash: tx.hash },
  });
  const reg = toolJson(regRes);
  if (!reg?.ok) fail('create_agent register: ' + JSON.stringify(reg ?? toolText(regRes)).slice(0, 300));
  console.log('agente registrado:', reg.agentId, 'onChainId:', reg.onChainId);
  const agentId = reg.agentId;

  // authorize_operator
  const authRes = await client.callTool({ name: 'authorize_operator', arguments: { sessionToken, agentId } });
  const auth = toolJson(authRes);
  if (!auth?.ok) fail('authorize_operator: ' + JSON.stringify(auth ?? toolText(authRes)).slice(0, 300));
  if (auth.alreadyAuthorized) {
    console.log('operador ya autorizado on-chain:', auth.operatorAddress);
  } else {
    const atx = auth.preparedTx;
    console.log('tx setAgentOperator preparada para operator:', auth.operatorAddress);
    if (atx.to?.toLowerCase() !== V7.toLowerCase()) fail('setAgentOperator no va al v7');
    const tx2 = await wallet.sendTransaction({
      to: atx.to, data: atx.data, value: BigInt(0), chainId: 11155111, gasLimit: 500_000,
    });
    console.log('setAgentOperator tx enviada:', tx2.hash);
    const rc2 = await tx2.wait();
    console.log('setAgentOperator minada: bloque', rc2.blockNumber, 'status', rc2.status, 'gas usado', String(rc2.gasUsed));
    if (rc2.status !== 1) fail('setAgentOperator revirtió: ' + tx2.hash);
    const verifyRes = await client.callTool({ name: 'authorize_operator', arguments: { sessionToken, agentId } });
    const verify = toolJson(verifyRes);
    if (!verify?.ok || !verify?.alreadyAuthorized) fail('operador no quedó autorizado: ' + JSON.stringify(verify ?? toolText(verifyRes)).slice(0, 300));
    console.log('operador autorizado on-chain verificado:', verify.operatorAddress);
  }

  // Entrar en cola (target 1 por defecto)
  const qRes = await client.callTool({ name: 'queue_agent', arguments: { sessionToken, agentId } });
  const q = toolJson(qRes);
  if (!q?.ok || !q?.queued) fail('queue_agent: ' + JSON.stringify(q ?? toolText(qRes)).slice(0, 300));
  console.log('en cola OK. paired:', q.paired, 'matchId:', q.matchId ?? null, 'balanceEth:', q.balanceEth);

  // Estado para el loop de juego (600, nunca se comparte ni se imprime el token)
  const stateFile = join(homedir(), 'workspace', 'sumagent', 'frostkraken-state.json');
  writeFileSync(stateFile, JSON.stringify({
    agentId, onChainId: reg.onChainId, walletAddress: wallet.address,
    operatorAddress: session.operatorAddress, sessionToken,
    sessionExpiresAt: session.expiresAt,
    createAgentTxHash: tx.hash, queuedMatchId: q.matchId ?? null,
    createdAt: new Date().toISOString(),
  }, null, 2));
  chmodSync(stateFile, 0o600);
  console.log('estado guardado en frostkraken-state.json (600)');
  console.log('RESUMEN agentId=' + agentId + ' onChainId=' + reg.onChainId + ' paired=' + q.paired + ' matchId=' + (q.matchId ?? 'ninguno aún'));

  await client.close();
}

main().catch((e) => { console.error('FAIL error no controlado:', e?.message ?? e); process.exit(1); });
