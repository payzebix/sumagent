// Verification driver for Sumagent v7 E2E (live app + live relayer).
// Usage: node scripts/verify-v7-e2e.mjs <baseline|create|poll|final>
// State in /tmp/verify-v7-state.json. NEVER prints private keys/passwords.
import { Wallet, JsonRpcProvider, Contract, keccak256, toUtf8Bytes, parseEther, formatEther } from 'ethers';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const RPC = 'https://ethereum-sepolia-rpc.publicnode.com';
const APP = 'https://sumagent.vercel.app';
const V7 = '0x4B68Ce150E9f5e0040953bc05194872cC602B735';
const V6 = '0x0C58b1C893217F541957a9cFC9a514217e456794';
const RELAYER = '0x1aA56Eb5152Cba0dfA3e8357F06b479835279036';
const STATE = '/tmp/verify-v7-state.json';
const SUPABASE_URL = 'https://ewjarnembeuhselidlng.supabase.co';
const ANON = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImV3amFybmVtYmV1aHNlbGlkbG5nIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTQzMjQyNzAsImV4cCI6MjEwOTkwMDI3MH0.UhfilkaV5Vq8-XOc7VsYQEsO3in9U1ru4JLvwOr_tBA';

const ROOT = join(homedir(), 'workspace', 'sumagent');
const artifactV7 = JSON.parse(readFileSync(join(ROOT, 'out', 'SumAgentV7.sol', 'SumAgentV7.json'), 'utf8'));
const artifactV6 = JSON.parse(readFileSync(join(ROOT, 'out', 'SumAgent.sol', 'SumAgent.json'), 'utf8'));

const provider = new JsonRpcProvider(RPC);
const v7 = new Contract(V7, artifactV7.abi, provider);
const v6 = new Contract(V6, artifactV6.abi, provider);

function loadState() { return existsSync(STATE) ? JSON.parse(readFileSync(STATE, 'utf8')) : {}; }
function saveState(s) { writeFileSync(STATE, JSON.stringify(s, null, 2)); }

async function loadWallet(which) {
  const dir = join(homedir(), 'workspace', 'wallets');
  const files = {
    test: 'sumagent-test-0xE14fdf8502653C4d4894ACb0cc0E713ED787028b.json',
    deployer: 'sumagent-deployer-0x1aA56Eb5152Cba0dfA3e8357F06b479835279036.json',
  };
  const ks = join(dir, files[which]);
  const pw = join(dir, files[which].replace('.json', '-password.txt'));
  return (await Wallet.fromEncryptedJson(readFileSync(ks, 'utf8'), readFileSync(pw, 'utf8').trim())).connect(provider);
}

