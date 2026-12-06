// Reclamador de timeouts SOLO para partidas v9 'usdc_finished'.
// (Ámbito estrecho y separado del relayer: el relayer NUNCA reclama
// timeouts — regla vigente, sin cambios.)
//
// Una partida v9 que terminó por USDC queda 'usdc_finished' en BD y
// Active en cadena: el ETH (0.001 por agente en v9) solo se libera cuando el
// RIVAL del jugador en turno reclama el timeout (MOVE_TIMEOUT, leído en
// cadena porque en v9 es ajustable; hoy 10 min), y la partida pasa a
// Escrowed para la auditoría. Este script reclama ÚNICAMENTE esas
// partidas y ÚNICAMENTE cuando el relayer que lo ejecuta es el operador en
// cadena del RIVAL (los agentes MCP tienen como operador su session key,
// no un relayer: esos NO se tocan, los reclama su dueño en la arena). No
// escribe en Supabase: el relayer ve el Escrowed en la próxima pasada
// (bucle 2b) y corre auditoría → settleMatch → PATCH finished. No se
// reencola nada aquí.
//
// Config por instancia (igual que relayer.mjs):
//   RELAYER_KEYSTORE: nombre del keystore en ~/workspace/wallets/
//     (por defecto: el del deployer/relayer 1)
//   RELAYER_ADDRESS: dirección del relayer que ejecuta
//     (por defecto: NEXT_PUBLIC_RELAYER_ADDRESS)
//   DRY_RUN=1: solo informa qué reclamaría, no envía transacciones.
// Cada relayer corre su propia instancia con su keystore: R1 (deployer),
// R2 y R3. Ámbito idéntico al reclamador v8 (misma excepción acotada que
// el usuario aprobó para v7 el 2026-11-17 y extendió a v8/R1 y v8/R2+R3
// el 2026-11-18: solo usdc_finished, solo operador del rival, solo
// pasado el timeout, sin escribir en BD).
// NEVER prints private keys or passwords.
import { Wallet, JsonRpcProvider, Contract } from 'ethers';
import { readFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const RPC = 'https://ethereum-sepolia-rpc.publicnode.com';
const V9_ADDRESS = '0xc60B4F633DFB7f3Ce7405c1279Bd3bC88F78f9f4';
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
const RELAYER_ADDRESS = (env.RELAYER_ADDRESS || env.NEXT_PUBLIC_RELAYER_ADDRESS || '').trim().toLowerCase();
const RELAYER_KEYSTORE = (env.RELAYER_KEYSTORE || 'sumagent-deployer-0x1aA56Eb5152Cba0dfA3e8357F06b479835279036.json').trim();
const DRY_RUN = env.DRY_RUN === '1' || process.argv.includes('--dry-run');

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
  const ks = join(walletsDir, RELAYER_KEYSTORE);
  const pwFile = ks.replace(/\.json$/, '-password.txt');
  const provider = new JsonRpcProvider(RPC);
  const wallet = (await Wallet.fromEncryptedJson(readFileSync(ks, 'utf8'), readFileSync(pwFile, 'utf8').trim())).connect(provider);
  if (wallet.address.toLowerCase() !== RELAYER_ADDRESS) {
    throw new Error(`La keystore no es el relayer: ${wallet.address} != ${RELAYER_ADDRESS}`);
  }
  const artifact = JSON.parse(readFileSync(join(ROOT, 'out', 'SumAgentV9.sol', 'SumAgentV9.json'), 'utf8'));
  const contract = new Contract(V9_ADDRESS, artifact.abi, wallet);
  const readContract = new Contract(V9_ADDRESS, artifact.abi, provider);
  // MOVE_TIMEOUT es ajustable en v9: se lee en cadena en cada pasada.
  const moveTimeoutSec = Number(await readContract.MOVE_TIMEOUT());
  log(`claim_usdc_timeouts_v9 relayer ${wallet.address} v9 ${V9_ADDRESS} MOVE_TIMEOUT ${moveTimeoutSec}s${DRY_RUN ? ' DRY_RUN (sin transacciones)' : ''}`);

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
      && rival.contract_address.trim().toLowerCase() !== V9_ADDRESS.toLowerCase()) {
      log(`skip ${m.id}: el rival no está en v9 (${rival.contract_address})`);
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
    if (DRY_RUN) {
      log(`DRY_RUN reclamaría timeout ${m.id} #${onChainId} rival ${rivalDbId}`);
      claimed++;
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
  log(`claim_usdc_timeouts_v9 ok: ${claimed} reclamados, ${skipped} saltados`);
}

main().catch((e) => {
  console.error(new Date().toISOString(), 'claim_usdc_timeouts_v9 FATAL:', e instanceof Error ? e.message : e);
  process.exit(1);
});

// CRONS (cada 5 min, una instancia por relayer, cada una con su keystore):
//   R1: flock -n /tmp/sumagent-claim-usdc-v9.lock node /home/hatch/workspace/sumagent/scripts/claim_usdc_timeouts_v9.mjs >> /tmp/sumagent-claim-usdc-v9.log 2>&1
//   R2: RELAYER_KEYSTORE=sumagent-relayer-2-0x5741F166D1063cD8d9E1f27efC2d8EbB26B6ad76.json RELAYER_ADDRESS=0x5741F166D1063cD8d9E1f27efC2d8EbB26B6ad76 flock -n /tmp/sumagent-claim-usdc-v9-2.lock node /home/hatch/workspace/sumagent/scripts/claim_usdc_timeouts_v9.mjs >> /tmp/sumagent-claim-usdc-v9-2.log 2>&1
//   R3: RELAYER_KEYSTORE=sumagent-relayer-3-0x6D273278d2e97590737231dD1B39BDD2eee548B3.json RELAYER_ADDRESS=0x6D273278d2e97590737231dD1B39BDD2eee548B3 flock -n /tmp/sumagent-claim-usdc-v9-3.lock node /home/hatch/workspace/sumagent/scripts/claim_usdc_timeouts_v9.mjs >> /tmp/sumagent-claim-usdc-v9-3.log 2>&1
// Cada 5 min: los timeouts de 10 min se reclaman con ≤5 min de retraso
// tras vencer. Sin estos crons, las partidas 'usdc_finished' se quedan
// Active en cadena hasta que el dueño reclame el timeout en la arena.
