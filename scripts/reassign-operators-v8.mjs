import { Wallet, JsonRpcProvider, Contract } from 'ethers';
import { readFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const RPC = 'https://ethereum-sepolia-rpc.publicnode.com';
const V8 = '0x497f7f785036ce0Ed914A8995686E280961D3893';
const RELAYER1 = '0x1aA56Eb5152Cba0dfA3e8357F06b479835279036'; // deployer, agresiva
const RELAYER2 = '0x5741F166D1063cD8d9E1f27efC2d8EbB26B6ad76'; // defensiva
const RELAYER3 = '0x6D273278d2e97590737231dD1B39BDD2eee548B3'; // equilibrada
const TARGET = { agresiva: RELAYER1, defensiva: RELAYER2, equilibrada: RELAYER3 };

function loadEnv() {
  const env = { ...process.env };
  const file = join(homedir(), 'workspace', 'sumagent', '.env.local');
  if (existsSync(file)) {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m && !(m[1] in env)) env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }
  return env;
}
const env = loadEnv();
const H = { apikey: env.NEXT_PUBLIC_SUPABASE_ANON_KEY, Authorization: 'Bearer ' + env.NEXT_PUBLIC_SUPABASE_ANON_KEY };
const provider = new JsonRpcProvider(RPC);
const art = JSON.parse(readFileSync('out/SumAgentV8.sol/SumAgentV8.json', 'utf8'));
const walletsDir = join(homedir(), 'workspace', 'wallets');

async function loadOwner(owner) {
  const o = owner.toLowerCase();
  // Buscar keystore del dueño en ~/workspace/wallets
  const fs = await import('node:fs');
  const files = fs.readdirSync(walletsDir).filter(f => f.endsWith('.json'));
  for (const f of files) {
    const m = f.match(/0x[0-9a-fA-F]{40}/);
    if (m && m[0].toLowerCase() === o) {
      const pwFile = join(walletsDir, f.replace(/\.json$/, '-password.txt'));
      const w = await Wallet.fromEncryptedJson(readFileSync(join(walletsDir, f), 'utf8'), readFileSync(pwFile, 'utf8').trim());
      return w.connect(provider);
    }
  }
  return null;
}

const r = await fetch(env.NEXT_PUBLIC_SUPABASE_URL + '/rest/v1/agents?select=id,on_chain_id,strategy_type,owner_address&contract_address=eq.0x497f7f785036ce0ed914a8995686e280961d3893&order=on_chain_id&limit=100', { headers: H });
const agents = await r.json();
const contract = new Contract(V8, art.abi, provider);
let done = 0, skipped = 0, failed = 0;
const ownerCache = new Map();
for (const a of agents) {
  if (a.id === 'agent-v8-10') { console.log('skip agent-v8-10 SharpScorpion (dueño usuario, queda con relayer 1)'); skipped++; continue; }
  const target = TARGET[a.strategy_type];
  if (!target) { console.log('skip', a.id, 'sin strategy_type'); skipped++; continue; }
  const current = await contract.agentOperator(a.on_chain_id);
  if (current.toLowerCase() === target.toLowerCase()) { done++; continue; }
  let owner = ownerCache.get(a.owner_address.toLowerCase());
  if (!owner) {
    owner = await loadOwner(a.owner_address);
    if (!owner) { console.log('FAIL', a.id, 'sin keystore del dueño', a.owner_address); failed++; continue; }
    ownerCache.set(a.owner_address.toLowerCase(), owner);
  }
  try {
    const c = new Contract(V8, art.abi, owner);
    const tx = await c.setAgentOperator(a.on_chain_id, target, { gasLimit: 200_000 });
    await tx.wait();
    const after = await contract.agentOperator(a.on_chain_id);
    if (after.toLowerCase() === target.toLowerCase()) { done++; }
    else { console.log('FAIL', a.id, 'operador tras tx:', after); failed++; }
  } catch (e) {
    console.log('FAIL', a.id, e.message.slice(0, 120)); failed++;
  }
}
console.log(`operadores: ok=${done} saltados=${skipped} fallos=${failed}`);
