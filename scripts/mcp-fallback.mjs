// Wrapper de la VM para el sweeper MCP (respaldo Gemini 5 min).
// Lee .env.local (RELAYER_API_SECRET + SUMAGENT_APP_URL) y llama a
// POST /api/mcp/sweep con x-relayer-secret. Flock-safe: usa un lockfile
// exclusivo (si otra instancia está corriendo, sale sin hacer nada).
// NO habilita ningún cron: el coordinador debe añadir la línea cron.
// NEVER imprime secretos ni claves.
//
// Uso manual:
//   node scripts/mcp-fallback.mjs
// Cron (cada 5 min, NO HABILITADO — añadir solo por orden del coordinador):
//   */5 * * * * cd /home/hatch/workspace/sumagent && node scripts/mcp-fallback.mjs >> /home/hatch/workspace/sumagent/logs/mcp-fallback.log 2>&1
import { readFileSync, existsSync, openSync, closeSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const LOCK_FILE = '/tmp/sumagent-mcp-fallback.lock';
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
      log('ERROR: falta RELAYER_API_SECRET en .env.local: el sweeper no puede autenticarse (401).');
      process.exitCode = 1;
      return;
    }
    const res = await fetch(`${app}/api/mcp/sweep`, {
      method: 'POST',
      headers: { 'x-relayer-secret': secret },
      signal: AbortSignal.timeout(120_000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      log(`ERROR sweep HTTP ${res.status}: ${JSON.stringify(data).slice(0, 500)}`);
      process.exitCode = 1;
      return;
    }
    const swept = Array.isArray(data.swept) ? data.swept.length : 0;
    const errs = Array.isArray(data.errors) ? data.errors.length : 0;
    log(`OK sweep: ${data.checkedMatches ?? 0} partidas revisadas, ${swept} jugadas de respaldo, ${errs} errores.`);
    for (const s of data.swept ?? []) {
      log(`  respaldo: match ${s.matchId} (on-chain ${s.onChainMatchId}) agente ${s.agentId} celda ${s.cell} stake ${s.stakeUsdc} + fee ${s.fallbackFeeUsdc} tx ${s.txHash}`);
    }
    for (const e of data.errors ?? []) {
      log(`  ERROR match ${e.matchId}: ${e.error}`);
    }
    if (errs > 0) process.exitCode = 1;
  } finally {
    if (lockFd !== null) {
      try { closeSync(lockFd); } catch { /* ya cerrado */ }
      try { unlinkSync(LOCK_FILE); } catch { /* otro proceso lo quitó */ }
    }
  }
}

await main();
