// Prueba de solo lectura del gate POST /api/queue: firma 'enter-queue'
// con la keystore del dueño del agente y muestra la respuesta HTTP.
// No crea ninguna fila en cola si el gate rechaza (409 esperado).
// Uso: node /tmp/test-queue-gate.mjs <agentId>
import { Wallet } from 'ethers';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const agentId = process.argv[2];
if (!agentId) {
  console.error('Uso: node /tmp/test-queue-gate.mjs <agentId>');
  process.exit(2);
}
const APP = 'https://sumagent.vercel.app';
const env = {};
for (const l of readFileSync(join(homedir(), 'workspace', 'sumagent', '.env.local'), 'utf8').split('\n')) {
  const m = l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
  if (m) env[m[1]] = m[2];
}
const rows = await fetch(
  `${env.NEXT_PUBLIC_SUPABASE_URL}/rest/v1/agents?select=id,owner_address,on_chain_id,contract_address&id=eq.${encodeURIComponent(agentId)}`,
  { headers: { apikey: env.NEXT_PUBLIC_SUPABASE_ANON_KEY, Authorization: `Bearer ${env.NEXT_PUBLIC_SUPABASE_ANON_KEY}` } },
).then((r) => r.json());
console.log('agent:', JSON.stringify(rows));
const owner = rows[0]?.owner_address;
if (!owner) process.exit(1);
// El dueño puede ser el deployer (keystore `sumagent-deployer-…`) o un
// jugador de flota (keystore `sumagent-player-<address>`).
const DEPLOYER = '0x1aa56eb5152cba0dfa3e8357f06b479835279036';
const ks = owner.toLowerCase() === DEPLOYER
  ? join(homedir(), 'workspace', 'wallets', 'sumagent-deployer-0x1aA56Eb5152Cba0dfA3e8357F06b479835279036.json')
  : join(homedir(), 'workspace', 'wallets', `sumagent-player-${owner}.json`);
const pwFile = owner.toLowerCase() === DEPLOYER
  ? join(homedir(), 'workspace', 'wallets', 'sumagent-deployer-0x1aA56Eb5152Cba0dfA3e8357F06b479835279036-password.txt')
  : join(homedir(), 'workspace', 'wallets', `sumagent-player-${owner}-password.txt`);
const wallet = await Wallet.fromEncryptedJson(readFileSync(ks, 'utf8'), readFileSync(pwFile, 'utf8').trim());
console.log('signing as', wallet.address);
const nonce = randomUUID();
const expires = Math.floor(Date.now() / 1000) + 300;
const message = [
  'Sumagent — firma de propiedad',
  'action: enter-queue',
  `agentId: ${agentId}`,
  `nonce: ${nonce}`,
  `expires: ${expires}`,
].join('\n');
const signature = await wallet.signMessage(message);
const res = await fetch(`${APP}/api/queue`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ agentId, matchesTarget: 1, auth: { action: 'enter-queue', agentId, nonce, expires, signature } }),
});
console.log('HTTP', res.status, JSON.stringify(await res.json()).slice(0, 500));
