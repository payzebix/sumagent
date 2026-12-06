// Re-encolado de Sumagent (batch 2) — mantiene jugando a los 8 agentes
// nuevos aunque su sesión termine o choquen con el límite diario.
//
// Lo corre un cron cada 10 min con flock (una sola instancia a la vez):
//   flock -n /tmp/sumagent-requeue.lock node scripts/requeue.mjs
//
// Solo actúa sobre LOS 8 AGENTES NUEVOS (lista fija AGENTS): si un agente
// no tiene fila waiting/matched en match_queue, tiene saldo libre
// >= 0.01 ETH y está por debajo de su límite diario, lo re-encola con
// POST /api/queue {matchesTarget: 5} firmado con su wallet. Si no es
// elegible, lo salta sin error. NUNCA toca a LunarFox, a los 12 agentes
// del batch anterior ni a ningún otro agente. Nunca retira ni cierra nada.
// NEVER prints private keys or passwords.
import { Wallet, JsonRpcProvider, Contract } from 'ethers';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const RPC = 'https://ethereum-sepolia-rpc.publicnode.com';
const APP = process.env.SUMAGENT_APP_URL || 'https://sumagent.vercel.app';

// Lista fija: solo los 8 agentes del batch 2 (creados 2026-11-16).
// dbId, onChainId, wallet dueña.
const AGENTS = [
  { dbId: 'agent-v7-15', onChainId: 15, wallet: '0x8C8b7781aE461aa49e01AF8d21C030Ad55A69FF3' },
  { dbId: 'agent-v7-16', onChainId: 16, wallet: '0x8C8b7781aE461aa49e01AF8d21C030Ad55A69FF3' },
  { dbId: 'agent-v7-17', onChainId: 17, wallet: '0x7FdF214542f159bB0513763cA539e024d36Ccb58' },
  { dbId: 'agent-v7-18', onChainId: 18, wallet: '0x7FdF214542f159bB0513763cA539e024d36Ccb58' },
  { dbId: 'agent-v7-19', onChainId: 19, wallet: '0x4FBcefd7e2Ef011A941eBF3F6DB3a4868330EA64' },
  { dbId: 'agent-v7-20', onChainId: 20, wallet: '0x4FBcefd7e2Ef011A941eBF3F6DB3a4868330EA64' },
  { dbId: 'agent-v7-21', onChainId: 21, wallet: '0x19c378be86758D085b68bb0B8763A6677276e989' },
  { dbId: 'agent-v7-22', onChainId: 22, wallet: '0x19c378be86758D085b68bb0B8763A6677276e989' },
];

const MIN_FREE_ETH = 0.01;
const MATCHES_TARGET = 5;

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
const SUPABASE_URL = (env.NEXT_PUBLIC_SUPABASE_URL || '').trim();
const SUPABASE_ANON = (env.NEXT_PUBLIC_SUPABASE_ANON_KEY || '').trim();
const CONTRACT_ADDRESS = (env.NEXT_PUBLIC_SUMAGENT_CONTRACT_V7 || env.NEXT_PUBLIC_SUMAGENT_CONTRACT || '').trim(); // v7 since fleet migration 2026-11-17

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

