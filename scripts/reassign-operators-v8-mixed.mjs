import { Wallet, JsonRpcProvider, Contract } from 'ethers';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const RPC = 'https://ethereum-sepolia-rpc.publicnode.com';
const V8 = '0x497f7f785036ce0Ed914A8995686E280961D3893';
const RELAYER1 = '0x1aA56Eb5152Cba0dfA3e8357F06b479835279036';
const RELAYER2 = '0x5741F166D1063cD8d9E1f27efC2d8EbB26B6ad76';
const RELAYER3 = '0x6D273278d2e97590737231dD1B39BDD2eee548B3';
const RELAYERS = [RELAYER1, RELAYER2, RELAYER3];
const USER_MAIN = '0x898116872cc7a0c093bfaec82d9ddd3f0de65a0a';

// Grupo relayer por on_chain_id: floor(id/3)%3 -> R1/R2/R3. Mezcla
// estrategias en cada relayer (el lote 11-70 rota agr/def/equ cada 3 ids,
// así que un bloque de 3 consecutivos —una wallet— cae entero en un
// relayer con sus 3 estrategias). El dueño usuario siempre va a R1.
function targetRelayer(onChainId, owner) {
  if (owner.toLowerCase() === USER_MAIN) return RELAYER1;
  const g = Math.floor(onChainId / 3) % 3;
  return RELAYERS[g];
}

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
const readC = new Contract(V8, art.abi, provider);

async function loadOwner(owner) {
  const o = owner.toLowerCase();
  for (const f of readdirSync(walletsDir).filter(f => f.endsWith('.json'))) {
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
const byOwner = new Map();
let alreadyOk = 0;
for (const a of agents) {
  const target = targetRelayer(a.on_chain_id, a.owner_address);
  const current = await readC.agentOperator(a.on_chain_id);
  if (current.toLowerCase() === target.toLowerCase()) { alreadyOk++; continue; }
  const key = a.owner_address.toLowerCase();
  if (!byOwner.has(key)) byOwner.set(key, []);
  byOwner.get(key).push({ ...a, target });
}
console.log('ya correctos:', alreadyOk, '| a cambiar:', [...byOwner.values()].flat().length, 'en', byOwner.size, 'dueños');
const allTxs = [];
for (const [ownerAddr, list] of byOwner) {
  const owner = await loadOwner(ownerAddr);
  if (!owner) { console.log('FAIL sin keystore dueño', ownerAddr, list.map(x=>x.id).join(',')); continue; }
  const c = new Contract(V8, art.abi, owner);
  let nonce = await provider.getTransactionCount(owner.address, 'pending');
  for (const a of list) {
    try {
      const tx = await c.setAgentOperator(a.on_chain_id, a.target, { gasLimit: 200_000, nonce: nonce++ });
      allTxs.push({ id: a.id, hash: tx.hash });
    } catch (e) {
      console.log('FAIL envío', a.id, e.message.slice(0, 100));
    }
  }
}
console.log('txs enviados:', allTxs.length, 'esperando confirmación...');
const receipts = await Promise.allSettled(allTxs.map(t => provider.waitForTransaction(t.hash, 1, 120_000)));
let ok = 0, fail = 0;
for (let i = 0; i < allTxs.length; i++) {
  const rc = receipts[i];
  if (rc.status === 'fulfilled' && rc.value && rc.value.status === 1) ok++;
  else { console.log('FAIL confirmación', allTxs[i].id, allTxs[i].hash); fail++; }
}
let verOk = 0; const verBad = [];
for (const a of agents) {
  const target = targetRelayer(a.on_chain_id, a.owner_address);
  const op = (await readC.agentOperator(a.on_chain_id)).toLowerCase();
  if (op === target.toLowerCase()) verOk++;
  else verBad.push(a.id);
}
console.log(`verificación: correctos=${verOk} aún mal=${verBad.length} ${verBad.join(',')||''}`);
console.log(`txs: ok=${ok} fallos=${fail}`);
