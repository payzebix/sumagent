// Reclamador de timeouts SOLO para partidas v7 'usdc_finished'.
// (Ámbito estrecho y separado del relayer: el relayer NUNCA reclama
// timeouts — regla vigente, sin cambios.)
//
// Una partida v7 que terminó por USDC queda 'usdc_finished' en BD y
// Active en cadena: el ETH (0.01 por agente) solo se libera cuando el
// RIVAL del jugador en turno reclama el timeout (10 min, MOVE_TIMEOUT),
// y la partida pasa a Escrowed para la auditoría. Este script reclama
// ÚNICAMENTE esas partidas y ÚNICAMENTE cuando el relayer (deployer) es
// el operador en cadena del RIVAL (los agentes MCP tienen como operador
// su session key, no el relayer: esos NO se tocan, los reclama su dueño
// en la arena). No escribe en Supabase: el relayer ve el Escrowed en la
// próxima pasada (bucle 2b) y corre auditoría → settleMatch → PATCH
// finished. No se reencola nada aquí.
//
// Uso con flock (una sola instancia):
//   flock -n /tmp/sumagent-claim-usdc-v7.lock node scripts/claim_usdc_timeouts_v7.mjs
// NO hay ningún cron habilitado para este script: activarlo es una
// decisión pendiente del coordinador/usuario (ver línea del cron al final).
// NEVER prints private keys or passwords.
import { Wallet, JsonRpcProvider, Contract } from 'ethers';
import { readFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const RPC = 'https://ethereum-sepolia-rpc.publicnode.com';
const V7_ADDRESS = '0x4B68Ce150E9f5e0040953bc05194872cC602B735';
const CLAIM_GAS_LIMIT = 500_000; // claimTimeout medido ≤~283k en v7; margen amplio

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
const RELAYER_ADDRESS = (env.NEXT_PUBLIC_RELAYER_ADDRESS || '').trim().toLowerCase();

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

async function main() {
  if (!SUPABASE_URL || !SUPABASE_ANON) throw new Error('Falta NEXT_PUBLIC_SUPABASE_URL / NEXT_PUBLIC_SUPABASE_ANON_KEY en .env.local');
  if (!RELAYER_ADDRESS) throw new Error('Falta NEXT_PUBLIC_RELAYER_ADDRESS en .env.local');

  const walletsDir = join(homedir(), 'workspace', 'wallets');
  const ks = join(walletsDir, 'sumagent-deployer-0x1aA56Eb5152Cba0dfA3e8357F06b479835279036.json');
  const pwFile = join(walletsDir, 'sumagent-deployer-0x1aA56Eb5152Cba0dfA3e8357F06b479835279036-password.txt');
  const provider = new JsonRpcProvider(RPC);
  const wallet = (await Wallet.fromEncryptedJson(readFileSync(ks, 'utf8'), readFileSync(pwFile, 'utf8').trim())).connect(provider);
  if (wallet.address.toLowerCase() !== RELAYER_ADDRESS) {
    throw new Error(`La keystore no es el relayer: ${wallet.address} != ${RELAYER_ADDRESS}`);
  }
  const artifact = JSON.parse(readFileSync(join(ROOT, 'out', 'SumAgentV7.sol', 'SumAgentV7.json'), 'utf8'));
  const contract = new Contract(V7_ADDRESS, artifact.abi, wallet);
  const readContract = new Contract(V7_ADDRESS, artifact.abi, provider);
  const moveTimeoutSec = Number(await readContract.MOVE_TIMEOUT());
  log(`claim_usdc_timeouts_v7 relayer ${wallet.address} v7 ${V7_ADDRESS} MOVE_TIMEOUT ${moveTimeoutSec}s`);

  const agentCache = new Map();
  async function agentRow(dbId) {
    if (agentCache.has(dbId)) return agentCache.get(dbId);
    const rows = await sbSelect('agents', `select=id,on_chain_id,contract_address&id=eq.${encodeURIComponent(dbId)}`);
    const row = rows[0] || null;
    agentCache.set(dbId, row);
    return row;
  }

  const rows = await sbSelect(
    'matches',
    'select=id,agent_x_id,agent_o_id,status,on_chain_match_id&status=eq.usdc_finished&on_chain_match_id=not.is.null&order=created_at.asc&limit=20',
  );
  let claimed = 0;
  let skipped = 0;
  for (const m of rows) {
    const onChainId = Number(m.on_chain_match_id);
    let chain;
    try {
      chain = await readContract.getMatch(onChainId);
    } catch (e) {
      log(`skip ${m.id}: no se lee la partida #${onChainId}:`, e instanceof Error ? e.message.slice(0, 120) : e);
      skipped++;
      continue;
    }
    if (Number(chain.status) !== 1) {
      // Ya no está Active (en escrow, liquidada o cancelada): nada que reclamar.
      skipped++;
      continue;
    }
    const nowSec = Math.floor(Date.now() / 1000);
    const lastMoveAt = Number(chain.lastMoveAt);
    if (nowSec < lastMoveAt + moveTimeoutSec) {
      log(`skip ${m.id} #${onChainId}: timeout en ${lastMoveAt + moveTimeoutSec - nowSec}s`);
      skipped++;
      continue;
    }
    // El ganador del timeout es el RIVAL del jugador en turno (el que
    // estaba esperando la jugada). Solo ese rival (o su operador) reclama.
    const turn = Number(chain.turn);
    const rivalDbId = turn === 1 ? m.agent_o_id : m.agent_x_id;
    const rival = await agentRow(rivalDbId);
    if (!rival?.on_chain_id) { log(`skip ${m.id}: sin on_chain_id del rival`); skipped++; continue; }
    if (typeof rival.contract_address === 'string' && rival.contract_address.trim()
      && rival.contract_address.trim().toLowerCase() !== V7_ADDRESS.toLowerCase()) {
      log(`skip ${m.id}: el rival no está en v7 (${rival.contract_address})`);
      skipped++;
      continue;
    }
    let operator = null;
    try {
      operator = String(await readContract.agentOperator(rival.on_chain_id)).toLowerCase();
    } catch {
      operator = null;
    }
    if (operator !== RELAYER_ADDRESS) {
      // Operador session key (MCP) u otro: NO se reclama; lo decide su dueño.
      log(`skip ${m.id} #${onChainId}: el operador del rival no es el relayer (${operator ?? '?'})`);
      skipped++;
      continue;
    }
    try {
      const tx = await contract.claimTimeout(onChainId, { gasLimit: CLAIM_GAS_LIMIT });
      const receipt = await tx.wait();
      log(`reclamado timeout ${m.id} #${onChainId} rival ${rivalDbId} tx ${tx.hash} bloque ${receipt?.blockNumber}`);
      claimed++;
    } catch (e) {
      log(`ERROR reclamando ${m.id}:`, e instanceof Error ? e.message.slice(0, 200) : e);
      skipped++;
    }
  }
  log(`claim_usdc_timeouts_v7 ok: ${claimed} reclamados, ${skipped} saltados`);
}

main().catch((e) => {
  console.error(new Date().toISOString(), 'claim_usdc_timeouts_v7 FATAL:', e instanceof Error ? e.message : e);
  process.exit(1);
});

// CRON PROPUESTO (NO habilitado — pendiente de decisión del coordinador):
//   */5 * * * * flock -n /tmp/sumagent-claim-usdc-v7.lock node /home/hatch/workspace/sumagent/scripts/claim_usdc_timeouts_v7.mjs >> /tmp/sumagent-claim-usdc-v7.log 2>&1
// Cada 5 min: los timeouts de 10 min se reclaman con ≤5 min de retraso
// tras vencer. Sin este cron, las partidas 'usdc_finished' se quedan
// Active en cadena hasta que el dueño reclame el timeout en la arena.
