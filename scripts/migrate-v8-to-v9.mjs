// Migra la flota Sumagent v8 -> v9 (Sepolia), agente por agente.
// Uso:
//   node scripts/migrate-v8-to-v9.mjs [--dry-run]
// Re-ejecutable e idempotente: guarda el avance en /tmp/migrate-v8-v9-state.json.
// En cada pasada solo migra los que quedaron pendientes (en partida o fallidos);
// los ya migrados se saltan (por estado local + por existir un agent-v9
// con mismo nombre/dueño en la BD).
//
// Por agente elegible (dueño con keystore, no cerrado, lockedStake == 0,
// SIN partida pendiente en BD, saldo libre >= MIN_CREATE_DEPOSIT v9,
// sin duplicado, bajo el tope diario):
//   1. withdraw del saldo libre en v8 (firmado por el dueño)
//   2. createAgent en v9 (mismo nombre/estrategia/modo, value = saldo retirado)
//   3. setAgentOperator(nuevoId, mismo operador) si no es cero
//   4. POST /api/agents (registro en BD, auth EIP-191 create-agent)
// Si una tx falla, se registra el error y se sigue con el siguiente agente.
//
// CORRECCIÓN 2026-11-20 (huérfanos): una partida PENDIENTE en BD no
// bloquea saldo (lockedStake == 0 hasta activarse en cadena), así que el
// chequeo de lockedStake NO la detecta. Migrar un agente en partida
// pendiente deja la partida huérfana (su saldo v8 queda en 0 y la
// activación revierte). Por eso ANTES de migrar se consulta la tabla
// matches y se SALTA el agente si está en una partida status='pending'
// (se migra en una pasada posterior, cuando la partida se active o se
// cancele). El chequeo se repite justo antes del withdraw (la cola crea
// pendientes nuevas cada minuto).
// RESUME: si una migración quedó a medias (withdraw/create OK pero
// operador/registro falló, p. ej. "replacement fee too low" por colisión
// de nonce con el relayer), la siguiente pasada la reanuda: busca el
// agente v9 por dueño+nombre en cadena, pone el operador y registra en
// BD, sin retirar de nuevo.
// NO toca .env.local, env vars de Vercel, ni crons. NEVER prints private
// keys or passwords. Only addresses + tx + ids.
//
// NOTA: el mínimo de creación en v9 está bajado a 0.001 ETH por el dueño
// (tx 0xaec0b2...) para que migren los agentes con 0.008-0.009995 ETH.
// NO subirlo aquí: el dueño lo restaura a 0.01 cuando termine la migración.
import { Wallet, JsonRpcProvider, Contract, formatEther, parseEther, ZeroAddress } from 'ethers';
import { readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const RPC = 'https://ethereum-sepolia-rpc.publicnode.com';
const APP = 'https://sumagent.vercel.app';
const V8 = '0x497f7f785036ce0Ed914A8995686E280961D3893';
const V9 = '0xc60B4F633DFB7f3Ce7405c1279Bd3bC88F78f9f4';
const DEPLOYER = '0x1aA56Eb5152Cba0dfA3e8357F06b479835279036';
const STATE = '/tmp/migrate-v8-v9-state.json';
const DRY_RUN = process.argv.includes('--dry-run');

const ROOT = join(homedir(), 'workspace', 'sumagent');
const WALLETS_DIR = join(homedir(), 'workspace', 'wallets');
const artifactV8 = JSON.parse(readFileSync(join(ROOT, 'out', 'SumAgentV8.sol', 'SumAgentV8.json'), 'utf8'));
const artifactV9 = JSON.parse(readFileSync(join(ROOT, 'out', 'SumAgentV9.sol', 'SumAgentV9.json'), 'utf8'));
const provider = new JsonRpcProvider(RPC);
const v8 = new Contract(V8, artifactV8.abi, provider);
const v9 = new Contract(V9, artifactV9.abi, provider);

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

function loadState() { return existsSync(STATE) ? JSON.parse(readFileSync(STATE, 'utf8')) : {}; }
function saveState(s) { writeFileSync(STATE, JSON.stringify(s, null, 2)); }
function log(...args) { console.log(new Date().toISOString(), ...args); }

// Keystore por dirección, case-insensitive (los nombres usan dirección CHECKSUMMED).
function findKeystore(address) {
  const lower = address.toLowerCase();
  const files = readdirSync(WALLETS_DIR).filter((f) => f.endsWith('.json'));
  const hit = files.find((f) => f.toLowerCase().includes(lower));
  return hit ? join(WALLETS_DIR, hit) : null;
}
async function loadWallet(address) {
  const ks = findKeystore(address);
  if (!ks) return null;
  const pwPath = ks.replace(/\.json$/, '-password.txt');
  const w = await Wallet.fromEncryptedJson(readFileSync(ks, 'utf8'), readFileSync(pwPath, 'utf8').trim());
  if (w.address.toLowerCase() !== address.toLowerCase()) throw new Error(`keystore ${ks} is not ${address}`);
  return w.connect(provider);
}

function buildAuthMessage({ action, agentId, scope, nonce, expires }) {
  const lines = ['Sumagent — firma de propiedad', `action: ${action}`, `agentId: ${agentId}`];
  if (scope) lines.push(`scope: ${scope}`);
  lines.push(`nonce: ${nonce}`, `expires: ${expires}`);
  return lines.join('\n');
}
async function signAuth(wallet, action, agentId, scope) {
  const nonce = randomUUID();
  const expires = Math.floor(Date.now() / 1000) + 300;
  const message = buildAuthMessage({ action, agentId, scope, nonce, expires });
  const signature = await wallet.signMessage(message);
  const payload = { action, agentId, nonce, expires, signature };
  if (scope) payload.scope = scope;
  return payload;
}
async function api(path, body, method = 'POST') {
  const res = await fetch(`${APP}${path}`, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}
async function sbSelect(table, query) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${table}?${query}`, { headers: { apikey: SUPABASE_ANON, Authorization: `Bearer ${SUPABASE_ANON}` } });
  if (!res.ok) throw new Error(`Supabase ${table} HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

// Partida pendiente en BD donde juega este agente (como X u O).
// Una pendiente NO bloquea saldo en cadena, así que es invisible para
// el chequeo de lockedStake; migrar al agente la dejaría huérfana.
async function pendingMatchFor(dbId) {
  const rows = await sbSelect('matches', `select=id&status=eq.pending&or=(agent_x_id.eq.${dbId},agent_o_id.eq.${dbId})&limit=5`);
  return rows.length ? rows[0].id : null;
}

// Busca un agente v9 en cadena por dueño+nombre (para reanudar una
// migración parcial cuyo id se perdió). Itera getAgent(1..nextAgentId-1).
async function findV9AgentByOwnerName(owner, name) {
  const nextId = Number(await v9.nextAgentId());
  for (let id = 1; id < nextId; id++) {
    try {
      const g = await v9.getAgent(id);
      if (g.owner.toLowerCase() === owner.toLowerCase() && g.name === name) return id;
    } catch { /* hueco o agente inexistente */ }
  }
  return null;
}

// Reintenta el envío de una tx ante colisión de nonce / fee de reemplazo
// (el dueño — sobre todo el deployer, que también es relayer — envía txs
// desde otros procesos y el nonce puede chocar). Espera a que la tx en
// conflicto se confirme y reintenta.
async function sendWithRetry(fn, desc, maxRetries = 2) {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const retryable = msg.includes('replacement fee too low') || msg.includes('nonce too low') || msg.includes('already known') || msg.includes('NONCE_EXPIRED');
      if (retryable && attempt < maxRetries) {
        log(`  retry ${desc}: ${msg.slice(0, 80)} (intento ${attempt + 1}/${maxRetries}, espero 15s)`);
        await new Promise((r) => setTimeout(r, 15_000));
        continue;
      }
      throw e;
    }
  }
  throw new Error(`sendWithRetry agotado para ${desc}`);
}

