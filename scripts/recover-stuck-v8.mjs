// Recupera las partidas v8 atascadas (BD 'finished', cadena Active, NO
// usdc_finished) con un script del relayer. El usuario eligió esta vía
// (no el reclamo manual en arena).
//
// CONTEXTO: el bug del `if (isV7)` en /api/matches marcaba los fines por
// USDC de v8 como 'finished' directo en BD sin pasar por 'usdc_finished'.
// La partida quedaba Active en cadena sin timeout, sin auditoría y sin
// settle, y el reclamador normal nunca las ve (solo mira usdc_finished).
// Hay 35 (0.070 ETH bloqueados, 0.002 por partida).
//
// POR QUÉ EL FLUJO COMPLETO LO HACE ESTE SCRIPT (hallazgo verificado):
// - El relayer normal NO procesa partidas cuya BD dice 'finished': la
//   sección 2b solo lee status IN ('escrowed','usdc_finished') y la
//   sección 2 solo 'active'. Una 'finished' en BD nunca se toca.
// - POST /api/audit RECHAZA partidas con BD 'finished' (409
//   MATCH_ALREADY_FINISHED): la ruta exige que la partida no esté
//   terminada en BD. Así que el flujo "claim → audit → settleMatch" NO
//   puede usar la API de auditoría para estas partidas.
// - La BD ya finalizó cada partida (ganador por USDC, contadores, bote
//   USDC y reencolado). El PATCH finished sería un no-op
//   (alreadyFinished). Solo falta liberar el ETH en cadena.
// - Por eso el script hace claimTimeout + settleMatch DIRECTO con el
//   ganador de BD (sin auditoría LLM): el ganador provisional tras el
//   claim es el rival = ganador por USDC = ganador en BD (o empate 0
//   si la BD dice draw). Así cadena y BD quedan consistentes. La
//   auditoría se omite para estas 35 porque la ruta la rechaza por
//   diseño y un veredicto que anulara al ganador crearía una
//   inconsistencia BD/cadena que no se puede corregir (el PATCH finished
//   es no-op). settleDefault NO sirve para los empates (pagaría al rival
//   en vez de repartir), por eso se usa settleMatch con 0 en ese caso.
//
// FLUJO POR PARTIDA (una a la vez, con confirmación de cada tx):
//   1. claimTimeout como operador del RIVAL (el jugador en turno es el
//      inactivo; el rival es quien reclama). gasLimit 500k.
//      → Escrowed, ganador provisional = rival, deadline +3600s.
//   2. settleMatch como auditor (R1 = deployer) con el ganador final
//      de BD (on-chain id del winner_id, o 0 si draw), allToFee=false.
//      gasLimit 500k. Se puede llamar en cuanto está en Escrowed (no
//      hay que esperar el deadline; settleDefault sí lo exigiría).
//      → Settled, ETH liberado, stake desbloqueado.
// Idempotente: si ya está en Escrowed se salta el claim y se liquida
// directo; si ya está Settled se salta entera. Si una tx falla, se
// registra el error y se sigue con la siguiente (no se aborta todo).
//
// Uso:
//   DRY_RUN=1 node scripts/recover-stuck-v8.mjs   (plan, sin txs)
//   node scripts/recover-stuck-v8.mjs              (recuperación real)
// NEVER prints private keys or passwords.
import { Wallet, JsonRpcProvider, Contract } from 'ethers';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const RPC = 'https://ethereum-sepolia-rpc.publicnode.com';
const V8 = '0x497f7f785036ce0Ed914A8995686E280961D3893';
const CLAIM_GAS_LIMIT = 500_000;
const SETTLE_GAS_LIMIT = 500_000;
const AUDITOR = '0x1aA56Eb5152Cba0dfA3e8357F06b479835279036'; // R1 = deployer

// Relayers que pueden reclamar (operador del rival). La keystore se
// busca por dirección (case-insensitive) en ~/workspace/wallets/.
const RELAYERS = {
  '0x1aa56eb5152cba0dfa3e8357f06b479835279036': 'R1',
  '0x5741f166d1063cd8d9e1f27efc2d8ebb26b6ad76': 'R2',
  '0x6d273278d2e97590737231dd1b39bdd2eee548b3': 'R3',
};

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

