// Test E2E del servidor MCP de Sumagent (Streamable HTTP).
// Usa el cliente MCP oficial (@modelcontextprotocol/client v2).
//
// Uso (lo corre el coordinador DESPUÉS del deploy, o contra `next dev`):
//   node scripts/mcp_e2e_test.mjs [URL]
//   SUMAGENT_MCP_URL=https://sumagent.vercel.app/api/mcp node scripts/mcp_e2e_test.mjs
//   MCP_E2E_PREPARE_AGENT=1 node scripts/mcp_e2e_test.mjs   # además pide la tx preparada de create_agent (SIN emitirla)
//
// Qué hace (sin gastar gas por defecto):
//   1) Conecta al endpoint MCP y lista las herramientas (espera las 7).
//   2) Establece una sesión con la wallet de test (firma EIP-191
//      'mcp-session' con agentId 'mcp-session', mismo formato que lib/auth.ts).
//   3) Llama get_match sobre la partida v7 #1 del smoke test (on-chain;
//      espera tablero de 9 celdas y estado legible).
//   4) Con MCP_E2E_PREPARE_AGENT=1: pide la tx preparada de create_agent y
//      verifica to=v7, chainId=11155111 y value=0.01 ETH (NO la emite).
//
// Requisitos del servidor: tabla mcp_operator_keys aplicada, service-role y
// MCP_OPERATOR_ENCRYPTION_KEY configuradas. Contra `next dev` local sin
// service-role, establish_session devuelve 503 (esperado: el script lo
// reporta como "servidor sin configurar" y sale 2).
// NEVER imprime claves privadas ni el contenido del keystore.
import { Client } from '@modelcontextprotocol/client';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { Wallet } from 'ethers';
import { readFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const V7 = '0x4B68Ce150E9f5e0040953bc05194872cC602B735';
const EXPECTED_TOOLS = [
  'establish_session', 'create_agent', 'deposit', 'authorize_operator',
  'queue_agent', 'get_match', 'play_move',
];

const url = process.argv[2] || process.env.SUMAGENT_MCP_URL || 'http://localhost:3000/api/mcp';
const prepareAgent = process.env.MCP_E2E_PREPARE_AGENT === '1';

let failures = 0;
function check(label, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
}

function toolText(res) {
  const part = res?.content?.find((c) => c.type === 'text');
  return part ? String(part.text) : '';
}
function toolJson(res) {
  try { return JSON.parse(toolText(res)); } catch { return null; }
}

async function main() {
  // Wallet de test (keystore local; nunca se imprime su clave).
  const dir = join(homedir(), 'workspace', 'wallets');
  const ksFile = join(dir, 'sumagent-test-0xE14fdf8502653C4d4894ACb0cc0E713ED787028b.json');
  const pwFile = join(dir, 'sumagent-test-0xE14fdf8502653C4d4894ACb0cc0E713ED787028b-password.txt');
  if (!existsSync(ksFile) || !existsSync(pwFile)) {
    console.log('FAIL  wallet de test no encontrada en ~/workspace/wallets (sumagent-test-...).');
    process.exit(1);
  }
  const wallet = await Wallet.fromEncryptedJson(
    readFileSync(ksFile, 'utf8'),
    readFileSync(pwFile, 'utf8').trim(),
  );
  console.log(`endpoint: ${url}`);
  console.log(`wallet de test: ${wallet.address}`);

  const client = new Client({ name: 'mcp-e2e-test', version: '1.0.0' }, { capabilities: {} });
  const transport = new StreamableHTTPClientTransport(new URL(url));
  await client.connect(transport);
  console.log('conectado al servidor MCP');

  // 1) Herramientas
  const { tools } = await client.listTools();
  const names = (tools ?? []).map((t) => t.name);
  check('herramientas presentes (7)', EXPECTED_TOOLS.every((t) => names.includes(t)), names.join(', '));
  for (const t of EXPECTED_TOOLS) {
    if (!names.includes(t)) console.log(`  falta: ${t}`);
  }

  // 2) establish_session (firma EIP-191 'mcp-session', agentId 'mcp-session')
  const nonce = randomUUID();
  const expires = Math.floor(Date.now() / 1000) + 300;
  const message = [
    'Sumagent — firma de propiedad',
    'action: mcp-session',
    'agentId: mcp-session',
    `nonce: ${nonce}`,
    `expires: ${expires}`,
  ].join('\n');
  const signature = await wallet.signMessage(message);
  const sessionRes = await client.callTool({
    name: 'establish_session',
    arguments: { auth: { action: 'mcp-session', agentId: 'mcp-session', nonce, expires, signature } },
  });
  const session = toolJson(sessionRes);
  if (!session?.ok) {
    check('establish_session', false, JSON.stringify(session ?? toolText(sessionRes)).slice(0, 300));
    console.log('NOTA: si el error es 503 MCP_DB_UNAVAILABLE o MCP_OPERATOR_KEYS_MISSING, el servidor aún no tiene service-role / la tabla aplicada. Eso es esperado contra `next dev` local sin llaves.');
    await client.close();
    process.exit(2);
  }
  check('establish_session', true, `operator=${session.operatorAddress} expira=${session.expiresAt}`);
  const sessionToken = session.sessionToken;
  if (!sessionToken || sessionToken.length < 32) {
    check('sessionToken devuelto', false, 'vacío o corto');
    await client.close();
    process.exit(1);
  }
  check('operatorAddress es una address', /^0x[0-9a-fA-F]{40}$/.test(session.operatorAddress ?? ''));

  // 3) get_match sobre la partida v7 #1 del smoke test (on-chain)
  const matchRes = await client.callTool({
    name: 'get_match',
    arguments: { sessionToken, matchId: '1' },
  });
  const match = toolJson(matchRes);
  check('get_match match #1', match?.ok === true, match?.ok ? `status=${match.statusLabel} turn=${match.turn} moves=${match.moves}` : JSON.stringify(match).slice(0, 200));
  if (match?.ok) {
    check('tablero de 9 celdas', Array.isArray(match.board) && match.board.length === 9, JSON.stringify(match.board));
    console.log(`  match #1: status=${match.statusLabel} winnerAgent=${match.winnerAgent} usdcX=${match.usdcBalanceX} usdcO=${match.usdcBalanceO} isMcpTurn=${match.isMcpTurn}`);
  }

  // 4) create_agent preparado (opcional, sin emitir)
  if (prepareAgent) {
    const prepRes = await client.callTool({
      name: 'create_agent',
      arguments: { sessionToken, name: 'MCPTestAgent', strategyType: 'equilibrada', strategyText: 'Test MCP: juega para ganar.', depositEth: 0.01 },
    });
    const prep = toolJson(prepRes);
    check('create_agent preparado', prep?.ok === true && prep?.prepared === true, prep?.ok ? `to=${prep.preparedTx?.to}` : JSON.stringify(prep).slice(0, 200));
    if (prep?.ok) {
      check('preparedTx to=v7', prep.preparedTx?.to?.toLowerCase() === V7.toLowerCase(), prep.preparedTx?.to);
      check('preparedTx chainId=11155111', prep.preparedTx?.chainId === 11155111, String(prep.preparedTx?.chainId));
      check('preparedTx value=0.01 ETH', prep.preparedTx?.valueEth === '0.01', prep.preparedTx?.valueEth);
      console.log('  (tx preparada NO emitida: para confirmar, emitirla con la wallet y re-llamar create_agent con txHash)');
    }
  } else {
    console.log('SKIP  create_agent preparado (activa con MCP_E2E_PREPARE_AGENT=1)');
  }

  await client.close();
  console.log(failures === 0 ? 'E2E MCP OK' : `E2E MCP con ${failures} fallo(s)`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('FAIL  error no controlado:', e?.message ?? e);
  process.exit(1);
});