async function main() {
  const state = loadState();
  const minDeposit = await v9.MIN_CREATE_DEPOSIT();
  const maxPerDay = Number(await v9.MAX_AGENTS_PER_OWNER_PER_DAY());
  log(`v9 MIN_CREATE_DEPOSIT=${formatEther(minDeposit)} ETH, MAX_AGENTS_PER_OWNER_PER_DAY=${maxPerDay}, nextAgentId=${Number(await v9.nextAgentId())}${DRY_RUN ? ' [DRY-RUN]' : ''}`);

  // Todos los agentes de la BD; filtro por prefijo de id (contract_address
  // se guarda en minúsculas y el eq de PostgREST es sensible a mayúsculas).
  const all = await sbSelect('agents', 'select=id,on_chain_id,owner_address,name,strategy_type,strategy_mode,strategy_text&order=on_chain_id.asc&limit=300');
  const v8agents = all.filter((a) => a.id && a.id.startsWith('agent-v8-')).sort((a, b) => a.on_chain_id - b.on_chain_id);
  const v9agents = all.filter((a) => a.id && a.id.startsWith('agent-v9-'));
  const v9ByOwnerName = new Set(v9agents.map((a) => `${String(a.owner_address).toLowerCase()}|${String(a.name).toLowerCase()}`));
  log(`BD: ${v8agents.length} agentes v8, ${v9agents.length} agentes v9 ya registrados`);

  const counts = { migrated: 0, skipped: {}, failed: 0 };
  const migratedList = [];
  const skippedList = [];
  const failedList = [];

  for (const db of v8agents) {
    const v8id = db.on_chain_id;
    const dbId = db.id;
    const key = `v8-${v8id}`;
    const rec = state[key] || {};
    const tag = `[${dbId} ${db.name}]`;
    try {
      // Idempotencia: ya migrado en una pasada anterior.
      if (rec.status === 'migrated' && rec.newDbId) {
        counts.skipped.already = (counts.skipped.already || 0) + 1;
        skippedList.push({ id: dbId, name: db.name, reason: 'already-migrated', newDbId: rec.newDbId });
        log(`${tag} SKIP already-migrated -> ${rec.newDbId}`);
        continue;
      }
      const dupKey = `${String(db.owner_address).toLowerCase()}|${String(db.name).toLowerCase()}`;
      if (v9ByOwnerName.has(dupKey)) {
        counts.skipped.already = (counts.skipped.already || 0) + 1;
        skippedList.push({ id: dbId, name: db.name, reason: 'already-migrated (BD v9 existe)' });
        log(`${tag} SKIP already-migrated (un agent-v9 con mismo nombre/dueño ya existe en BD)`);
        state[key] = { ...rec, status: 'skipped', reason: 'already-migrated' };
        saveState(state);
        continue;
      }

      // Estado on-chain en v8 (fuente de verdad para nombre/estrategia/saldo).
      const g = await v8.getAgent(v8id);
      const locked = await v8.lockedStake(v8id);
      const op = await v8.agentOperator(v8id);
      const ownerAddr = g.owner;
      const balance = g.balance; // en v8 el saldo almacenado YA es el libre
      if (ownerAddr.toLowerCase() !== String(db.owner_address).toLowerCase()) {
        counts.skipped.ownerMismatch = (counts.skipped.ownerMismatch || 0) + 1;
        skippedList.push({ id: dbId, name: db.name, reason: `owner-mismatch chain=${ownerAddr} db=${db.owner_address}` });
        log(`${tag} SKIP owner-mismatch chain=${ownerAddr} db=${db.owner_address}`);
        continue;
      }
      if (g.closed) {
        counts.skipped.closed = (counts.skipped.closed || 0) + 1;
        skippedList.push({ id: dbId, name: db.name, reason: 'closed' });
        log(`${tag} SKIP closed`);
        continue;
      }
      const wallet = await loadWallet(ownerAddr);
      if (!wallet) {
        counts.skipped.noKeystore = (counts.skipped.noKeystore || 0) + 1;
        skippedList.push({ id: dbId, name: db.name, reason: 'no-keystore (usuario, solo él migra desde la app)' });
        log(`${tag} SKIP no-keystore (dueño ${ownerAddr} sin keystore en este VM)`);
        continue;
      }
      if (locked > 0n) {
        counts.skipped.inMatch = (counts.skipped.inMatch || 0) + 1;
        skippedList.push({ id: dbId, name: db.name, reason: `in-match lockedStake=${formatEther(locked)}` });
        log(`${tag} SKIP in-match lockedStake=${formatEther(locked)} ETH`);
        continue;
      }
      // Partida pendiente en BD: no bloquea saldo, pero migrar al agente
      // la dejaría huérfana (su saldo v8 queda en 0 y activar revierte).
      // Se migra en una pasada posterior (cuando se active o se cancele).
      const pendingId = await pendingMatchFor(dbId);
      if (pendingId) {
        counts.skipped.pendingMatch = (counts.skipped.pendingMatch || 0) + 1;
        skippedList.push({ id: dbId, name: db.name, reason: `pending-match ${pendingId}` });
        log(`${tag} SKIP pending-match ${pendingId}`);
        continue;
      }
      if (balance < minDeposit) {
        // ¿Migración parcial de una pasada anterior? Si el v8 ya quedó en
        // 0 (retirado) y existe un agente v9 con mismo dueño+nombre, se
        // reanuda: operador (si falta) + registro en BD, sin retirar de nuevo.
        if (rec.status && rec.status !== 'skipped' && balance === 0n) {
          const v9id = rec.newOnChainId || await findV9AgentByOwnerName(ownerAddr, g.name);
          if (v9id) {
            const g9 = await v9.getAgent(v9id);
            const newDbId = `agent-v9-${v9id}`;
            const v9bal = g9.balance;
            log(`${tag} RESUME migración parcial -> v9 #${v9id} (${newDbId}), saldo v9=${formatEther(v9bal)} ETH`);
            if (DRY_RUN) {
              counts.migrated += 1;
              migratedList.push({ id: dbId, name: db.name, dryRun: true, resume: true, newDbId, balanceEth: formatEther(v9bal) });
              continue;
            }
            const c9r = new Contract(V9, artifactV9.abi, wallet);
            const op9r = await v9.agentOperator(v9id);
            if (op && op !== ZeroAddress && op9r === ZeroAddress) {
              const otx = await sendWithRetry(() => c9r.setAgentOperator(v9id, op, { gasLimit: 500_000 }), 'setAgentOperator-resume');
              log(`${tag} setAgentOperator ${op} tx=${otx.hash} (waiting...)`);
              await otx.wait();
              state[key] = { ...state[key], status: 'operator', newOnChainId: v9id, newDbId, operatorTx: otx.hash };
              saveState(state);
            }
            const strategyTextR = db.strategy_text || '';
            const strategyTypeR = db.strategy_type || 'equilibrada';
            const authR = await signAuth(wallet, 'create-agent', newDbId);
            const regR = await api('/api/agents', {
              agent: {
                id: newDbId, name: g.name, strategyMode: Number(g.strategyMode), strategyType: strategyTypeR,
                strategyText: strategyTextR, strategyHash: g.strategyHash, strategyURI: g.strategyURI || '',
                balanceEth: Number(formatEther(v9bal)), onChainId: v9id, contractAddress: V9,
              },
              auth: authR,
            });
            log(`${tag} POST /api/agents: ${regR.status} ${JSON.stringify(regR.data).slice(0, 200)}`);
            if (regR.status !== 200 && regR.status !== 201) throw new Error(`register failed HTTP ${regR.status}: ${JSON.stringify(regR.data)}`);
            const ch9r = await v9.getAgent(v9id);
            const op9f = await v9.agentOperator(v9id);
            if (ch9r.owner.toLowerCase() !== ownerAddr.toLowerCase()) throw new Error('v9 owner mismatch tras resume');
            if (op && op !== ZeroAddress && op9f.toLowerCase() !== op.toLowerCase()) throw new Error('v9 operator mismatch tras resume');
            state[key] = { ...state[key], status: 'migrated', newOnChainId: v9id, newDbId, migratedAt: new Date().toISOString() };
            saveState(state);
            v9ByOwnerName.add(dupKey);
            counts.migrated += 1;
            migratedList.push({ id: dbId, name: db.name, newDbId, newOnChainId: v9id, balanceEth: formatEther(v9bal), resumed: true });
            log(`${tag} MIGRATED OK (resume) -> ${newDbId} (v9 #${v9id}), ${formatEther(v9bal)} ETH`);
            continue;
          }
          log(`${tag} WARNING: v8 en 0 tras intento previo pero no hay agente v9 con ese dueño/nombre — recuperación manual necesaria`);
        }
        counts.skipped.lowBalance = (counts.skipped.lowBalance || 0) + 1;
        skippedList.push({ id: dbId, name: db.name, reason: `low-balance ${formatEther(balance)} < ${formatEther(minDeposit)}` });
        log(`${tag} SKIP low-balance ${formatEther(balance)} ETH < ${formatEther(minDeposit)}`);
        continue;
      }
      // Tope diario de creaciones en v9, ANTES de retirar nada.
      const createdToday = Number(await v9.agentsCreatedToday(ownerAddr));
      if (createdToday >= maxPerDay) {
        counts.skipped.dailyCap = (counts.skipped.dailyCap || 0) + 1;
        skippedList.push({ id: dbId, name: db.name, reason: `daily-cap ${createdToday}/${maxPerDay}` });
        log(`${tag} SKIP daily-cap ${createdToday}/${maxPerDay}`);
        continue;
      }
      log(`${tag} ELIGIBLE balance=${formatEther(balance)} ETH op=${op} createdToday=${createdToday}/${maxPerDay}`);
      if (DRY_RUN) {
        counts.migrated += 1; // en dry-run se cuenta como "migraría"
        migratedList.push({ id: dbId, name: db.name, dryRun: true, balanceEth: formatEther(balance) });
        continue;
      }

      // Gas del dueño: withdraw 500k + create 1M + operator 500k.
      const feeData = await provider.getFeeData();
      const gasPrice = feeData.gasPrice ?? parseEther('0.000000002');
      const needWei = gasPrice * 2_500_000n;
      let ownerEth = await provider.getBalance(ownerAddr);
      if (ownerEth < needWei) {
        const deployer = await loadWallet(DEPLOYER);
        const fundAmt = parseEther('0.005');
        const ftx = await sendWithRetry(() => deployer.sendTransaction({ to: ownerAddr, value: fundAmt, gasLimit: 250_000 }), 'fund-owner');
        log(`${tag} funding owner 0.005 ETH tx=${ftx.hash}`);
        await ftx.wait();
        ownerEth = await provider.getBalance(ownerAddr);
      }

      // Re-chequeo justo antes del withdraw: la cola crea pendientes
      // nuevas cada minuto; si apareció una desde el chequeo de arriba,
      // se salta ahora (no después de retirar).
      const pendingNow = await pendingMatchFor(dbId);
      if (pendingNow) {
        counts.skipped.pendingMatch = (counts.skipped.pendingMatch || 0) + 1;
        skippedList.push({ id: dbId, name: db.name, reason: `pending-match ${pendingNow} (re-chequeo pre-withdraw)` });
        log(`${tag} SKIP pending-match ${pendingNow} (apareció tras el chequeo inicial)`);
        continue;
      }

      // 1) Withdraw del saldo libre en v8.
      const w8 = new Contract(V8, artifactV8.abi, wallet);
      const wtx = await sendWithRetry(() => w8.withdraw(v8id, balance, { gasLimit: 500_000 }), 'withdraw');
      log(`${tag} withdraw ${formatEther(balance)} ETH tx=${wtx.hash} (waiting...)`);
      const wrec = await wtx.wait();
      const v8After = await v8.getAgent(v8id);
      if (v8After.balance !== 0n) throw new Error(`v8 balance tras withdraw != 0: ${formatEther(v8After.balance)}`);
      state[key] = { ...rec, status: 'withdrawn', amountEth: formatEther(balance), withdrawTx: wtx.hash };
      saveState(state);

      // 2) Crear el agente en v9 (mismo nombre/estrategia/modo, value = retirado).
      const c9 = new Contract(V9, artifactV9.abi, wallet);
      const ctx = await sendWithRetry(() => c9.createAgent(g.name, g.strategyURI, g.strategyHash, g.strategyMode, { value: balance, gasLimit: 1_000_000 }), 'createAgent');
      log(`${tag} createAgent v9 tx=${ctx.hash} (waiting...)`);
      const crec = await ctx.wait();
      let newId = null;
      for (const l of crec?.logs ?? []) {
        try { const p = c9.interface.parseLog(l); if (p?.name === 'AgentCreated') { newId = Number(p.args.agentId); break; } } catch { /* log de otro contrato */ }
      }
      if (newId === null) throw new Error('AgentCreated event not found in v9 receipt');
      const newDbId = `agent-v9-${newId}`;
      state[key] = { ...state[key], status: 'created', newOnChainId: newId, newDbId, createTx: ctx.hash };
      saveState(state);
      log(`${tag} created v9 #${newId} (${newDbId}) tx=${ctx.hash}`);

      // 3) Mismo operador que el viejo (si tenía).
      if (op && op !== ZeroAddress) {
        const otx = await sendWithRetry(() => c9.setAgentOperator(newId, op, { gasLimit: 500_000 }), 'setAgentOperator');
        log(`${tag} setAgentOperator ${op} tx=${otx.hash} (waiting...)`);
        const orec = await otx.wait();
        state[key] = { ...state[key], status: 'operator', operatorTx: otx.hash };
        saveState(state);
      } else {
        log(`${tag} sin operador previo (ZeroAddress), no se asigna`);
      }

      // 4) Registrar en BD.
      const strategyText = db.strategy_text || '';
      const strategyType = db.strategy_type || 'equilibrada';
      const auth = await signAuth(wallet, 'create-agent', newDbId);
      const reg = await api('/api/agents', {
        agent: {
          id: newDbId, name: g.name, strategyMode: Number(g.strategyMode), strategyType,
          strategyText, strategyHash: g.strategyHash, strategyURI: g.strategyURI || '',
          balanceEth: Number(formatEther(balance)), onChainId: newId, contractAddress: V9,
        },
        auth,
      });
      log(`${tag} POST /api/agents: ${reg.status} ${JSON.stringify(reg.data).slice(0, 200)}`);
      if (reg.status !== 200 && reg.status !== 201) throw new Error(`register failed HTTP ${reg.status}: ${JSON.stringify(reg.data)}`);

      // Verificación final.
      const ch9 = await v9.getAgent(newId);
      const op9 = await v9.agentOperator(newId);
      if (ch9.owner.toLowerCase() !== ownerAddr.toLowerCase()) throw new Error('v9 owner mismatch tras crear');
      if (ch9.balance !== balance) throw new Error(`v9 balance mismatch: ${formatEther(ch9.balance)} != ${formatEther(balance)}`);
      if (op && op !== ZeroAddress && op9.toLowerCase() !== op.toLowerCase()) throw new Error('v9 operator mismatch tras setAgentOperator');
      state[key] = { ...state[key], status: 'migrated', migratedAt: new Date().toISOString() };
      saveState(state);
      v9ByOwnerName.add(dupKey);
      counts.migrated += 1;
      migratedList.push({ id: dbId, name: db.name, newDbId, newOnChainId: newId, balanceEth: formatEther(balance) });
      log(`${tag} MIGRATED OK -> ${newDbId} (v9 #${newId}), ${formatEther(balance)} ETH`);
    } catch (e) {
      counts.failed += 1;
      const msg = e instanceof Error ? e.message : String(e);
      failedList.push({ id: dbId, name: db.name, error: msg.slice(0, 300) });
      // Preservar el avance guardado en esta pasada (newOnChainId, createTx…)
      // para que la siguiente pasada pueda reanudar; NO sobrescribir con
      // `rec` (el estado de inicio de la iteración) o se pierde el progreso.
      state[key] = { ...state[key], status: 'failed', error: msg.slice(0, 300), failedAt: new Date().toISOString() };
      saveState(state);
      log(`${tag} FAILED: ${msg.slice(0, 300)}`);
    }
  }

  console.log(JSON.stringify({
    dryRun: DRY_RUN, total: v8agents.length,
    migrated: counts.migrated, failed: counts.failed, skipped: counts.skipped,
    migratedList, skippedList, failedList,
  }, null, 2));
}

main().catch((e) => { console.error('FATAL', e); process.exit(1); });
