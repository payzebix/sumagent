// Completa manualmente migraciones v8->v9 cuyo withdraw se minó pero el
// createAgent nunca corrió (falso fallo por lectura RPC desactualizada en
// la pasada 3). Reutiliza los fondos ya retirados (en la wallet del dueño).
// Pasos por agente: createAgent en v9 (value = retirado) -> setAgentOperator
// (mismo operador v8) -> POST /api/agents -> verificación on-chain.
// Uso: node complete-partial-migration.mjs <v8id> <amountEth>
// Ejemplo: node complete-partial-migration.mjs 53 0.00697
import { Wallet, JsonRpcProvider, Contract, formatEther, parseEther, ZeroAddress } from 'ethers';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const RPC = 'https://ethereum-sepolia-rpc.publicnode.com';
const APP = 'https://sumagent.vercel.app';
const V8 = '0x497f7f785036ce0Ed914A8995686E280961D3893';
const V9 = '0xc60B4F633DFB7f3Ce7405c1279Bd3bC88F78f9f4';
const ROOT = join(homedir(), 'workspace', 'sumagent');
const WALLETS_DIR = join(homedir(), 'workspace', 'wallets');
const a8 = JSON.parse(readFileSync(join(ROOT, 'out', 'SumAgentV8.sol', 'SumAgentV8.json'), 'utf8'));
const a9 = JSON.parse(readFileSync(join(ROOT, 'out', 'SumAgentV9.sol', 'SumAgentV9.json'), 'utf8'));
const provider = new JsonRpcProvider(RPC);
const v8 = new Contract(V8, a8.abi, provider);
const v9 = new Contract(V9, a9.abi, provider);

