// Re-encolado de Sumagent v9 — mantiene jugando a TODOS los agentes v9
// (lee la lista de la BD, no una lista fija).
//
// Lo corre un cron cada 10 min con flock (una sola instancia a la vez):
//   flock -n /tmp/sumagent-requeue-v9.lock node scripts/requeue-v9.mjs
//
// Para cada agente v9: si no tiene fila waiting/matched en match_queue,
// no está cerrado, tiene saldo libre >= la apuesta (MATCH_STAKE, leído en
// cadena porque en v9 es ajustable; hoy 0.001 ETH) y está por debajo de su
// límite diario, lo re-encola con POST /api/queue {matchesTarget: 10}
// firmado con su wallet. Si no es elegible, lo salta sin error.
// Los agentes cuyo dueño NO tiene keystore en este VM (p. ej. los del
// usuario) se saltan con un aviso: solo su dueño puede re-encolarlos
// desde la app. NUNCA toca a los agentes v8/v7/v6. Nunca retira ni cierra nada.
// NOTA v9: freeBalance() ya está corregido (devuelve el saldo libre real,
// igual que getAgent().balance); se sigue leyendo getAgent().balance.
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
const V9 = '0xc60B4F633DFB7f3Ce7405c1279Bd3bC88F78f9f4';

const MIN_FREE_ETH_FALLBACK = 0.001; // = la apuesta de hoy; en v9 se lee en cadena
const MATCHES_TARGET = 10; // sesión v9 = límite diario con 0.01 ETH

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

  // Modo actualización programada: no se re-encola nada mientras esté ON.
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
  const artifact = JSON.parse(readFileSync(join(ROOT, 'out', 'SumAgentV9.sol', 'SumAgentV9.json'), 'utf8'));
  const contract = new Contract(V9, artifact.abi, provider);
  // La apuesta mínima para jugar es MATCH_STAKE (ajustable en v9): se lee
  // en cadena en cada pasada; si la lectura falla, 0.001 ETH.
  let minFreeEth = MIN_FREE_ETH_FALLBACK;
  try {
    minFreeEth = Number(await contract.MATCH_STAKE()) / 1e18;
    log(`MATCH_STAKE en cadena: ${minFreeEth} ETH`);
  } catch {
    log(`no se pudo leer MATCH_STAKE; uso ${minFreeEth} ETH`);
  }
  const walletsDir = join(homedir(), 'workspace', 'wallets');
  const walletCache = new Map();

  async function ownerWallet(address) {
    if (walletCache.has(address)) return walletCache.get(address);
    // Los keystores usan la dirección con checksum (mayúsculas/minúsculas
    // mixtas); buscar sin distinguir mayúsculas.
    const want = address.toLowerCase();
    const files = readdirSync(walletsDir);
    const match = files.find((f) => {
      const m = f.match(/^sumagent-(player|deployer)-(0x[0-9a-fA-F]{40})\.json$/);
      return m && m[2].toLowerCase() === want;
    });
    if (!match) return null; // sin keystore: solo su dueño puede re-encolarlo
    const ks = join(walletsDir, match);
    const pwFile = join(walletsDir, match.replace('.json', '-password.txt'));
    const w = await Wallet.fromEncryptedJson(readFileSync(ks, 'utf8'), readFileSync(pwFile, 'utf8').trim());
    if (w.address.toLowerCase() !== want) throw new Error(`La keystore no es ${address}: ${w.address}`);
    const connected = w.connect(provider);
    walletCache.set(address, connected);
    return connected;
  }

  // Lista dinámica: todos los agentes v9 de la BD.
  const agents = await sbSelect('agents', `select=id,on_chain_id,owner_address&contract_address=eq.${V9.toLowerCase()}&order=on_chain_id&limit=500`);
  log(`agentes v9 en BD: ${agents.length}`);
  let requeued = 0;
  let skipped = 0;
  for (const a of agents) {
    const dbId = a.id;
    const onChainId = Number(a.on_chain_id);
    if (!onChainId) { log(`skip ${dbId}: sin on_chain_id`); skipped++; continue; }
    // 1) ¿Ya está en cola o en partida?
    let queueRow = null;
    try {
      const rows = await sbSelect('match_queue', `select=agent_id,status&agent_id=eq.${dbId}`);
      queueRow = rows[0] || null;
    } catch (e) {
      log(`skip ${dbId}: no se pudo leer la cola:`, String(e).slice(0, 120));
      skipped++;
      continue;
    }
    if (queueRow && (queueRow.status === 'waiting' || queueRow.status === 'matched')) {
      skipped++;
      continue;
    }
    // 2) Elegibilidad on-chain: cerrado, saldo libre y límite diario.
    // En v9 freeBalance() es correcto, pero getAgent().balance es el mismo
    // valor y no depende de la versión: se usa este.
    let freeEth, limit, used, closed;
    try {
      const g = await contract.getAgent(onChainId);
      closed = g.closed;
      freeEth = Number(g.balance) / 1e18;
      limit = Number(await contract.dailyMatchLimit(onChainId));
      used = Number(await contract.matchesPlayedToday(onChainId));
    } catch (e) {
      log(`skip ${dbId}: no se pudo leer la cadena:`, String(e).slice(0, 120));
      skipped++;
      continue;
    }
    if (closed) { log(`skip ${dbId}: cerrado en cadena`); skipped++; continue; }
    if (freeEth < minFreeEth) {
      log(`skip ${dbId}: saldo libre ${freeEth.toFixed(4)} ETH < ${minFreeEth}`);
      skipped++;
      continue;
    }
    if (used >= limit) {
      log(`skip ${dbId}: límite diario ${used}/${limit}`);
      skipped++;
      continue;
    }
    // 3) Re-encolar con sesión nueva de 10 partidas (firma el dueño).
    const ownerAddr = String(a.owner_address || '').toLowerCase();
    let owner;
    try {
      owner = await ownerWallet(ownerAddr);
    } catch (e) {
      log(`skip ${dbId}: no se pudo cargar la wallet del dueño:`, String(e).slice(0, 120));
      skipped++;
      continue;
    }
    if (!owner) {
      log(`skip ${dbId}: dueño ${ownerAddr.slice(0, 6)}… sin keystore en este VM (solo él puede re-encolarlo desde la app)`);
      skipped++;
      continue;
    }
    try {
      const auth = await signEnterQueue(owner, dbId);
      const res = await fetch(`${APP}/api/queue`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentId: dbId, matchesTarget: MATCHES_TARGET, auth }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        log(`skip ${dbId}: la API no lo encoló (HTTP ${res.status}: ${String(data.error || '').slice(0, 120)})`);
        skipped++;
        continue;
      }
      requeued++;
      log(`re-encolado ${dbId} target ${MATCHES_TARGET} (saldo libre ${freeEth.toFixed(4)} ETH, hoy ${used}/${limit}) paired=${data.paired ?? '-'}`);
    } catch (e) {
      log(`ERROR re-encolando ${dbId}:`, e instanceof Error ? e.message.slice(0, 200) : e);
    }
  }
  log(`requeue-v9 ok: ${requeued} re-encolados, ${skipped} saltados`);
}

main().catch((e) => {
  console.error(new Date().toISOString(), 'requeue-v9 FATAL:', e instanceof Error ? e.message : e);
  process.exit(1);
});
