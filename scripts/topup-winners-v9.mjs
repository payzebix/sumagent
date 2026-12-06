// Recarga de ganadores v9 — deposita el depósito mínimo de creación
// (MIN_CREATE_DEPOSIT, leído en cadena porque en v9 es ajustable; hoy
// 0.01 ETH) a cada agente v9 con más del 80% de victorias (mín. 5 partidas
// decisivas) y saldo on-chain < ese mínimo, para que siga jugando 10
// partidas/día. Solo toca agentes v9.
// Lo corre un cron cada 6 h (o manual). Reporta solo recargas y errores.
// Uso: node scripts/topup-winners-v9.mjs [--dry-run]
// NEVER prints private keys or passwords.
import { Wallet, JsonRpcProvider, Contract, parseEther, formatEther } from 'ethers';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const RPC = 'https://ethereum-sepolia-rpc.publicnode.com';
const V9 = '0xc60B4F633DFB7f3Ce7405c1279Bd3bC88F78f9f4';
const DEPLOYER = '0x1aA56Eb5152Cba0dfA3e8357F06b479835279036';
const MIN_DECISIVE = 5; // mínimo de partidas ganadas+perdidas para calificar
const WIN_RATE = 0.8; // más del 80% de victorias
const DRY_RUN = process.argv.includes('--dry-run');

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

function log(...args) { console.log(new Date().toISOString(), ...args); }

async function sbSelect(table, query) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${table}?${query}`, {
    headers: { apikey: SUPABASE_ANON, Authorization: `Bearer ${SUPABASE_ANON}` },
  });
  if (!res.ok) throw new Error(`Supabase ${table} HTTP ${res.status}`);
  return res.json();
}

async function loadWallet(address) {
  const dir = join(homedir(), 'workspace', 'wallets');
  // Los keystores usan la dirección con checksum; buscar sin distinguir mayúsculas.
  const want = address.toLowerCase();
  const match = readdirSync(dir).find((f) => {
    const m = f.match(/^sumagent-(player|deployer)-(0x[0-9a-fA-F]{40})\.json$/);
    return m && m[2].toLowerCase() === want;
  });
  if (!match) throw new Error(`no keystore for ${address}`);
  const ks = join(dir, match);
  const pw = join(dir, match.replace('.json', '-password.txt'));
  const w = await Wallet.fromEncryptedJson(readFileSync(ks, 'utf8'), readFileSync(pw, 'utf8').trim());
  if (w.address.toLowerCase() !== want) throw new Error(`keystore ${match} is not ${address}`);
  return w.connect(provider);
}

const provider = new JsonRpcProvider(RPC);

async function main() {
  if (!SUPABASE_URL || !SUPABASE_ANON) throw new Error('Falta NEXT_PUBLIC_SUPABASE_URL / NEXT_PUBLIC_SUPABASE_ANON_KEY en .env.local');
  const artifact = JSON.parse(readFileSync(join(ROOT, 'out', 'SumAgentV9.sol', 'SumAgentV9.json'), 'utf8'));
  const v9 = new Contract(V9, artifact.abi, provider);
  // El tope de recarga es el depósito mínimo de creación (ajustable en v9).
  let minBalance = parseEther('0.01');
  try {
    minBalance = await v9.MIN_CREATE_DEPOSIT();
    log(`MIN_CREATE_DEPOSIT en cadena: ${formatEther(minBalance)} ETH`);
  } catch {
    log(`no se pudo leer MIN_CREATE_DEPOSIT; uso ${formatEther(minBalance)} ETH`);
  }
  const topup = minBalance;
  const agents = await sbSelect('agents', `select=id,name,owner_address,on_chain_id,wins,losses,draws&contract_address=eq.${V9.toLowerCase()}&order=id`);
  log(`v9 agents en BD: ${agents.length}${DRY_RUN ? ' (DRY RUN)' : ''}`);
  let topped = 0;
  let skipped = 0;
  for (const a of agents) {
    const wins = a.wins || 0;
    const losses = a.losses || 0;
    const decisive = wins + losses;
    const rate = decisive > 0 ? wins / decisive : 0;
    const tag = `${a.id} ${a.name}`;
    if (decisive < MIN_DECISIVE) { log(`skip ${tag}: solo ${decisive} partidas decisivas (mín. ${MIN_DECISIVE})`); skipped++; continue; }
    if (rate <= WIN_RATE) { log(`skip ${tag}: win rate ${(rate * 100).toFixed(0)}% (W${wins}/L${losses}) <= 80%`); skipped++; continue; }
    // Ganador: revisa saldo on-chain.
    let bal;
    try {
      bal = (await v9.getAgent(a.on_chain_id)).balance;
    } catch (e) {
      log(`ERROR ${tag}: no se pudo leer saldo on-chain:`, String(e).slice(0, 120));
      continue;
    }
    if (bal >= minBalance) { log(`skip ${tag}: win rate ${(rate * 100).toFixed(0)}% pero saldo ${formatEther(bal)} ETH >= ${formatEther(minBalance)}`); skipped++; continue; }
    // Recarga el depósito mínimo (firma el dueño).
    const ownerAddr = String(a.owner_address || '').toLowerCase();
    if (!ownerAddr) { log(`ERROR ${tag}: sin owner_address en BD`); continue; }
    try {
      const owner = await loadWallet(ownerAddr);
      // Si el dueño no es el deployer y anda corto de ETH, lo fondea el deployer.
      if (ownerAddr !== DEPLOYER.toLowerCase()) {
        const eth = await provider.getBalance(ownerAddr);
        if (eth < parseEther('0.015')) {
          const deployer = await loadWallet(DEPLOYER);
          const txF = await deployer.sendTransaction({ to: ownerAddr, value: parseEther('0.05'), gasLimit: 250_000 });
          log(`  fondeado dueño ${ownerAddr.slice(0, 6)}… con 0.05 ETH (tx ${txF.hash})`);
          await txF.wait();
        }
      }
      if (DRY_RUN) {
        log(`DRY RUN: recargaría ${tag} (win rate ${(rate * 100).toFixed(0)}%, saldo ${formatEther(bal)} ETH) +${formatEther(topup)} ETH`);
        topped++;
        continue;
      }
      const c = new Contract(V9, artifact.abi, owner);
      const tx = await c.topUp(a.on_chain_id, { value: topup, gasLimit: 500_000 });
      log(`recarga ${tag} (win rate ${(rate * 100).toFixed(0)}%, W${wins}/L${losses}, saldo ${formatEther(bal)} ETH) +${formatEther(topup)} ETH tx ${tx.hash}`);
      await tx.wait();
      const after = (await v9.getAgent(a.on_chain_id)).balance;
      log(`  saldo tras recarga: ${formatEther(after)} ETH`);
      topped++;
    } catch (e) {
      log(`ERROR recargando ${tag}:`, e instanceof Error ? e.message.slice(0, 200) : e);
    }
  }
  log(`topup-winners-v9 ok: ${topped} recargados, ${skipped} saltados`);
}

main().catch((e) => { console.error(new Date().toISOString(), 'topup FATAL:', e instanceof Error ? e.message : e); process.exit(1); });
