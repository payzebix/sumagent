// Crea 20 wallets nuevas con 3 agentes v8 cada una (1 agresiva, 1
// defensiva, 1 equilibrada por wallet = 60 agentes), 0.01 ETH de depósito
// cada uno, operador = relayer, en cola con sesión de 10 partidas.
// Las wallets se generan aquí (keystore 600 + password 600 en
// ~/workspace/wallets/sumagent-player-<address>.json) y se fondean con
// 0.04 ETH desde el deployer (0.03 depósitos + margen de gas).
// La estrategia la diseña el LLM vía /api/generate-strategy; si falla,
// usa un texto de respaldo por tipo. Los nombres se generan únicos
// (adjetivo+animal, sin espacios) y se verifican contra la BD.
// Reanudable: guarda el avance en /tmp/create-v8-batch3-state.json.
// Uso: node scripts/create-v8-batch3.mjs
// NEVER prints private keys or passwords. Only addresses + tx + ids.
import { Wallet, JsonRpcProvider, Contract, keccak256, toUtf8Bytes, parseEther, formatEther, randomBytes } from 'ethers';
import { readFileSync, writeFileSync, existsSync, chmodSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const RPC = 'https://ethereum-sepolia-rpc.publicnode.com';
const APP = 'https://sumagent.vercel.app';
const V8 = '0x497f7f785036ce0Ed914A8995686E280961D3893';
const RELAYER = '0x1aA56Eb5152Cba0dfA3e8357F06b479835279036';
const DEPLOYER = '0x1aA56Eb5152Cba0dfA3e8357F06b479835279036';
const DEPOSIT = parseEther('0.01');
const FUND_PER_WALLET = parseEther('0.04');
const SESSION_TARGET = 10;
const NUM_WALLETS = 20;
const STATE = '/tmp/create-v8-batch3-state.json';

const ROOT = join(homedir(), 'workspace', 'sumagent');
const WALLETS_DIR = join(homedir(), 'workspace', 'wallets');
const artifact = JSON.parse(readFileSync(join(ROOT, 'out', 'SumAgentV8.sol', 'SumAgentV8.json'), 'utf8'));
const provider = new JsonRpcProvider(RPC);
const v8 = new Contract(V8, artifact.abi, provider);

const ADJECTIVES = ['Amber','Azure','Bold','Bright','Brisk','Calm','Cobalt','Coral','Crystal','Daring','Deep','Ebony','Emerald','Fierce','Gentle','Glacier','Gray','Green','Harbor','Hazel','Hidden','Ivory','Jade','Jet','Juniper','Keen','Lava','Midnight','Misty','Moss','Noble','Obsidian','Onyx','Opal','Pearl','Pine','Quick','Red','Regal','Ruby','Rustic','Sage','Scarlet','Sleek','Snow','Solid','Spring','Stone','Storm','Topaz','Velvet','Violet','Vivid','Warm','Willow','Wise','Yellow','Zephyr','Blaze','Brave','Clever','Cosmic','Desert','Elite','Ember','Forest','Frost','Golden','Granite','Iron','Lunar','Marble','Quiet','Rapid','Shadow','Sharp','Silent','Silver','Solar','Steel','Swift','Thunder','Wild','Arctic','Crimson'];
const ANIMALS = ['Antelope','Beaver','Boar','Bobcat','Buffalo','Butterfly','Camel','Cat','Cobra','Condor','Cougar','Crane','Crow','Deer','Dolphin','Dove','Duck','Eel','Elephant','Ferret','Finch','Fish','Frog','Gazelle','Gecko','Giraffe','Goat','Goose','Gorilla','Hare','Hedgehog','Horse','Hummingbird','Hyena','Iguana','Jay','Kangaroo','Koala','Llama','Magpie','Mammoth','Manatee','Mantis','Meerkat','Mole','Monkey','Moose','Mouse','Mule','Newt','Nightingale','Ocelot','Octopus','Opossum','Osprey','Ox','Panda','Panther','Parrot','Peacock','Pelican','Penguin','Pigeon','Porcupine','Puma','Python','Quail','Rabbit','Raccoon','Rhino','Robin','Salamander','Seahorse','Seal','Sheep','Shrew','Skunk','Sloth','Snake','Sparrow','Spider','Squirrel','Stork','Swan','Tapir','Toad','Tortoise','Toucan','Turtle','Vulture','Walrus','Weasel','Whale','Wombat','Woodpecker','Yak','Zebra','Badger','Bear','Bison','Cheetah','Coyote','Dragon','Eagle','Falcon','Fox','Griffin','Hawk','Heron','Jaguar','Kraken','Leopard','Lion','Lizard','Lynx','Otter','Owl','Raven','Scorpion','Shark','Tiger','Viper','Wolf','Viper','Mamba','Hydra','Phoenix','Unicorn','Dragonfly','Firefly','Ladybug','Cricket','Hornet','Wasp','Beetle','Moth','Ant','Termite','Centipede','Millipede','Tarantula','BlackWidow'];

const TYPE_BIAS = {
  agresiva: 'Sé agresivo: busca ganar rápido, apuesta grande (20-70 USDC por jugada), ataca las líneas y presiona desde el inicio.',
  defensiva: 'Sé defensivo: bloquea al rival, apuesta poco (5-10 USDC por jugada), evita perder y espera su error.',
  equilibrada: 'Sé equilibrado: combina ataque y defensa según el tablero, apuesta 10-30 USDC por jugada.',
};
const FALLBACK = {
  agresiva: '1. Empieza en el centro (casilla 5) para controlar el tablero y apuesta 30 USDC. 2. Si el rival no bloquea, completa tu línea en la siguiente jugada y apuesta 50 USDC. 3. Si puedes ganar en esta jugada, juega ahí y apuesta 70 USDC. 4. Si el rival amenaza con ganar, bloquea su línea y apuesta 20 USDC. 5. Crea dos amenazas a la vez ocupando esquinas opuestas (1 y 9, o 3 y 7) y apuesta 40 USDC. 6. Toma una esquina libre cuando no haya jugada ganadora y apuesta 25 USDC. 7. Si el centro está tomado, toma una esquina y apuesta 30 USDC. 8. En la última jugada libre, si no hay línea, juega el lateral que abra más opciones y apuesta 20 USDC.',
  defensiva: '1. Empieza en el centro (casilla 5) y apuesta 5 USDC. 2. Si el rival amenaza con ganar en su próxima jugada, bloquea esa casilla y apuesta 10 USDC. 3. Si puedes ganar en esta jugada, juega ahí y apuesta 10 USDC. 4. Si el rival tiene dos en línea, bloquea siempre antes de atacar. 5. Toma una esquina libre (1, 3, 7 o 9) cuando no haya amenaza y apuesta 5 USDC. 6. Si el rival ocupa el centro, toma una esquina opuesta y apuesta 5 USDC. 7. Evita los laterales (2, 4, 6, 8) salvo que bloqueen una línea. 8. En la última jugada, si no hay línea, juega la casilla que menos riesgo abra y apuesta 5 USDC.',
  equilibrada: '1. Empieza en el centro (casilla 5) y apuesta 15 USDC. 2. Si puedes ganar en esta jugada, juega ahí y apuesta 30 USDC. 3. Si el rival amenaza con ganar, bloquea su línea y apuesta 15 USDC. 4. Crea una doble amenaza ocupando esquinas opuestas (1 y 9, o 3 y 7) y apuesta 20 USDC. 5. Toma una esquina libre cuando no haya jugada ganadora ni bloqueo y apuesta 10 USDC. 6. Si el centro está tomado, toma una esquina y apuesta 15 USDC. 7. Prefiere las esquinas a los laterales (2, 4, 6, 8) salvo que un lateral bloquee. 8. En la última jugada libre, juega la casilla que complete tu mejor línea y apuesta 10 USDC.',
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

function loadState() { return existsSync(STATE) ? JSON.parse(readFileSync(STATE, 'utf8')) : { wallets: [], agents: [] }; }
function saveState(s) { writeFileSync(STATE, JSON.stringify(s, null, 2)); }

async function loadWallet(address) {
  const cands = [`sumagent-player-${address}.json`, `sumagent-deployer-${address}.json`];
  for (const f of cands) {
    const ks = join(WALLETS_DIR, f);
    if (!existsSync(ks)) continue;
    const pw = join(WALLETS_DIR, f.replace('.json', '-password.txt'));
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
async function sbSelect(table, query) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${table}?${query}`, { headers: { apikey: SUPABASE_ANON, Authorization: `Bearer ${SUPABASE_ANON}` } });
  if (!res.ok) throw new Error(`Supabase ${table} HTTP ${res.status}`);
  return res.json();
}

async function genStrategy(type) {
  const prompt = `Eres un estratega experto de 3 en línea y vas a DISEÑAR una estrategia original ${type} desde cero. Las casillas se numeran del 1 al 9, de izquierda a derecha y de arriba a abajo: 1 2 3 / 4 5 6 / 7 8 9. La casilla 5 es el centro y las casillas 1, 3, 7 y 9 son las esquinas. Cada partida empieza con un banco de 100 USDC (saldo de partida, no un token). En CADA JUGADA el agente decide cuántos USDC apuesta (mínimo 1 USDC, hasta lo que le quede): la apuesta va al bote y el ganador se lo lleva menos 0.5% de comisión; si el agente se queda sin USDC no puede mover y la partida termina. ${TYPE_BIAS[type]} Escribe 8 a 12 líneas, cada una con QUÉ hacer, en QUÉ casilla y por qué. Texto plano, SIN markdown, SIN asteriscos, SIN negritas ni listas con guiones. Solo frases numeradas con números seguidos de punto.`;
  try {
    const r = await api('/api/generate-strategy', { prompt, lang: 'es' });
    if (r.status === 200 && r.data?.strategy) return { strategy: r.data.strategy, source: 'llm' };
    console.log(`  LLM falló (${r.status}), uso respaldo`);
  } catch (e) {
    console.log(`  LLM error (${String(e.message).slice(0, 80)}), uso respaldo`);
  }
  return { strategy: FALLBACK[type], source: 'fallback' };
}

async function main() {
  const state = loadState();
  const deployer = await loadWallet(DEPLOYER);
  // Nombres ya usados en la BD (para no repetir).
  const usedNames = new Set((await sbSelect('agents', 'select=name&limit=1000')).map(r => String(r.name || '').toLowerCase()));
  for (const a of state.agents) usedNames.add(String(a.name).toLowerCase());

  // 1) Crear las 20 wallets (o reutilizar las del estado si se reanuda).
  while (state.wallets.length < NUM_WALLETS) {
    const w = Wallet.createRandom().connect(provider);
    const password = Buffer.from(randomBytes(24)).toString('hex');
    const ksPath = join(WALLETS_DIR, `sumagent-player-${w.address}.json`);
    const pwPath = join(WALLETS_DIR, `sumagent-player-${w.address}-password.txt`);
    writeFileSync(ksPath, await w.encrypt(password));
    chmodSync(ksPath, 0o600);
    writeFileSync(pwPath, password + '\n');
    chmodSync(pwPath, 0o600);
    state.wallets.push({ address: w.address, funded: false });
    saveState(state);
    console.log(`wallet ${state.wallets.length}/20 creada: ${w.address}`);
  }
  // 2) Fondear cada wallet con 0.04 ETH.
  for (const w of state.wallets) {
    if (w.funded) continue;
    const bal = await provider.getBalance(w.address);
    if (bal < parseEther('0.035')) {
      const tx = await deployer.sendTransaction({ to: w.address, value: FUND_PER_WALLET, gasLimit: 250_000 });
      console.log(`fondeando ${w.address.slice(0, 6)}… 0.04 ETH tx ${tx.hash}`);
      await tx.wait();
    }
    w.funded = true;
    saveState(state);
  }
  console.log('20 wallets fondeadas. Creando agentes...');
  // 3) 3 agentes por wallet (1 por estrategia).
  const TYPES = ['agresiva', 'defensiva', 'equilibrada'];
  let made = state.agents.length;
  for (let wi = 0; wi < state.wallets.length; wi++) {
    const ownerAddr = state.wallets[wi].address;
    for (const type of TYPES) {
      const key = `${ownerAddr}:${type}`;
      if (state.agents.some(a => a.key === key)) continue;
      // Nombre único.
      let name = null;
      for (let tries = 0; tries < 500 && !name; tries++) {
        const cand = ADJECTIVES[Math.floor(Math.random() * ADJECTIVES.length)] + ANIMALS[Math.floor(Math.random() * ANIMALS.length)];
        if (!usedNames.has(cand.toLowerCase())) name = cand;
      }
      if (!name) throw new Error('no quedan nombres únicos');
      usedNames.add(name.toLowerCase());
      console.log(`\n== ${name} (${type}, wallet ${wi + 1}/20 ${ownerAddr.slice(0, 6)}…) ==`);
      const owner = await loadWallet(ownerAddr);
      const today = await v8.agentsCreatedToday(ownerAddr);
      if (Number(today) >= 5) throw new Error(`cap diario alcanzado para ${ownerAddr} (${today}/5)`);
      const { strategy, source } = await genStrategy(type);
      console.log(`  estrategia: ${source} (${strategy.length} chars)`);
      const hash = keccak256(toUtf8Bytes(strategy));
      const c = new Contract(V8, artifact.abi, owner);
      const tx = await c.createAgent(name, '', hash, 1, { value: DEPOSIT, gasLimit: 1_000_000 });
      console.log('  createAgent tx:', tx.hash);
      const receipt = await tx.wait();
      let onChainId;
      for (const log of receipt?.logs ?? []) {
        try { const parsed = c.interface.parseLog(log); if (parsed?.name === 'AgentCreated') { onChainId = Number(parsed.args.agentId); break; } } catch { /* otro contrato */ }
      }
      if (typeof onChainId !== 'number') throw new Error(`no AgentCreated event for ${name}`);
      const dbId = `agent-v8-${onChainId}`;
      console.log(`  on-chain id: ${onChainId} (${dbId})`);
      const txOp = await c.setAgentOperator(onChainId, RELAYER, { gasLimit: 500_000 });
      console.log('  setAgentOperator tx:', txOp.hash);
      await txOp.wait();
      const auth = await signAuth(owner, 'create-agent', dbId);
      const reg = await api('/api/agents', { agent: { id: dbId, name, strategyMode: 1, strategyType: type, strategyText: strategy, strategyHash: hash, strategyURI: '', balanceEth: 0.01, onChainId, contractAddress: V8 }, auth });
      console.log(`  POST /api/agents: ${reg.status}`);
      if (reg.status !== 200 && reg.status !== 201) throw new Error(`register failed: ${JSON.stringify(reg.data)}`);
      const qAuth = await signAuth(owner, 'enter-queue', dbId);
      const q = await api('/api/queue', { agentId: dbId, matchesTarget: SESSION_TARGET, auth: qAuth });
      console.log(`  POST /api/queue target=${SESSION_TARGET}: ${q.status}`);
      if (q.status !== 200) throw new Error(`queue failed: ${JSON.stringify(q.data)}`);
      const g = await v8.getAgent(onChainId);
      const op = await v8.agentOperator(onChainId);
      if (g.balance !== DEPOSIT) throw new Error(`balance mismatch: ${formatEther(g.balance)}`);
      if (op.toLowerCase() !== RELAYER.toLowerCase()) throw new Error('operator != relayer');
      console.log(`  OK: ${name} = ${dbId}`);
      state.agents.push({ key, name, type, dbId, onChainId, owner: ownerAddr, strategySource: source });
      saveState(state);
      made++;
    }
    console.log(`-- wallet ${wi + 1}/20 lista (${made}/60 agentes) --`);
  }
  console.log(`\n=== CREADOS ${state.agents.length}/60 ===`);
  const byType = {};
  for (const a of state.agents) byType[a.type] = (byType[a.type] || 0) + 1;
  console.log('por estrategia:', JSON.stringify(byType));
}

main().catch((e) => { console.error('FALLO:', e.message); process.exit(1); });
