// Recarga de perdedores v8 (opción B, 2026-11-18) — lleva el saldo LIBRE
// de cada agente v8 por debajo de 0.01 ETH hasta exactamente 0.01 ETH,
// para que requeue-v8 vuelva a encolarlo. Sin filtro de win rate.
// Solo toca agentes v8. Lo corre manual (o cron). Reporta recargas y errores.
// Uso: node scripts/topup-losers-v8.mjs [--dry-run]
// NEVER prints private keys or passwords.
import { Wallet, JsonRpcProvider, Contract, parseEther, formatEther } from 'ethers';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const RPC = 'https://ethereum-sepolia-rpc.publicnode.com';
const V8 = '0x497f7f785036ce0Ed914A8995686E280961D3893';
const DEPLOYER = '0x1aA56Eb5152Cba0dfA3e8357F06b479835279036';
const TARGET = parseEther('0.01');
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
  // Los keystores usan la dirección con checksum (mayúsculas/minúsculas
  // mixtas); buscar sin distinguir mayúsculas.
  const want = address.toLowerCase();
  const files = readdirSync(dir);
  const match = files.find((f) => {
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
  const artifact = JSON.parse(readFileSync(join(ROOT, 'out', 'SumAgentV8.sol', 'SumAgentV8.json'), 'utf8'));
  const v8 = new Contract(V8, artifact.abi, provider);
  const agents = await sbSelect('agents', `select=id,name,owner_address,on_chain_id&contract_address=eq.${V8.toLowerCase()}&order=on_chain_id`);
  log(`v8 agents en BD: ${agents.length}${DRY_RUN ? ' (DRY RUN)' : ''}`);

  // Primero: leer saldos y agrupar por dueño, para saber cuánto necesita cada uno.
  const plan = [];
  let totalTopup = 0n;
  for (const a of agents) {
    let bal;
    try {
      bal = (await v8.getAgent(a.on_chain_id)).balance;
    } catch (e) {
      log(`ERROR ${a.id}: no se pudo leer saldo on-chain:`, String(e).slice(0, 120));
      continue;
    }
    if (bal >= TARGET) continue;
    const diff = TARGET - bal;
    plan.push({ a, bal, diff });
    totalTopup += diff;
  }
  log(`a recargar: ${plan.length} agentes, total ${formatEther(totalTopup)} ETH`);

  // Agrupar por dueño para el fondeo.
  const byOwner = new Map();
  for (const p of plan) {
    const o = String(p.a.owner_address || '').toLowerCase();
    if (!byOwner.has(o)) byOwner.set(o, []);
    byOwner.get(o).push(p);
  }

  let topped = 0;
  let skipped = 0;
  for (const [ownerAddr, items] of byOwner) {
    if (!ownerAddr) { log(`ERROR: agente sin owner_address`); continue; }
    const need = items.reduce((s, p) => s + p.diff, 0n);
    try {
      const owner = await loadWallet(ownerAddr);
      // Si el dueño no es el deployer y no le alcanza para cubrir sus
      // recargas + un margen de gas, lo fondea el deployer (solo lo necesario).
      if (ownerAddr !== DEPLOYER.toLowerCase()) {
        const eth = await provider.getBalance(ownerAddr);
        const buffer = parseEther('0.005');
        if (eth < need + buffer) {
          const fund = need + buffer - eth;
          const deployer = await loadWallet(DEPLOYER);
          const txF = await deployer.sendTransaction({ to: ownerAddr, value: fund, gasLimit: 250_000 });
          log(`  fondeado dueño ${ownerAddr.slice(0, 10)}… con ${formatEther(fund)} ETH (tx ${txF.hash})`);
          await txF.wait();
        }
      }
      for (const p of items) {
        const tag = `${p.a.id} ${p.a.name}`;
        if (DRY_RUN) {
          log(`DRY RUN: recargaría ${tag} saldo ${formatEther(p.bal)} ETH +${formatEther(p.diff)} ETH -> 0.01`);
          topped++;
          continue;
        }
        const c = new Contract(V8, artifact.abi, owner);
        const tx = await c.topUp(p.a.on_chain_id, { value: p.diff, gasLimit: 500_000 });
        log(`recarga ${tag} saldo ${formatEther(p.bal)} ETH +${formatEther(p.diff)} ETH tx ${tx.hash}`);
        await tx.wait();
        const after = (await v8.getAgent(p.a.on_chain_id)).balance;
        log(`  saldo tras recarga: ${formatEther(after)} ETH`);
        topped++;
      }
    } catch (e) {
      log(`ERROR con dueño ${ownerAddr.slice(0, 10)}…:`, e instanceof Error ? e.message.slice(0, 200) : e);
      skipped += items.length;
    }
  }
  log(`topup-losers-v8 ok: ${topped} recargados, ${skipped} saltados, total ${formatEther(totalTopup)} ETH`);
}

main().catch((e) => { console.error(new Date().toISOString(), 'topup-losers FATAL:', e instanceof Error ? e.message : e); process.exit(1); });
