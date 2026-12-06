// Interruptor del mantenimiento MCP desde la VM.
//
// Uso: node scripts/toggle-mcp-maintenance.mjs on|off
//
// Firma EIP-191 `admin-maintenance` (agentId 'admin', mismo formato de
// 5 líneas que lib/auth.ts) con la keystore del deployer — dueño on-chain
// del contrato v7 — y llama POST /api/admin/maintenance. Imprime el modo
// actual antes y después. Nunca imprime claves ni contraseñas.
import { Wallet } from 'ethers';
import { readFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const APP = process.env.SUMAGENT_APP_URL || 'https://sumagent.vercel.app';

const arg = process.argv[2];
if (arg !== 'on' && arg !== 'off') {
  console.error('Uso: node scripts/toggle-maintenance.mjs on|off');
  process.exit(2);
}
const enabled = arg === 'on';

function loadEnv() {
  const env = { ...process.env };
  const file = join(ROOT, '.env.local');
  if (existsSync(file)) {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m && !(m[1] in env)) env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }
  return env;
}

const env = loadEnv();
const RELAYER_ADDRESS = (env.NEXT_PUBLIC_RELAYER_ADDRESS || '').trim().toLowerCase();
if (!RELAYER_ADDRESS) throw new Error('Falta NEXT_PUBLIC_RELAYER_ADDRESS en .env.local');

const walletsDir = join(homedir(), 'workspace', 'wallets');
const ks = join(walletsDir, 'sumagent-deployer-0x1aA56Eb5152Cba0dfA3e8357F06b479835279036.json');
const pwFile = join(walletsDir, 'sumagent-deployer-0x1aA56Eb5152Cba0dfA3e8357F06b479835279036-password.txt');
const wallet = await Wallet.fromEncryptedJson(readFileSync(ks, 'utf8'), readFileSync(pwFile, 'utf8').trim());
if (wallet.address.toLowerCase() !== RELAYER_ADDRESS) {
  throw new Error(`La keystore no es el dueño: ${wallet.address} != ${RELAYER_ADDRESS}`);
}

const cur = await fetch(`${APP}/api/admin/maintenance`).then((r) => r.json()).catch(() => ({}));
console.log(`mantenimiento MCP actual: ${cur.mcpMaintenance === true ? 'ON' : 'OFF'}`);

const nonce = randomUUID();
const expires = Math.floor(Date.now() / 1000) + 300;
const message = [
  'Sumagent — firma de propiedad',
  'action: admin-maintenance',
  'agentId: admin',
  `nonce: ${nonce}`,
  `expires: ${expires}`,
].join('\n');
const signature = await wallet.signMessage(message);
const res = await fetch(`${APP}/api/admin/maintenance`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    scope: 'mcp',
    enabled,
    auth: { action: 'admin-maintenance', agentId: 'admin', nonce, expires, signature },
  }),
});
const data = await res.json().catch(() => ({}));
if (!res.ok) {
  console.error(`HTTP ${res.status}:`, data.error || JSON.stringify(data));
  process.exit(1);
}
console.log(`mantenimiento MCP: ${data.mcpMaintenance ? 'ON' : 'OFF'}${data.message ? ` — ${data.message}` : ''}`);