function loadEnv() {
  const env = { ...process.env };
  for (const line of readFileSync(join(ROOT, '.env.local'), 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !(m[1] in env)) env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
  return env;
}
const env = loadEnv();
const SUPABASE_URL = env.NEXT_PUBLIC_SUPABASE_URL.trim();
const SUPABASE_ANON = env.NEXT_PUBLIC_SUPABASE_ANON_KEY.trim();

function findKeystore(address) {
  const lower = address.toLowerCase();
  const hit = readdirSync(WALLETS_DIR).filter((f) => f.endsWith('.json')).find((f) => f.toLowerCase().includes(lower));
  return hit ? join(WALLETS_DIR, hit) : null;
}
async function loadWallet(address) {
  const ks = findKeystore(address);
  if (!ks) return null;
  const w = await Wallet.fromEncryptedJson(readFileSync(ks, 'utf8'), readFileSync(ks.replace(/\.json$/, '-password.txt'), 'utf8').trim());
  return w.connect(provider);
}
async function sbSelect(table, query) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${table}?${query}`, { headers: { apikey: SUPABASE_ANON, Authorization: `Bearer ${SUPABASE_ANON}` } });
  if (!res.ok) throw new Error(`Supabase ${table} HTTP ${res.status}`);
  return res.json();
}
async function findV9AgentByOwnerName(owner, name) {
  const nextId = Number(await v9.nextAgentId());
  for (let id = 1; id < nextId; id++) {
    try {
      const g = await v9.getAgent(id);
      if (g.owner.toLowerCase() === owner.toLowerCase() && g.name === name) return id;
    } catch { /* hueco */ }
  }
  return null;
}

const v8id = Number(process.argv[2]);
const amountEth = process.argv[3];
if (!v8id || !amountEth) { console.error('Uso: node complete-partial-migration.mjs <v8id> <amountEth>'); process.exit(1); }
const amount = parseEther(amountEth);
const tag = `[agent-v8-${v8id}]`;

const g = await v8.getAgent(v8id);
const locked = await v8.lockedStake(v8id);
const op = await v8.agentOperator(v8id);
const ownerAddr = g.owner;
console.log(`${tag} ${g.name}: v8 balance=${formatEther(g.balance)} locked=${formatEther(locked)} op=${op} owner=${ownerAddr}`);
if (g.balance !== 0n) throw new Error('v8 balance != 0: se esperaba un withdraw ya ejecutado');
if (locked !== 0n) throw new Error('lockedStake != 0: agente en partida, no completar ahora');
const dup = await findV9AgentByOwnerName(ownerAddr, g.name);
if (dup) throw new Error(`ya existe un agente v9 con ese dueño/nombre: v9 #${dup}`);
const createdToday = Number(await v9.agentsCreatedToday(ownerAddr));
const maxPerDay = Number(await v9.MAX_AGENTS_PER_OWNER_PER_DAY());
console.log(`${tag} createdToday=${createdToday}/${maxPerDay}`);
if (createdToday >= maxPerDay) throw new Error('tope diario de creaciones alcanzado');
const wallet = await loadWallet(ownerAddr);
if (!wallet) throw new Error('sin keystore para el dueño');
const ownerEth = await provider.getBalance(ownerAddr);
console.log(`${tag} ownerEth=${formatEther(ownerEth)} (value ${amountEth} + gas)`);
if (ownerEth < amount + parseEther('0.002')) throw new Error('dueño sin ETH suficiente para value+gas');

const c9 = new Contract(V9, a9.abi, wallet);
const ctx = await c9.createAgent(g.name, g.strategyURI, g.strategyHash, g.strategyMode, { value: amount, gasLimit: 1_000_000 });
console.log(`${tag} createAgent v9 tx=${ctx.hash} (waiting...)`);
const crec = await ctx.wait();
let newId = null;
for (const l of crec?.logs ?? []) {
  try { const p = c9.interface.parseLog(l); if (p?.name === 'AgentCreated') { newId = Number(p.args.agentId); break; } } catch { /* otro contrato */ }
}
if (newId === null) throw new Error('AgentCreated event not found');
const newDbId = `agent-v9-${newId}`;
console.log(`${tag} created v9 #${newId} (${newDbId}) tx=${ctx.hash}`);

if (op && op !== ZeroAddress) {
  const otx = await c9.setAgentOperator(newId, op, { gasLimit: 500_000 });
  console.log(`${tag} setAgentOperator ${op} tx=${otx.hash} (waiting...)`);
  await otx.wait();
} else {
  console.log(`${tag} sin operador previo, no se asigna`);
}

const rows = await sbSelect('agents', `select=strategy_text,strategy_type&id=eq.agent-v8-${v8id}`);
const db = rows[0] || {};
const nonce = randomUUID();
const expires = Math.floor(Date.now() / 1000) + 300;
const message = ['Sumagent — firma de propiedad', 'action: create-agent', `agentId: ${newDbId}`, `nonce: ${nonce}`, `expires: ${expires}`].join('\n');
const signature = await wallet.signMessage(message);
const res = await fetch(`${APP}/api/agents`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    agent: {
      id: newDbId, name: g.name, strategyMode: Number(g.strategyMode), strategyType: db.strategy_type || 'equilibrada',
      strategyText: db.strategy_text || '', strategyHash: g.strategyHash, strategyURI: g.strategyURI || '',
      balanceEth: Number(formatEther(amount)), onChainId: newId, contractAddress: V9,
    },
    auth: { action: 'create-agent', agentId: newDbId, nonce, expires, signature },
  }),
});
const data = await res.json().catch(() => ({}));
console.log(`${tag} POST /api/agents: ${res.status} ${JSON.stringify(data).slice(0, 200)}`);
if (res.status !== 200 && res.status !== 201) throw new Error(`register failed HTTP ${res.status}`);

const ch9 = await v9.getAgent(newId);
const op9 = await v9.agentOperator(newId);
if (ch9.owner.toLowerCase() !== ownerAddr.toLowerCase()) throw new Error('v9 owner mismatch');
if (ch9.balance !== amount) throw new Error(`v9 balance mismatch: ${formatEther(ch9.balance)} != ${amountEth}`);
if (op && op !== ZeroAddress && op9.toLowerCase() !== op.toLowerCase()) throw new Error('v9 operator mismatch');
console.log(`${tag} MIGRATED OK (manual) -> ${newDbId} (v9 #${newId}), ${amountEth} ETH, op=${op9}`);
