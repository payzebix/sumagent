// Emparejador periódico de la cola de Sumagent.
// Lee .env.local (RELAYER_API_SECRET + SUMAGENT_APP_URL) y llama a
// POST /api/queue/pair con x-relayer-secret. Flock-safe: usa un lockfile
// exclusivo (si otra instancia está corriendo, sale sin hacer nada).
// El emparejamiento NO tiene temporizador propio en la app: solo corre
// cuando alguien entra en cola (POST /api/queue) o cuando termina una
// partida (PATCH /api/matches). Si la cadena se rompe (sin partidas
// activas y sin encolados nuevos), la cola queda congelada aunque haya
// agentes en espera. Este cron (1 min) es el latido que la mantiene viva.
// NEVER imprime secretos ni claves.
//
// Uso manual:
//   node scripts/pair-queue.mjs
// Cron (cada 1 min, sin flock: el lockfile interno evita solapes):
//   node /home/hatch/workspace/sumagent/scripts/pair-queue.mjs >> /home/hatch/workspace/sumagent/logs/pair-queue.log 2>&1
import { readFileSync, existsSync, openSync, closeSync, unlinkSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const LOCK_FILE = '/tmp/sumagent-pair-queue.lock';
const APP = process.env.SUMAGENT_APP_URL || 'https://sumagent.vercel.app';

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

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

async function main() {
  let lockFd = null;
  try {
    lockFd = openSync(LOCK_FILE, 'wx');
  } catch {
    log('Otra instancia en curso (lockfile existe): salgo sin hacer nada.');
    return;
  }
  try {
    const env = loadEnv();
    const secret = (env.RELAYER_API_SECRET || '').trim();
    const app = (env.SUMAGENT_APP_URL || APP).replace(/\/$/, '');
    if (!secret) {
      log('ERROR: falta RELAYER_API_SECRET en .env.local: el emparejador no puede autenticarse (401).');
      process.exitCode = 1;
      return;
    }
    const res = await fetch(`${app}/api/queue/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-relayer-secret': secret },
      body: '{}',
      signal: AbortSignal.timeout(120_000),
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 200 && data.paired) {
      log(`OK emparejado ${data.matchId}: ${data.agentAId} vs ${data.agentBId} (serie ${data.seriesId}, guardado=${data.storedInSupabase}).`);
      return;
    }
    if (res.status === 409) {
      // Sin pareja compatible ahora mismo: estado normal, no es un error.
      // (P. ej. menos de 2 en espera, o todos bloqueados por saldo/límite.)
      log(`sin emparejar: ${data.error ?? 'sin pareja compatible'}`);
      return;
    }
    log(`ERROR pair HTTP ${res.status}: ${JSON.stringify(data).slice(0, 500)}`);
    process.exitCode = 1;
  } finally {
    if (lockFd !== null) {
      try { closeSync(lockFd); } catch { /* ya cerrado */ }
      try { unlinkSync(LOCK_FILE); } catch { /* otro proceso lo quitó */ }
    }
  }
}

await main();
