// Migrate Sumagent fleet v6 -> v7 (Sepolia), agent by agent.
// Usage:
//   node scripts/migrate-v6-v7.mjs baseline [v6ids...]   # read-only live state
//   node scripts/migrate-v6-v7.mjs migrate <v6id> [target]  # one agent, full sequence
// State in /tmp/migrate-v6-v7-state.json. NEVER prints private keys/passwords.
//
// Per-agent sequence:
//  0. cap check v7 agentsCreatedToday(owner) BEFORE any withdraw (max 3/day UTC)
//  1. re-verify v6 on-chain (balance/locked/free) + DB open matches (pending/active)
//     -> STOP agent if an Active/Pending match exists (except v6 #20 in match #17)
//  2. fund owner wallet from deployer (~0.005 ETH) if ETH too low for gas
//  3. withdraw FULL free balance from v6 (owner-signed)
//  4. createAgent on v7 (same name/strategy, deposit = withdrawn amount)
//  5. POST /api/agents register (EIP-191 create-agent)
//  6. setAgentOperator -> relayer (owner-signed)
//  7. DELETE /api/queue for the v6 agent (leave-queue headers)
//  8. batch-2 only: update scripts/requeue.mjs entry (dbId + onChainId), atomic + node --check
//  9. POST /api/queue for the v7 agent (enter-queue, matchesTarget)
// 10. verify on-chain + DB + queue
import { Wallet, JsonRpcProvider, Contract, keccak256, toUtf8Bytes, parseEther, formatEther } from 'ethers';
import { readFileSync, writeFileSync, existsSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { execSync } from 'node:child_process';

const RPC = 'https://ethereum-sepolia-rpc.publicnode.com';
const APP = 'https://sumagent.vercel.app';
const V7 = '0x4B68Ce150E9f5e0040953bc05194872cC602B735';
const V6 = '0x0C58b1C893217F541957a9cFC9a514217e456794';
const RELAYER = '0x1aA56Eb5152Cba0dfA3e8357F06b479835279036';
const DEPLOYER = '0x1aA56Eb5152Cba0dfA3e8357F06b479835279036';
const STATE = '/tmp/migrate-v6-v7-state.json';
const SUPABASE_URL = 'https://ewjarnembeuhselidlng.supabase.co';
const ANON = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImV3amFybmVtYmV1aHNlbGlkbG5nIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTQzMjQyNzAsImV4cCI6MjEwOTkwMDI3MH0.UhfilkaV5Vq8-XOc7VsYQEsO3in9U1ru4JLvwOr_tBA';

const ROOT = join(homedir(), 'workspace', 'sumagent');
const HERE = dirname(fileURLToPath(import.meta.url));
const artifactV7 = JSON.parse(readFileSync(join(ROOT, 'out', 'SumAgentV7.sol', 'SumAgentV7.json'), 'utf8'));
const artifactV6 = JSON.parse(readFileSync(join(ROOT, 'out', 'SumAgent.sol', 'SumAgent.json'), 'utf8'));

const provider = new JsonRpcProvider(RPC);
const v7 = new Contract(V7, artifactV7.abi, provider);
const v6 = new Contract(V6, artifactV6.abi, provider);

const BATCH2 = new Set([20, 21, 22, 23, 24, 25, 26, 27]);
// v6 match #17 is the only allowed open match (LunarFox #7 vs CosmicTiger #20).
const ALLOWED_OPEN_MATCH = 17;

function loadState() { return existsSync(STATE) ? JSON.parse(readFileSync(STATE, 'utf8')) : {}; }
function saveState(s) { writeFileSync(STATE, JSON.stringify(s, null, 2)); }

async function loadWallet(address) {
  const dir = join(homedir(), 'workspace', 'wallets');
  const cands = [
    `sumagent-player-${address}.json`,
    `sumagent-deployer-${address}.json`,
    `sumagent-test-${address}.json`,
  ];
  for (const f of cands) {
    const ks = join(dir, f);
    if (!existsSync(ks)) continue;
    const pw = join(dir, f.replace('.json', '-password.txt'));
    const w = await Wallet.fromEncryptedJson(readFileSync(ks, 'utf8'), readFileSync(pw, 'utf8').trim());
    if (w.address.toLowerCase() !== address.toLowerCase()) throw new Error(`keystore ${f} is not ${address}`);
    return w.connect(provider);
  }
  throw new Error(`no keystore found for ${address}`);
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
async function api(path, body, method = 'POST', extraHeaders = {}) {
  const res = await fetch(`${APP}${path}`, { method, headers: { 'Content-Type': 'application/json', ...extraHeaders }, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}
async function sb(table, query) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${table}?${query}`, { headers: { apikey: ANON, Authorization: `Bearer ${ANON}` } });
  if (!res.ok) throw new Error(`Supabase ${table} HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res.json();
}
function authHeaders(payload) {
  const h = {
    'x-sumagent-action': payload.action,
    'x-sumagent-agent-id': payload.agentId,
    'x-sumagent-nonce': payload.nonce,
    'x-sumagent-expires': String(payload.expires),
    'x-sumagent-signature': payload.signature,
  };
  if (payload.scope) h['x-sumagent-scope'] = payload.scope;
  return h;
}

async function agentState(v6id) {
  const dbId = `agent-v6-${v6id}`;
  const rows = await sb('agents', `select=id,on_chain_id,contract_address,owner_address,name,strategy_type,strategy_text,strategy_hash,balance_eth,wins,losses,draws&id=eq.${dbId}`);
  const db = rows[0] || null;
  const a = await v6.getAgent(v6id);
  const locked = await v6.lockedStake(v6id);
  const free = await v6.freeBalance(v6id);
  const queue = await sb('match_queue', `select=agent_id,status,matches_target,matches_played&agent_id=eq.${dbId}`);
  const openMatches = await sb('matches', `select=id,status,on_chain_match_id,agent_x_id,agent_o_id&or=(agent_x_id.eq.${dbId},agent_o_id.eq.${dbId})&status=in.(pending,active)&order=created_at.desc`);
  return { v6id, dbId, db, chain: { owner: a.owner, name: a.name, balance: a.balance, active: a.active, closed: a.closed, wins: Number(a.wins), losses: Number(a.losses), draws: Number(a.draws) }, locked, free, queue: queue[0] || null, openMatches };
}

const cmd = process.argv[2];

if (cmd === 'baseline') {
  const ids = process.argv.slice(3).map(Number).filter(Boolean);
  const list = ids.length ? ids : [8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27];
  console.log(JSON.stringify({
    v6NextAgentId: Number(await v6.nextAgentId()), v6NextMatchId: Number(await v6.nextMatchId()),
    v7NextAgentId: Number(await v7.nextAgentId()), v7NextMatchId: Number(await v7.nextMatchId()),
    deployerEth: formatEther(await provider.getBalance(DEPLOYER)),
  }, null, 2));
  // v6 match #17 state
  const m17 = await v6.getMatch(17);
  console.log(`v6 match #17: status=${m17.status} (0=P 1=A 2=F 3=C) agentX=${m17.agentX} agentO=${m17.agentO} turn=${m17.turn} lastMoveAt=${m17.lastMoveAt}`);
  const ownersSeen = new Set();
  for (const id of list) {
    const s = await agentState(id);
    const owner = s.db?.owner_address || s.chain.owner;
    let createdToday = null, ownerEth = null;
    if (!ownersSeen.has(owner.toLowerCase())) {
      ownersSeen.add(owner.toLowerCase());
      createdToday = Number(await v7.agentsCreatedToday(owner));
      ownerEth = formatEther(await provider.getBalance(owner));
    }
    console.log(JSON.stringify({
      v6id: id, dbName: s.db?.name, chainName: s.chain.name, owner,
      balanceEth: formatEther(s.chain.balance), lockedEth: formatEther(s.locked), freeEth: formatEther(s.free),
      active: s.chain.active, closed: s.chain.closed,
      strategyType: s.db?.strategy_type, strategyLen: s.db?.strategy_text?.length ?? null,
      queue: s.queue ? `${s.queue.status} target=${s.queue.matches_target} played=${s.queue.matches_played}` : 'none',
      openMatches: s.openMatches.map(m => `#${m.on_chain_match_id} ${m.status} ${m.id}`),
      ...(createdToday !== null ? { v7createdToday: createdToday, ownerEth } : {}),
    }));
  }
}

if (cmd === 'migrate') {
  const v6id = Number(process.argv[3]);
  const target = Number(process.argv[4] || (BATCH2.has(v6id) ? 5 : 2));
  if (!v6id) throw new Error('usage: migrate <v6id> [matchesTarget]');
  const state = loadState();
  const key = `v6-${v6id}`;
  const rec = state[key] || { v6id, steps: {} };
  const step = (name, val) => { rec.steps[name] = val; state[key] = rec; saveState(state); console.log(`[${key}] ${name}: ${typeof val === 'string' ? val : JSON.stringify(val)}`); };
  const resumed = !!rec.steps.create?.newOnChainId;
  let s, owner, freeWei, newId, newDbId;

  // 0) Re-verify + cap check BEFORE any withdraw.
  s = await agentState(v6id);
  step('verify', { balanceEth: formatEther(s.chain.balance), lockedEth: formatEther(s.locked), freeEth: formatEther(s.free), owner: s.chain.owner, name: s.chain.name, dbName: s.db?.name, queue: s.queue?.status ?? 'none', openMatches: s.openMatches.map(m => `#${m.on_chain_match_id}:${m.status}`), resumed });
  if (!s.db) throw new Error(`no DB row for agent-v6-${v6id}`);
  if (s.chain.owner.toLowerCase() !== s.db.owner_address.toLowerCase()) throw new Error('owner mismatch chain vs DB');
  const ownerAddr = s.chain.owner;
  owner = await loadWallet(ownerAddr);
  if (resumed) {
    // Resume after an earlier partial run: v6 already drained, v7 agent exists.
    newId = rec.steps.create.newOnChainId;
    freeWei = parseEther(rec.steps.create.depositEth);
    newDbId = `agent-v7-${newId}`;
    const ch7 = await v7.getAgent(newId);
    if (ch7.owner.toLowerCase() !== ownerAddr.toLowerCase()) throw new Error('resume: v7 agent owner mismatch');
    if (ch7.balance !== freeWei) throw new Error(`resume: v7 balance ${formatEther(ch7.balance)} != ${formatEther(freeWei)}`);
    console.log(`[${key}] RESUME: v7 #${newId} already created with ${formatEther(freeWei)} ETH; continuing from step ${Object.keys(rec.steps).join(',')}`);
  } else {
    const blocking = s.openMatches.filter(m => Number(m.on_chain_match_id) !== ALLOWED_OPEN_MATCH);
    if (blocking.length) throw new Error(`STOP: open match(es) ${blocking.map(m => `#${m.on_chain_match_id}:${m.status}`).join(', ')} — not migrating`);
    if (s.free < parseEther('0.01')) throw new Error(`STOP: free balance ${formatEther(s.free)} < 0.01`);
    const createdToday = Number(await v7.agentsCreatedToday(ownerAddr));
    step('cap', { createdToday, limit: 3 });
    if (createdToday >= 3) throw new Error(`STOP: wallet at daily creation cap (${createdToday}/3) — defer to wave 2 (after 00:00 UTC / 20:00 Caracas)`);
    const deployer = await loadWallet(DEPLOYER);

    // 1) Owner ETH for gas: withdraw ~100k + create ~606k + operator ~132k gas.
    const feeData = await provider.getFeeData();
    const gasPrice = feeData.gasPrice ?? parseEther('0.000000002');
    const needWei = gasPrice * 1200000n; // ~838k gas + buffer
    let ownerEth = await provider.getBalance(ownerAddr);
    step('gas', { gasPriceGwei: (Number(gasPrice) / 1e9).toFixed(2), ownerEth: formatEther(ownerEth), needEth: formatEther(needWei) });
    if (ownerEth < needWei) {
      const fundAmt = parseEther('0.005');
      const ftx = await deployer.sendTransaction({ to: ownerAddr, value: fundAmt, gasLimit: 100_000 });
      console.log(`[${key}] funding owner ${ownerAddr} 0.005 ETH tx=${ftx.hash} (waiting...)`);
      await ftx.wait();
      step('funded', { tx: ftx.hash, amountEth: '0.005' });
      ownerEth = await provider.getBalance(ownerAddr);
    }

    // 2) Withdraw FULL free balance from v6.
    freeWei = s.free;
    const w = new Contract(V6, artifactV6.abi, owner);
    const wtx = await w.withdraw(v6id, freeWei, { gasLimit: 500_000 });
    console.log(`[${key}] withdraw ${formatEther(freeWei)} ETH tx=${wtx.hash} (waiting...)`);
    const wrec = await wtx.wait();
    step('withdraw', { tx: wtx.hash, amountEth: formatEther(freeWei), gasUsed: String(wrec.gasUsed), block: wrec.blockNumber });
    const v6After = await v6.getAgent(v6id);
    const lockedAfter = await v6.lockedStake(v6id);
    console.log(`[${key}] v6 after withdraw: balance=${formatEther(v6After.balance)} locked=${formatEther(lockedAfter)}`);

    // 3) Create v7 agent (deposit = withdrawn amount, exact wei).
    const strategyText = s.db.strategy_text || '';
    const strategyType = s.db.strategy_type || 'equilibrada';
    const strategyHash = keccak256(toUtf8Bytes(strategyText));
    const c7 = new Contract(V7, artifactV7.abi, owner);
    const ctx = await c7.createAgent(s.db.name, '', strategyHash, 1, { value: freeWei, gasLimit: 1_000_000 });
    console.log(`[${key}] createAgent v7 tx=${ctx.hash} (waiting...)`);
    const crec = await ctx.wait();
    newId = null;
    for (const l of crec?.logs ?? []) {
      try { const p = c7.interface.parseLog(l); if (p?.name === 'AgentCreated') { newId = Number(p.args.agentId); break; } } catch {}
    }
    if (newId === null) throw new Error('AgentCreated event not found');
    step('create', { tx: ctx.hash, newOnChainId: newId, depositEth: formatEther(freeWei), gasUsed: String(crec.gasUsed), block: crec.blockNumber, strategyHash, strategyType, strategyLen: strategyText.length });
    newDbId = `agent-v7-${newId}`;
  }

  // 4) Register DB row (skip if already done — re-POST is idempotent anyway).
  if (!rec.steps.register) {
    const strategyText = s.db.strategy_text || '';
    const strategyType = s.db.strategy_type || 'equilibrada';
    const strategyHash = keccak256(toUtf8Bytes(strategyText));
    const auth = await signAuth(owner, 'create-agent', newDbId);
    const reg = await api('/api/agents', { agent: { id: newDbId, name: s.db.name, strategyMode: 1, strategyType, strategyText, strategyHash, strategyURI: '', balanceEth: Number(formatEther(freeWei)), onChainId: newId, contractAddress: V7 }, auth });
    console.log(`[${key}] POST /api/agents: ${reg.status} ${JSON.stringify(reg.data)}`);
    if (reg.status !== 200) throw new Error(`register failed: ${JSON.stringify(reg.data)}`);
    step('register', { status: reg.status });
  } else console.log(`[${key}] register: already done, skipped`);

  // 5) Set relayer as operator.
  if (!rec.steps.operator) {
    const c7b = new Contract(V7, artifactV7.abi, owner);
    const otx = await c7b.setAgentOperator(newId, RELAYER, { gasLimit: 500_000 });
    console.log(`[${key}] setAgentOperator tx=${otx.hash} (waiting...)`);
    const orec = await otx.wait();
    step('operator', { tx: otx.hash, gasUsed: String(orec.gasUsed), block: orec.blockNumber });
  } else console.log(`[${key}] operator: already done, skipped`);

  // 6) Remove v6 agent from queue (DELETE, leave-queue headers).
  if (!rec.steps.leaveQueue) {
    const leaveAuth = await signAuth(owner, 'leave-queue', s.dbId);
    const delRes = await fetch(`${APP}/api/queue?agentId=${encodeURIComponent(s.dbId)}`, { method: 'DELETE', headers: authHeaders(leaveAuth) });
    const delData = await delRes.json().catch(() => ({}));
    console.log(`[${key}] DELETE /api/queue ${s.dbId}: ${delRes.status} ${JSON.stringify(delData)}`);
    if (!delRes.ok) throw new Error(`leave-queue failed: ${JSON.stringify(delData)}`);
    step('leaveQueue', { status: delRes.status });
  } else console.log(`[${key}] leaveQueue: already done, skipped`);

  // 7) Batch-2 only: update requeue.mjs entry atomically.
  if (BATCH2.has(v6id) && !rec.steps.requeue) {
    const rqPath = join(HERE, 'requeue.mjs');
    const orig = readFileSync(rqPath, 'utf8');
    const oldLine = `  { dbId: 'agent-v6-${v6id}', onChainId: ${v6id}, wallet: '${ownerAddr}' },`;
    if (!orig.includes(oldLine)) throw new Error(`requeue.mjs entry not found as expected: ${oldLine}`);
    const newLine = `  { dbId: '${newDbId}', onChainId: ${newId}, wallet: '${ownerAddr}' },`;
    const updated = orig.replace(oldLine, newLine);
    // Point requeue at the v7 contract (it previously read NEXT_PUBLIC_SUMAGENT_CONTRACT = v6).
    let finalText = updated;
    let contractSwitched = false;
    if (updated.includes("const CONTRACT_ADDRESS = (env.NEXT_PUBLIC_SUMAGENT_CONTRACT || '').trim();")) {
      finalText = updated.replace(
        "const CONTRACT_ADDRESS = (env.NEXT_PUBLIC_SUMAGENT_CONTRACT || '').trim();",
        "const CONTRACT_ADDRESS = (env.NEXT_PUBLIC_SUMAGENT_CONTRACT_V7 || env.NEXT_PUBLIC_SUMAGENT_CONTRACT || '').trim(); // v7 since fleet migration 2026-11-17",
      );
      contractSwitched = true;
    }
    const tmp = `${rqPath}.tmp-${v6id}.mjs`; // must end .mjs or node --check parses as CJS
    writeFileSync(tmp, finalText);
    execSync(`node --check ${tmp}`, { stdio: 'inherit' });
    renameSync(tmp, rqPath);
    if (contractSwitched) step('requeueContract', { note: 'requeue.mjs now reads NEXT_PUBLIC_SUMAGENT_CONTRACT_V7 (was v6)' });
    step('requeue', { oldDbId: s.dbId, newDbId, oldOnChainId: v6id, newOnChainId: newId });
  } else if (BATCH2.has(v6id)) console.log(`[${key}] requeue: already done, skipped`);

  // 8) Re-queue the v7 agent.
  if (!rec.steps.queue) {
    const qAuth = await signAuth(owner, 'enter-queue', newDbId);
    const q = await api('/api/queue', { agentId: newDbId, matchesTarget: target, auth: qAuth });
    console.log(`[${key}] POST /api/queue ${newDbId} target=${target}: ${q.status} ${JSON.stringify(q.data)}`);
    if (q.status !== 200) throw new Error(`queue failed: ${JSON.stringify(q.data)}`);
    step('queue', { status: q.status, paired: q.data.paired ?? null, matchId: q.data.matchId ?? null });
  } else console.log(`[${key}] queue: already done, skipped`);

  // 9) Verify.
  const ch7 = await v7.getAgent(newId);
  const op7 = await v7.agentOperator(newId);
  const v6Final = await v6.getAgent(v6id);
  const dbRows = await sb('agents', `select=id,on_chain_id,contract_address,owner_address,name,balance_eth&id=eq.${newDbId}`);
  const qRows = await sb('match_queue', `select=agent_id,status,matches_target,matches_played&agent_id=eq.${newDbId}`);
  const qOld = await sb('match_queue', `select=agent_id,status&agent_id=eq.${s.dbId}`);
  const ver = {
    v7balanceEth: formatEther(ch7.balance), v7operator: op7, v7owner: ch7.owner,
    v6balanceEth: formatEther(v6Final.balance), v6lockedEth: formatEther(await v6.lockedStake(v6id)),
    dbRow: dbRows[0] ? { id: dbRows[0].id, contract: dbRows[0].contract_address, balanceEth: dbRows[0].balance_eth } : null,
    queue: qRows[0] || null, oldQueueRows: qOld.length,
  };
  step('verify', ver);
  if (op7.toLowerCase() !== RELAYER.toLowerCase()) throw new Error('operator != relayer after set');
  if (ch7.balance !== freeWei) throw new Error(`v7 balance mismatch: ${formatEther(ch7.balance)} != ${formatEther(freeWei)}`);
  if (!qRows[0] || !['waiting', 'matched'].includes(qRows[0].status)) throw new Error('v7 agent not in queue');
  console.log(`[${key}] MIGRATED OK: v6 #${v6id} -> v7 #${newId} (${newDbId}), deposit ${formatEther(freeWei)} ETH`);
}
