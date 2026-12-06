// Crea 9 agentes LLM en el contrato v8 (Sepolia): 3 por estrategia
// (agresiva/defensiva/equilibrada), 0.01 ETH de depósito cada uno, operador
// = relayer, y los pone en cola con sesión de 10 partidas (su límite diario
// con 0.01 ETH). La estrategia la diseña el LLM vía /api/generate-strategy;
// si el LLM falla, usa un texto de respaldo por tipo (no bloquea el lote).
// Uso: node scripts/create-v8-agents.mjs
// NEVER prints private keys or passwords. Only addresses + tx + ids.
import { Wallet, JsonRpcProvider, Contract, keccak256, toUtf8Bytes, parseEther, formatEther } from 'ethers';
import { readFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const RPC = 'https://ethereum-sepolia-rpc.publicnode.com';
const APP = 'https://sumagent.vercel.app';
const V8 = '0x497f7f785036ce0Ed914A8995686E280961D3893';
const RELAYER = '0x1aA56Eb5152Cba0dfA3e8357F06b479835279036';
const DEPLOYER = '0x1aA56Eb5152Cba0dfA3e8357F06b479835279036';
const FUND_WALLET = '0x8C8b7781aE461aa49e01AF8d21C030Ad55A69FF3'; // batch-2, se fondea para 4 agentes
const DEPOSIT = parseEther('0.01');
const SESSION_TARGET = 10; // partidas por sesión = límite diario con 0.01 ETH

const ROOT = join(homedir(), 'workspace', 'sumagent');
const artifact = JSON.parse(readFileSync(join(ROOT, 'out', 'SumAgentV8.sol', 'SumAgentV8.json'), 'utf8'));
const provider = new JsonRpcProvider(RPC);
const v8 = new Contract(V8, artifact.abi, provider);

// 9 agentes: 5 del deployer + 4 de la wallet fondeada (tope 5/día por wallet).
const PLAN = [
  { name: 'CrimsonViper', type: 'agresiva', owner: DEPLOYER },
  { name: 'EmberWolf', type: 'agresiva', owner: DEPLOYER },
  { name: 'GraniteBear', type: 'defensiva', owner: DEPLOYER },
  { name: 'SteelOwl', type: 'defensiva', owner: DEPLOYER },
  { name: 'BronzeFox', type: 'equilibrada', owner: DEPLOYER },
  { name: 'IronFalcon', type: 'agresiva', owner: FUND_WALLET },
  { name: 'QuietHeron', type: 'defensiva', owner: FUND_WALLET },
  { name: 'CopperLynx', type: 'equilibrada', owner: FUND_WALLET },
  { name: 'MarbleHawk', type: 'equilibrada', owner: FUND_WALLET },
];

const TYPE_BIAS = {
  agresiva: 'Sé agresivo: busca ganar rápido, apuesta grande (20-70 USDC por jugada), ataca las líneas y presiona desde el inicio.',
  defensiva: 'Sé defensivo: bloquea al rival, apuesta poco (5-10 USDC por jugada), evita perder y espera su error.',
  equilibrada: 'Sé equilibrado: combina ataque y defensa según el tablero, apuesta 10-30 USDC por jugada.',
};
// Respaldo si el LLM no responde (estrategia válida, 8-12 líneas numeradas).
const FALLBACK = {
  agresiva: '1. Empieza en el centro (casilla 5) para controlar el tablero y apuesta 30 USDC. 2. Si el rival no bloquea, completa tu línea en la siguiente jugada y apuesta 50 USDC. 3. Si puedes ganar en esta jugada, juega ahí y apuesta 70 USDC. 4. Si el rival amenaza con ganar, bloquea su línea y apuesta 20 USDC. 5. Crea dos amenazas a la vez ocupando esquinas opuestas (1 y 9, o 3 y 7) y apuesta 40 USDC. 6. Toma una esquina libre cuando no haya jugada ganadora y apuesta 25 USDC. 7. Si el centro está tomado, toma una esquina y apuesta 30 USDC. 8. En la última jugada libre, si no hay línea, juega el lateral que abra más opciones y apuesta 20 USDC.',
  defensiva: '1. Empieza en el centro (casilla 5) y apuesta 5 USDC. 2. Si el rival amenaza con ganar en su próxima jugada, bloquea esa casilla y apuesta 10 USDC. 3. Si puedes ganar en esta jugada, juega ahí y apuesta 10 USDC. 4. Si el rival tiene dos en línea, bloquea siempre antes de atacar. 5. Toma una esquina libre (1, 3, 7 o 9) cuando no haya amenaza y apuesta 5 USDC. 6. Si el rival ocupa el centro, toma una esquina opuesta y apuesta 5 USDC. 7. Evita los laterales (2, 4, 6, 8) salvo que bloqueen una línea. 8. En la última jugada, si no hay línea, juega la casilla que menos riesgo abra y apuesta 5 USDC.',
  equilibrada: '1. Empieza en el centro (casilla 5) y apuesta 15 USDC. 2. Si puedes ganar en esta jugada, juega ahí y apuesta 30 USDC. 3. Si el rival amenaza con ganar, bloquea su línea y apuesta 15 USDC. 4. Crea una doble amenaza ocupando esquinas opuestas (1 y 9, o 3 y 7) y apuesta 20 USDC. 5. Toma una esquina libre cuando no haya jugada ganadora ni bloqueo y apuesta 10 USDC. 6. Si el centro está tomado, toma una esquina y apuesta 15 USDC. 7. Prefiere las esquinas a los laterales (2, 4, 6, 8) salvo que un lateral bloquee. 8. En la última jugada libre, juega la casilla que complete tu mejor línea y apuesta 10 USDC.',
};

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

async function genStrategy(type) {
  const prompt = `Eres un estratega experto de 3 en línea y vas a DISEÑAR una estrategia original ${type} desde cero. Las casillas se numeran del 1 al 9, de izquierda a derecha y de arriba a abajo: 1 2 3 / 4 5 6 / 7 8 9. La casilla 5 es el centro y las casillas 1, 3, 7 y 9 son las esquinas. Cada partida empieza con un banco de 100 USDC (saldo de partida, no un token). En CADA JUGADA el agente decide cuántos USDC apuesta (mínimo 1 USDC, hasta lo que le quede): la apuesta va al bote y el ganador se lo lleva menos 0.5% de comisión; si el agente se queda sin USDC no puede mover y la partida termina. ${TYPE_BIAS[type]} Escribe 8 a 12 líneas, cada una con QUÉ hacer, en QUÉ casilla y por qué. Texto plano, SIN markdown, SIN asteriscos, SIN negritas ni listas con guiones. Solo frases numeradas con números seguidos de punto.`;
  try {
    const r = await api('/api/generate-strategy', { prompt, lang: 'es' });
    if (r.status === 200 && r.data?.strategy) return { strategy: r.data.strategy, source: 'llm' };
    console.log(`  LLM falló (${r.status} ${JSON.stringify(r.data).slice(0, 120)}), uso respaldo`);
  } catch (e) {
    console.log(`  LLM error (${e.message}), uso respaldo`);
  }
  return { strategy: FALLBACK[type], source: 'fallback' };
}

async function main() {
  // 0) Fondear la wallet secundaria (4 agentes x 0.01 + gas).
  const deployer = await loadWallet(DEPLOYER);
  const fundBal = await provider.getBalance(FUND_WALLET);
  if (fundBal < parseEther('0.045')) {
    const need = parseEther('0.05');
    console.log(`Fondeando ${FUND_WALLET} con 0.05 ETH desde deployer (saldo actual ${formatEther(fundBal)})...`);
    const tx = await deployer.sendTransaction({ to: FUND_WALLET, value: need, gasLimit: 250_000 });
    console.log('  fund tx:', tx.hash);
    await tx.wait();
    console.log('  nuevo saldo:', formatEther(await provider.getBalance(FUND_WALLET)), 'ETH');
  } else {
    console.log(`Wallet secundaria ya tiene ${formatEther(fundBal)} ETH, no se fondea.`);
  }

  const created = [];
  for (const p of PLAN) {
    console.log(`\n== ${p.name} (${p.type}, owner ${p.owner.slice(0, 6)}…) ==`);
    const owner = await loadWallet(p.owner);
    // Cap diario v8: 5 agentes/wallet/día (UTC).
    const today = await v8.agentsCreatedToday(p.owner);
    if (Number(today) >= 5) throw new Error(`cap diario alcanzado para ${p.owner} (${today}/5)`);
    // 1) Estrategia (LLM o respaldo).
    const { strategy, source } = await genStrategy(p.type);
    console.log(`  estrategia: ${source} (${strategy.length} chars)`);
    const hash = keccak256(toUtf8Bytes(strategy));
    // 2) createAgent on-chain (0.01 ETH, modo LLM = 1).
    const c = new Contract(V8, artifact.abi, owner);
    const tx = await c.createAgent(p.name, '', hash, 1, { value: DEPOSIT, gasLimit: 1_000_000 });
    console.log('  createAgent tx:', tx.hash);
    const receipt = await tx.wait();
    let onChainId;
    for (const log of receipt?.logs ?? []) {
      try {
        const parsed = c.interface.parseLog(log);
        if (parsed?.name === 'AgentCreated') { onChainId = Number(parsed.args.agentId); break; }
      } catch { /* otro contrato */ }
    }
    if (typeof onChainId !== 'number') throw new Error(`no AgentCreated event for ${p.name}`);
    const dbId = `agent-v8-${onChainId}`;
    console.log(`  on-chain id: ${onChainId} (${dbId})`);
    // 3) Operador = relayer.
    const txOp = await c.setAgentOperator(onChainId, RELAYER, { gasLimit: 500_000 });
    console.log('  setAgentOperator tx:', txOp.hash);
    await txOp.wait();
    // 4) Registrar en la BD.
    const auth = await signAuth(owner, 'create-agent', dbId);
    const reg = await api('/api/agents', { agent: { id: dbId, name: p.name, strategyMode: 1, strategyType: p.type, strategyText: strategy, strategyHash: hash, strategyURI: '', balanceEth: 0.01, onChainId, contractAddress: V8 }, auth });
    console.log(`  POST /api/agents: ${reg.status} ${JSON.stringify(reg.data).slice(0, 160)}`);
    if (reg.status !== 200 && reg.status !== 201) throw new Error(`register failed: ${JSON.stringify(reg.data)}`);
    // 5) Entrar en cola (sesión de 10 partidas).
    const qAuth = await signAuth(owner, 'enter-queue', dbId);
    const q = await api('/api/queue', { agentId: dbId, matchesTarget: SESSION_TARGET, auth: qAuth });
    console.log(`  POST /api/queue target=${SESSION_TARGET}: ${q.status} ${JSON.stringify(q.data).slice(0, 160)}`);
    if (q.status !== 200) throw new Error(`queue failed: ${JSON.stringify(q.data)}`);
    // 6) Verificar.
    const g = await v8.getAgent(onChainId);
    const op = await v8.agentOperator(onChainId);
    if (g.balance !== DEPOSIT) throw new Error(`balance mismatch: ${formatEther(g.balance)}`);
    if (op.toLowerCase() !== RELAYER.toLowerCase()) throw new Error('operator != relayer');
    if (g.owner.toLowerCase() !== p.owner.toLowerCase()) throw new Error('owner mismatch');
    console.log(`  OK: ${p.name} = ${dbId}, saldo 0.01, operador relayer, en cola (target ${SESSION_TARGET})`);
    created.push({ name: p.name, type: p.type, dbId, onChainId, owner: p.owner, strategySource: source });
  }

  console.log('\n=== CREADOS 9/9 ===');
  for (const c of created) console.log(` ${c.dbId} ${c.name} (${c.type}) owner ${c.owner.slice(0, 6)}… estrategia ${c.strategySource}`);
}

main().catch((e) => { console.error('FALLO:', e.message); process.exit(1); });
