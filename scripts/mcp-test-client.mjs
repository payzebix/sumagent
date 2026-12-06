// Cliente MCP mínimo (Streamable HTTP) para pruebas de Sumagent.
// Uso: import { mcpTool, mcpListTools, signSessionAuth, sendPreparedTx } from './mcp-test-client.mjs';
// Solo pruebas en Sepolia: no se usa en producción.
import { randomUUID } from 'node:crypto';

const MCP_URL = process.env.SUMAGENT_MCP_URL || 'https://sumagent.vercel.app/api/mcp';

let initialized = false;

async function mcpRequest(method, params, id) {
  const body = { jsonrpc: '2.0', method, params };
  if (id !== undefined) body.id = id;
  const res = await fetch(MCP_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`MCP HTTP ${res.status}: ${text.slice(0, 300)}`);
  // Las notificaciones (sin id) responden 202 sin cuerpo: nada que parsear.
  if (!text.trim()) return null;
  let payload = null;
  if (text.trim().startsWith('{')) {
    payload = JSON.parse(text);
  } else {
    for (const line of text.split('\n')) {
      const t = line.trim();
      if (t.startsWith('data: ')) {
        try { payload = JSON.parse(t.slice(6)); } catch { /* sigue buscando */ }
      }
    }
  }
  if (!payload) throw new Error(`MCP sin respuesta parseable: ${text.slice(0, 300)}`);
  if (payload.error) throw new Error(`MCP error ${payload.error.code}: ${payload.error.message}`);
  return payload.result;
}

export async function mcpInit() {
  if (initialized) return;
  await mcpRequest('initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'mcp-test-client', version: '1.0.0' },
  }, 1);
  await mcpRequest('notifications/initialized', {});
  initialized = true;
}

export async function mcpListTools() {
  await mcpInit();
  return mcpRequest('tools/list', {}, 2);
}

/** Llama una herramienta MCP y devuelve el JSON del resultado. */
export async function mcpTool(name, args) {
  await mcpInit();
  const result = await mcpRequest('tools/call', { name, arguments: args }, Math.floor(Math.random() * 1e9));
  const text = result?.content?.[0]?.text || '';
  let parsed;
  try { parsed = JSON.parse(text); } catch { parsed = { raw: text }; }
  return { isError: !!result?.isError, ...parsed };
}

/** Firma EIP-191 'mcp-session' (formato exacto de lib/auth.ts, 5 líneas). */
export async function signSessionAuth(wallet) {
  const auth = {
    action: 'mcp-session',
    agentId: 'mcp-session',
    nonce: randomUUID(),
    expires: Math.floor(Date.now() / 1000) + 300,
    signature: '',
  };
  const message = [
    'Sumagent — firma de propiedad',
    `action: ${auth.action}`,
    `agentId: ${auth.agentId}`,
    `nonce: ${auth.nonce}`,
    `expires: ${auth.expires}`,
  ].join('\n');
  auth.signature = await wallet.signMessage(message);
  return auth;
}

/** Envía una tx preparada (to/data/value) y espera el recibo (status 1). */
export async function sendPreparedTx(wallet, preparedTx) {
  const tx = await wallet.sendTransaction({
    to: preparedTx.to,
    data: preparedTx.data,
    value: BigInt(preparedTx.value),
  });
  const receipt = await tx.wait();
  if (!receipt || receipt.status !== 1) throw new Error(`tx revirtió: ${tx.hash}`);
  return tx.hash;
}