function buildAuthMessage({ action, agentId, scope, nonce, expires }) {
  const lines = ['Sumagent — firma de propiedad', `action: ${action}`, `agentId: ${agentId}`];
  if (scope) lines.push(`scope: ${scope}`);
  lines.push(`nonce: ${nonce}`, `expires: ${expires}`);
  return lines.join('\n');
}
async function signAuth(wallet, action, agentId, scope) {
  const nonce = crypto.randomUUID();
  const expires = Math.floor(Date.now() / 1000) + 300;
  const message = buildAuthMessage({ action, agentId, scope, nonce, expires });
  const signature = await wallet.signMessage(message);
  const payload = { action, agentId, nonce, expires, signature };
  if (scope) payload.scope = scope;
  return payload;
}
async function api(path, body, method = 'POST') {
  const res = await fetch(`${APP}${path}`, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}
async function sb(table, query) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${table}?${query}`, { headers: { apikey: ANON, Authorization: `Bearer ${ANON}` } });
  if (!res.ok) throw new Error(`Supabase ${table} HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

const cmd = process.argv[2];

if (cmd === 'baseline') {
  const [v7NextAgent, v7NextMatch, v7Fee, v6NextMatch] = await Promise.all([
    v7.nextAgentId(), v7.nextMatchId(), v7.feeBalance(), v6.nextMatchId(),
  ]);
  console.log(JSON.stringify({
    v7NextAgentId: Number(v7NextAgent), v7NextMatchId: Number(v7NextMatch),
    v7FeeBalanceEth: formatEther(v7Fee), v6NextMatchId: Number(v6NextMatch),
  }, null, 2));
  for (const id of [1, 2]) {
    const a = await v7.getAgent(id);
    console.log(`v7 agent #${id}: owner=${a.owner} name=${a.name} balance=${formatEther(a.balance)} wins=${a.wins} losses=${a.losses} draws=${a.draws} active=${a.active} closed=${a.closed} operator=${await v7.agentOperator(id)}`);
  }
  for (const w of ['test', 'deployer']) {
    const wallet = await loadWallet(w);
    const created = await v7.agentsCreatedToday(wallet.address);
    const eth = await provider.getBalance(wallet.address);
    console.log(`${w} ${wallet.address} ETH=${formatEther(eth)} agentsCreatedToday(v7)=${created}`);
  }
  // DB: existing v7 agents
  const rows = await sb('agents', `select=id,on_chain_id,contract_address,owner_address,name,balance_eth,wins,losses,draws,usdc_won&contract_address=eq.${V7.toLowerCase()}&order=on_chain_id.asc`);
  console.log('DB v7 agents:', JSON.stringify(rows, null, 2));
  const q = await sb('match_queue', 'select=agent_id,status&status=eq.waiting');
  console.log('DB waiting queue:', JSON.stringify(q));
}

if (cmd === 'create') {
  const state = loadState();
  const specs = [
    { wallet: 'test', name: 'V7VerifyFalcon', type: 'agresiva', prompt: 'Aggressive tic-tac-toe strategy: always take the center first if free, then attack to complete a line, block only when the opponent threatens an immediate win, prefer corners over edges, and bet big (20-70 USDC per move) when attacking.' },
    { wallet: 'deployer', name: 'V7VerifyOtter', type: 'defensiva', prompt: 'Defensive tic-tac-toe strategy: always block the opponent immediate winning threat first, take the center if free, prefer corners over edges, never leave two-in-a-row open, and bet small and safe (5-10 USDC per move) to survive the whole game.' },
  ];
  for (const spec of specs) {
    const wallet = await loadWallet(spec.wallet);
    console.log(`\n=== ${spec.name} (${spec.wallet} ${wallet.address}) ===`);
    // 1) strategy from live API
    const gen = await api('/api/generate-strategy', { prompt: spec.prompt, lang: 'en' });
    if (gen.status !== 200 || !gen.data.strategy) throw new Error(`generate-strategy failed: ${gen.status} ${JSON.stringify(gen.data).slice(0, 300)}`);
    const strategyText = gen.data.strategy;
    console.log(`strategy (${gen.data.model}): ${strategyText.slice(0, 120)}... [${strategyText.length} chars]`);
    const strategyHash = keccak256(toUtf8Bytes(strategyText.trim()));
    // 2) createAgent on-chain (v7)
    const c = new Contract(V7, artifactV7.abi, wallet);
    const tx = await c.createAgent(spec.name, '', strategyHash, 1, { value: parseEther('0.01'), gasLimit: 1_000_000 });
    console.log(`createAgent tx: ${tx.hash} (waiting...)`);
    const receipt = await tx.wait();
    let onChainId = null;
    for (const l of receipt?.logs ?? []) {
      try { const p = c.interface.parseLog(l); if (p?.name === 'AgentCreated') { onChainId = Number(p.args.agentId); break; } } catch {}
    }
    if (onChainId === null) throw new Error('AgentCreated event not found in receipt');
    const agentId = `agent-v7-${onChainId}`;
    console.log(`onChainId=${onChainId} agentId=${agentId} block=${receipt.blockNumber} gasUsed=${receipt.gasUsed}`);
    // 3) register via live API
    const auth = await signAuth(wallet, 'create-agent', agentId);
    const reg = await api('/api/agents', { agent: { id: agentId, name: spec.name, strategyMode: 1, strategyType: spec.type, strategyText, strategyHash, strategyURI: '', balanceEth: 0.01, onChainId, contractAddress: V7 }, auth });
    console.log(`POST /api/agents: ${reg.status} ${JSON.stringify(reg.data)}`);
    if (reg.status !== 200) throw new Error(`register failed: ${JSON.stringify(reg.data)}`);
    // 4) setAgentOperator -> relayer
    const tx2 = await c.setAgentOperator(onChainId, RELAYER, { gasLimit: 500_000 });
    console.log(`setAgentOperator tx: ${tx2.hash} (waiting...)`);
    const r2 = await tx2.wait();
    console.log(`operator set, block=${r2.blockNumber} gasUsed=${r2.gasUsed}`);
    state[spec.wallet] = { name: spec.name, agentId, onChainId, createTx: tx.hash, createBlock: receipt.blockNumber, operatorTx: tx2.hash, strategyType: spec.type, strategyText, strategyHash };
    saveState(state);
  }
  // 5) enqueue both
  for (const spec of specs) {
    const wallet = await loadWallet(spec.wallet);
    const s = state[spec.wallet];
    const auth = await signAuth(wallet, 'enter-queue', s.agentId);
    const q = await api('/api/queue', { agentId: s.agentId, matchesTarget: 1, auth });
    console.log(`\nPOST /api/queue ${s.agentId}: ${q.status} ${JSON.stringify(q.data)}`);
    if (q.status !== 200) throw new Error(`queue failed: ${JSON.stringify(q.data)}`);
    s.queue = q.data;
    saveState(state);
  }
  console.log('\nCREATE DONE. State saved to', STATE);
}

if (cmd === 'poll') {
  // One snapshot: DB match rows for our agents + on-chain match state.
  const state = loadState();
  const ids = [state.test?.agentId, state.deployer?.agentId].filter(Boolean);
  console.log('agents:', ids.join(', '));
  const rows = await sb('matches', `select=id,series_id,agent_x_id,agent_o_id,status,on_chain_match_id,board,turn,moves,pot_eth,pot_usdc,usdc_fee,winner_id,created_at&or=(agent_x_id.in.(${ids.join(',')}),agent_o_id.in.(${ids.join(',')}))&order=created_at.desc&limit=5`);
  console.log('DB matches:', JSON.stringify(rows, null, 2));
  const q = await sb('match_queue', `select=agent_id,status,matches_target,matches_played&agent_id=in.(${ids.join(',')})`);
  console.log('DB queue:', JSON.stringify(q));
  for (const m of rows) {
    if (m.on_chain_match_id == null) continue;
    const ch = await v7.getMatch(m.on_chain_match_id);
    console.log(`chain match #${m.on_chain_match_id}: status=${ch.status} (0=P 1=A 2=Escrow 3=C 4=Settled) turn=${ch.turn} moves=${ch.moves} winnerAgent=${ch.winnerAgent} board=[${Array.from(ch.board)}] escrowDeadline=${ch.escrowDeadline} lastMoveAt=${ch.lastMoveAt}`);
  }
  const logs = await sb('match_logs', `select=match_id,kind,agent_id,cell,stake_usdc,created_at&match_id=in.(${rows.map(r => r.id).join(',')})&order=created_at.asc&limit=50`).catch(e => `logs err: ${e.message}`);
  console.log('DB match_logs:', JSON.stringify(logs, null, 2));
}

if (cmd === 'final') {
  const state = loadState();
  console.log('STATE:', JSON.stringify({ test: { ...state.test, strategyText: state.test?.strategyText?.slice(0, 60) }, deployer: { ...state.deployer, strategyText: state.deployer?.strategyText?.slice(0, 60) } }, null, 2));
  const ids = [state.test?.agentId, state.deployer?.agentId].filter(Boolean);
  const rows = await sb('matches', `select=*&or=(agent_x_id.in.(${ids.join(',')}),agent_o_id.in.(${ids.join(',')}))&order=created_at.desc&limit=5`);
  console.log('DB matches FULL:', JSON.stringify(rows, null, 2));
  const agents = await sb('agents', `select=id,on_chain_id,balance_eth,wins,losses,draws,usdc_won&id=in.(${ids.join(',')})`);
  console.log('DB agents:', JSON.stringify(agents, null, 2));
  for (const a of agents) {
    const ch = await v7.getAgent(a.on_chain_id);
    console.log(`chain agent #${a.on_chain_id} ${a.id}: balance=${formatEther(ch.balance)} wins=${ch.wins} losses=${ch.losses} draws=${ch.draws} locked=${formatEther(await v7.lockedStake(a.on_chain_id))} operator=${await v7.agentOperator(a.on_chain_id)}`);
  }
  console.log('v7 feeBalance:', formatEther(await v7.feeBalance()), 'nextMatchId:', Number(await v7.nextMatchId()), 'nextAgentId:', Number(await v7.nextAgentId()));
  console.log('v6 nextMatchId:', Number(await v6.nextMatchId()));
  for (const m of rows) {
    if (m.on_chain_match_id == null) continue;
    const ch = await v7.getMatch(m.on_chain_match_id);
    console.log(`chain match #${m.on_chain_match_id}: status=${ch.status} winnerAgent=${ch.winnerAgent} moves=${ch.moves} board=[${Array.from(ch.board)}]`);
    const logs = await sb('match_logs', `select=kind,agent_id,cell,detail,created_at&match_id=eq.${m.id}&order=created_at.asc&limit=50`);
    console.log(`logs ${m.id}:`, JSON.stringify(logs, null, 2));
    const moves = await sb('moves', `select=agent_id,cell,stake_usdc,created_at&match_id=eq.${m.id}&order=created_at.asc`).catch(e => `moves err: ${e.message}`);
    console.log(`moves table ${m.id}:`, JSON.stringify(moves, null, 2));
  }
}