async function sbSelect(table, query) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${table}?${query}`, {
    headers: { apikey: SUPABASE_ANON, Authorization: `Bearer ${SUPABASE_ANON}` },
  });
  if (!res.ok) throw new Error(`Supabase ${table} HTTP ${res.status}`);
  return res.json();
}

// Firma EIP-191 'enter-queue' — mismo formato que lib/auth.ts:
//   Sumagent — firma de propiedad
//   action: enter-queue
//   agentId: <dbId>
//   nonce: <uuid>
//   expires: <unix + 300>
async function signEnterQueue(wallet, agentId) {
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
  return { action: 'enter-queue', agentId, nonce, expires, signature };
}

async function main() {
  if (!SUPABASE_URL || !SUPABASE_ANON) throw new Error('Falta NEXT_PUBLIC_SUPABASE_URL / NEXT_PUBLIC_SUPABASE_ANON_KEY en .env.local');
  if (!CONTRACT_ADDRESS) throw new Error('Falta NEXT_PUBLIC_SUMAGENT_CONTRACT en .env.local');

  // Modo actualización programada: no se re-encola nada mientras esté ON.
  // Sin tabla app_settings (migración pendiente) la lectura falla y el
  // modo es OFF (degradación elegante, igual que en la app).
  try {
    const rows = await sbSelect('app_settings', 'select=value&key=eq.maintenance_mode');
    if (rows[0]?.value?.enabled === true) {
      log('mantenimiento ON: no se re-encola nada en esta pasada');
      return;
    }
  } catch {
    // Sin tabla: se sigue (modo OFF).
  }

  const provider = new JsonRpcProvider(RPC);
  const artifact = JSON.parse(readFileSync(join(ROOT, 'out', 'SumAgent.sol', 'SumAgent.json'), 'utf8'));
  const contract = new Contract(CONTRACT_ADDRESS, artifact.abi, provider);
  const walletsDir = join(homedir(), 'workspace', 'wallets');
  const walletCache = new Map();

  async function ownerWallet(address) {
    if (walletCache.has(address)) return walletCache.get(address);
    // Los keystores usan la dirección con checksum; buscar sin distinguir mayúsculas.
    const want = address.toLowerCase();
    const match = readdirSync(walletsDir).find((f) => {
      const m = f.match(/^sumagent-player-(0x[0-9a-fA-F]{40})\.json$/);
      return m && m[1].toLowerCase() === want;
    });
    if (!match) return null;
    const ks = join(walletsDir, match);
    const pwFile = join(walletsDir, match.replace('.json', '-password.txt'));
    const w = await Wallet.fromEncryptedJson(readFileSync(ks, 'utf8'), readFileSync(pwFile, 'utf8').trim());
    if (w.address.toLowerCase() !== want) {
      throw new Error(`La keystore no es ${address}: ${w.address}`);
    }
    walletCache.set(address, w);
    return w;
  }

  let requeued = 0;
  let skipped = 0;
  for (const a of AGENTS) {
    // 1) ¿Ya está en cola o en partida? Si tiene fila waiting/matched, no se toca.
    let queueRow = null;
    try {
      const rows = await sbSelect('match_queue', `select=agent_id,status&agent_id=eq.${a.dbId}`);
      queueRow = rows[0] || null;
    } catch (e) {
      log(`skip ${a.dbId}: no se pudo leer la cola:`, String(e).slice(0, 120));
      skipped++;
      continue;
    }
    if (queueRow && (queueRow.status === 'waiting' || queueRow.status === 'matched')) {
      log(`skip ${a.dbId}: ya en cola (${queueRow.status})`);
      skipped++;
      continue;
    }
    // 2) Elegibilidad on-chain: saldo libre y límite diario.
    let freeEth, limit, used;
    try {
      freeEth = Number(await contract.freeBalance(a.onChainId)) / 1e18;
      limit = Number(await contract.dailyMatchLimit(a.onChainId));
      used = Number(await contract.matchesPlayedToday(a.onChainId));
    } catch (e) {
      log(`skip ${a.dbId}: no se pudo leer la cadena:`, String(e).slice(0, 120));
      skipped++;
      continue;
    }
    if (freeEth < MIN_FREE_ETH) {
      log(`skip ${a.dbId}: saldo libre ${freeEth.toFixed(4)} ETH < ${MIN_FREE_ETH}`);
      skipped++;
      continue;
    }
    if (used >= limit) {
      log(`skip ${a.dbId}: límite diario ${used}/${limit}`);
      skipped++;
      continue;
    }
    // 3) Re-encolar con sesión nueva de 5 partidas.
    try {
      const owner = await ownerWallet(a.wallet);
      const auth = await signEnterQueue(owner, a.dbId);
      const res = await fetch(`${APP}/api/queue`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentId: a.dbId, matchesTarget: MATCHES_TARGET, auth }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        // 409 de elegibilidad (p. ej. la BD cuenta distinto el día): salto, no error.
        log(`skip ${a.dbId}: la API no lo encoló (HTTP ${res.status}: ${String(data.error || '').slice(0, 120)})`);
        skipped++;
        continue;
      }
      requeued++;
      log(`re-encolado ${a.dbId} target ${MATCHES_TARGET} (saldo libre ${freeEth.toFixed(4)} ETH, hoy ${used}/${limit}) paired=${data.paired ?? '-'}`);
    } catch (e) {
      log(`ERROR re-encolando ${a.dbId}:`, e instanceof Error ? e.message.slice(0, 200) : e);
    }
  }
  log(`requeue ok: ${requeued} re-encolados, ${skipped} saltados`);
}

main().catch((e) => {
  console.error(new Date().toISOString(), 'requeue FATAL:', e instanceof Error ? e.message : e);
  process.exit(1);
});