// Carga la wallet de un keystore por dirección (case-insensitive).
// Los keystores se llaman sumagent-<rol>-0x<CHECKSUMMED>.json con su
// -password.txt al lado.
async function loadWalletByAddress(address, provider) {
  const dir = join(homedir(), 'workspace', 'wallets');
  const want = address.toLowerCase();
  const file = readdirSync(dir).find(
    (f) => f.toLowerCase().includes(want) && f.toLowerCase().endsWith('.json'),
  );
  if (!file) throw new Error(`Sin keystore para ${address} en ~/workspace/wallets/`);
  const ks = join(dir, file);
  const pwFile = ks.replace(/\.json$/, '-password.txt');
  const wallet = (await Wallet.fromEncryptedJson(
    readFileSync(ks, 'utf8'),
    readFileSync(pwFile, 'utf8').trim(),
  )).connect(provider);
  if (wallet.address.toLowerCase() !== want) {
    throw new Error(`La keystore ${file} no es ${address} (es ${wallet.address})`);
  }
  return wallet;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Envía una tx con reintento ante colisiones de nonce/fee (el relayer
// también envía txs desde la misma wallet del deployer cada minuto).
async function sendWithRetry(label, fn, tries = 3) {
  let lastErr = null;
  for (let i = 0; i < tries; i++) {
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      const msg = e instanceof Error ? e.message : String(e);
      log(`${label} intento ${i + 1}/${tries} falló:`, msg.slice(0, 160));
      if (i < tries - 1) await sleep(3000);
    }
  }
  throw lastErr;
}

async function main() {
  if (!SUPABASE_URL || !SUPABASE_ANON) throw new Error('Falta NEXT_PUBLIC_SUPABASE_URL / NEXT_PUBLIC_SUPABASE_ANON_KEY en .env.local');

  // Candidatas: misma fuente que check-usdc-stuck-v8.mjs (logs del relayer).
  const out = execSync(`grep -h "terminada por USDC" ${join(ROOT, 'logs', 'relayer*.log')}`, { encoding: 'utf8' });
  const ids = [...new Set([...out.matchAll(/(q-[0-9]+-g1)/g)].map((m) => m[1]))];
  log(`candidatas terminadas por USDC en logs: ${ids.length}${DRY_RUN ? ' — DRY_RUN (sin transacciones)' : ''}`);

  const provider = new JsonRpcProvider(RPC);
  const artifact = JSON.parse(readFileSync(join(ROOT, 'out', 'SumAgentV8.sol', 'SumAgentV8.json'), 'utf8'));
  const readContract = new Contract(V8, artifact.abi, provider);
  const moveTimeoutSec = Number(await readContract.MOVE_TIMEOUT());
  const nowSec = Math.floor(Date.now() / 1000);

  // Wallets por relayer (se cargan bajo demanda) + auditor (R1) para settle.
  const wallets = new Map();
  async function walletFor(address) {
    const key = address.toLowerCase();
    if (!wallets.has(key)) wallets.set(key, await loadWalletByAddress(address, provider));
    return wallets.get(key);
  }

  const agentCache = new Map();
  async function agentRow(dbId) {
    if (agentCache.has(dbId)) return agentCache.get(dbId);
    const rows = await sbSelect('agents', `select=id,on_chain_id,contract_address&id=eq.${encodeURIComponent(dbId)}`);
    const row = rows[0] || null;
    agentCache.set(dbId, row);
    return row;
  }

  let recovered = 0;
  let notRecoverable = 0;
  let failed = 0;
  let skipped = 0;
  const plan = [];

  for (const id of ids) {
    const rows = await sbSelect(
      'matches',
      `select=id,status,winner_id,draw,agent_x_id,agent_o_id,on_chain_match_id&id=eq.${id}`,
    );
    const m = rows[0];
    if (!m || typeof m.on_chain_match_id !== 'number') { skipped++; continue; }
    const ax = await agentRow(m.agent_x_id);
    const ao = await agentRow(m.agent_o_id);
    const isV8 = [ax, ao].some((a) => String(a?.contract_address || '').toLowerCase() === V8.toLowerCase());
    if (!isV8) { skipped++; continue; }
    if (m.status !== 'finished') { skipped++; continue; } // ya no es una atascada

    let chain;
    try {
      chain = await readContract.getMatch(m.on_chain_match_id);
    } catch (e) {
      log(`skip ${id}: no se lee la partida #${m.on_chain_match_id}:`, e instanceof Error ? e.message.slice(0, 120) : e);
      skipped++;
      continue;
    }
    const status = Number(chain.status);
    if (status === 4) { skipped++; continue; } // ya Settled
    if (status === 3) { skipped++; continue; } // cancelada
    if (status !== 1 && status !== 2) { skipped++; continue; }

    const onChainId = Number(m.on_chain_match_id);
    const turn = Number(chain.turn);
    const lastMoveAt = Number(chain.lastMoveAt);
    const idleDbId = turn === 1 ? m.agent_x_id : m.agent_o_id;
    const rivalDbId = turn === 1 ? m.agent_o_id : m.agent_x_id;
    const idle = turn === 1 ? ax : ao;
    const rival = turn === 1 ? ao : ax;
    if (!rival?.on_chain_id) {
      log(`${id} #${onChainId}: NO RECUPERABLE (sin on_chain_id del rival ${rivalDbId})`);
      notRecoverable++;
      plan.push({ id, onChainId, recoverable: false, reason: 'sin on_chain_id del rival' });
      continue;
    }
    // Ganador final en BD: winner_id (o empate 0 si draw). Es el objetivo
    // del settleMatch (coincide con el provisional del claim, salvo draw).
    let finalWinnerOnChain = 0;
    let finalWinnerDb = null;
    if (m.draw === true) {
      finalWinnerOnChain = 0;
    } else if (m.winner_id) {
      const winnerRow = m.winner_id === m.agent_x_id ? ax : ao;
      if (!winnerRow?.on_chain_id) {
        log(`${id} #${onChainId}: NO RECUPERABLE (ganador BD ${m.winner_id} sin on_chain_id)`);
        notRecoverable++;
        plan.push({ id, onChainId, recoverable: false, reason: 'ganador BD sin on_chain_id' });
        continue;
      }
      finalWinnerOnChain = Number(winnerRow.on_chain_id);
      finalWinnerDb = m.winner_id;
    } else {
      log(`${id} #${onChainId}: NO RECUPERABLE (BD finished sin winner_id ni draw)`);
      notRecoverable++;
      plan.push({ id, onChainId, recoverable: false, reason: 'BD sin ganador ni empate' });
      continue;
    }

    if (status === 1) {
      // Activa: el timeout debe haber vencido para poder reclamar.
      if (nowSec < lastMoveAt + moveTimeoutSec) {
        log(`${id} #${onChainId}: NO RECUPERABLE todavía (timeout en ${lastMoveAt + moveTimeoutSec - nowSec}s)`);
        notRecoverable++;
        plan.push({ id, onChainId, recoverable: false, reason: 'timeout aún no vencido' });
        continue;
      }
    }

    // Operador en cadena del rival: solo él (o el rival mismo) reclama.
    let operator = null;
    try {
      operator = String(await readContract.agentOperator(rival.on_chain_id)).toLowerCase();
    } catch {
      operator = null;
    }
    const relayerName = operator ? RELAYERS[operator] || null : null;
    if (!relayerName) {
      log(`${id} #${onChainId}: NO RECUPERABLE (operador del rival ${rivalDbId} es ${operator ?? '?'} — no es R1/R2/R3; lo reclama su dueño en la arena)`);
      notRecoverable++;
      plan.push({ id, onChainId, recoverable: false, reason: `operador del rival ${operator ?? '?'} no es relayer` });
      continue;
    }

    const entry = {
      id, onChainId, status, agentX: m.agent_x_id, agentO: m.agent_o_id,
      idle: idleDbId, rival: rivalDbId, relayer: relayerName,
      finalWinnerOnChain, finalWinnerDb, draw: m.draw === true,
      recoverable: true,
    };
    plan.push(entry);

    if (DRY_RUN) {
      log(`DRY_RUN ${id} #${onChainId} [${status === 1 ? 'Active→claim+settle' : 'Escrowed→settle'}] X=${m.agent_x_id} O=${m.agent_o_id} turno=${turn === 1 ? 'X' : 'O'} (inactivo ${idleDbId}) rival=${rivalDbId} reclama ${relayerName} | settle ganador final=${entry.draw ? 'empate(0)' : `${finalWinnerDb} (#${finalWinnerOnChain})`}`);
      recovered++;
      continue;
    }

    // ---- Recuperación real (una partida a la vez) ----
    try {
      if (status === 1) {
        // 1) claimTimeout como operador del rival.
        const claimWallet = await walletFor(operator);
        const claimContract = new Contract(V8, artifact.abi, claimWallet);
        const tx = await sendWithRetry(`claim ${id}`, () =>
          claimContract.claimTimeout(onChainId, { gasLimit: CLAIM_GAS_LIMIT }).then(async (t) => {
            const r = await t.wait();
            return { hash: t.hash, block: r?.blockNumber };
          }),
        );
        log(`claimTimeout ${id} #${onChainId} rival ${rivalDbId} (${relayerName}) tx ${tx.hash} bloque ${tx.block}`);
        const after = await readContract.getMatch(onChainId);
        if (Number(after.status) !== 2) throw new Error(`tras claimTimeout la partida no quedó en Escrowed (status ${Number(after.status)})`);
      } else {
        log(`${id} #${onChainId} ya en Escrowed: se salta el claim y se liquida directo`);
      }
      // 2) settleMatch como auditor (R1) con el ganador final de BD.
      const auditorWallet = await walletFor(AUDITOR);
      const settleContract = new Contract(V8, artifact.abi, auditorWallet);
      const tx2 = await sendWithRetry(`settle ${id}`, () =>
        settleContract.settleMatch(onChainId, finalWinnerOnChain, false, { gasLimit: SETTLE_GAS_LIMIT }).then(async (t) => {
          const r = await t.wait();
          return { hash: t.hash, block: r?.blockNumber };
        }),
      );
      log(`settleMatch ${id} #${onChainId} ganador final=${entry.draw ? 'empate(0)' : `#${finalWinnerOnChain}`} tx ${tx2.hash} bloque ${tx2.block}`);
      const done = await readContract.getMatch(onChainId);
      if (Number(done.status) !== 4) throw new Error(`tras settleMatch la partida no quedó Settled (status ${Number(done.status)})`);
      log(`RECUPERADA ${id} #${onChainId} (Settled)`);
      recovered++;
    } catch (e) {
      log(`ERROR recuperando ${id} #${onChainId}:`, e instanceof Error ? e.message.slice(0, 200) : e);
      failed++;
    }
  }

  log(`recover-stuck-v8 ${DRY_RUN ? 'DRY_RUN' : 'REAL'}: ${recovered} ${DRY_RUN ? 'recuperables (plan)' : 'recuperadas'}, ${notRecoverable} no recuperables, ${failed} fallidas, ${skipped} saltadas (no atascadas)`);
  if (DRY_RUN) {
    const byRelayer = {};
    for (const p of plan.filter((x) => x.recoverable)) byRelayer[p.relayer] = (byRelayer[p.relayer] || 0) + 1;
    log(`plan por relayer (claim): ${JSON.stringify(byRelayer)}; settle: todas por auditor R1; ETH a liberar: ${(plan.filter((x) => x.recoverable).length * 0.002).toFixed(3)} ETH`);
    const draws = plan.filter((x) => x.recoverable && x.draw).length;
    if (draws) log(`de las recuperables, ${draws} son empate en BD (settle con finalWinner=0, reparte 0.000995 a cada uno)`);
  }
}

main().catch((e) => {
  console.error(new Date().toISOString(), 'recover-stuck-v8 FATAL:', e instanceof Error ? e.message : e);
  process.exit(1);
});
