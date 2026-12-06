// Crea la billetera nueva R1N (operador + auditor v9) y la fondea.
// - Genera keypair aleatorio, keystore + password (600) en ~/workspace/wallets.
// - Guarda RELAYER_R1N_PRIVATE_KEY en .env.local (para el sync a Vercel).
// - Genera CRON_JOB_SECRET (secreto dedicado para cron-job.org) en .env.local.
// - Fondea R1N con 0.05 ETH desde el deployer (gasLimit 300k: billetera nueva).
// NUNCA imprime claves privadas ni passwords. Solo direcciones + tx + saldos.
import { Wallet, JsonRpcProvider, Contract, parseEther, formatEther } from 'ethers';
import { readFileSync, writeFileSync, appendFileSync, existsSync, readdirSync, chmodSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';

const RPC = 'https://ethereum-sepolia-rpc.publicnode.com';
const DEPLOYER = '0x1aA56Eb5152Cba0dfA3e8357F06b479835279036';
const FUND_ETH = '0.05';
const ROOT = join(homedir(), 'workspace', 'sumagent');
const WALLETS_DIR = join(homedir(), 'workspace', 'wallets');
const ENV_LOCAL = join(ROOT, '.env.local');

function findKeystore(address) {
  const lower = address.toLowerCase();
  const files = readdirSync(WALLETS_DIR).filter((f) => f.endsWith('.json'));
  const hit = files.find((f) => f.toLowerCase().includes(lower));
  return hit ? join(WALLETS_DIR, hit) : null;
}

async function loadWallet(address, provider) {
  const ks = findKeystore(address);
  if (!ks) throw new Error(`sin keystore para ${address}`);
  const pwPath = ks.replace(/\.json$/, '-password.txt');
  const w = await Wallet.fromEncryptedJson(readFileSync(ks, 'utf8'), readFileSync(pwPath, 'utf8').trim());
  if (w.address.toLowerCase() !== address.toLowerCase()) throw new Error('keystore no coincide');
  return w.connect(provider);
}

function envHas(key) {
  if (!existsSync(ENV_LOCAL)) return false;
  return readFileSync(ENV_LOCAL, 'utf8').split('\n').some((l) => l.startsWith(`${key}=`));
}

async function main() {
  const provider = new JsonRpcProvider(RPC);

  // 1) Crear R1N.
  const password = randomBytes(24).toString('hex');
  const r1n = Wallet.createRandom();
  const ksName = `sumagent-relayer-1n-${r1n.address}.json`;
  const ksPath = join(WALLETS_DIR, ksName);
  const pwPath = ksPath.replace(/\.json$/, '-password.txt');
  if (existsSync(ksPath)) throw new Error(`ya existe ${ksName}; aborta para no sobrescribir`);
  writeFileSync(ksPath, await r1n.encrypt(password), { mode: 0o600 });
  writeFileSync(pwPath, password, { mode: 0o600 });
  console.log(`R1N creada: ${r1n.address}`);
  console.log(`keystore: ${ksName}`);

  // 2) Guardar la clave privada en .env.local (sync a Vercel en el deploy).
  if (!envHas('RELAYER_R1N_PRIVATE_KEY')) {
    appendFileSync(ENV_LOCAL, `\nRELAYER_R1N_PRIVATE_KEY=${r1n.privateKey}\n`);
    console.log('RELAYER_R1N_PRIVATE_KEY guardada en .env.local');
  } else {
    console.log('RELAYER_R1N_PRIVATE_KEY ya estaba en .env.local (no se toca)');
  }

  // 3) Generar CRON_JOB_SECRET dedicado para cron-job.org.
  if (!envHas('CRON_JOB_SECRET')) {
    const secret = randomBytes(32).toString('hex');
    appendFileSync(ENV_LOCAL, `CRON_JOB_SECRET=${secret}\n`);
    console.log('CRON_JOB_SECRET generado en .env.local');
  } else {
    console.log('CRON_JOB_SECRET ya estaba en .env.local (no se toca)');
  }

  // 4) Fondear R1N con 0.05 ETH desde el deployer.
  const deployer = await loadWallet(DEPLOYER, provider);
  const balBefore = await provider.getBalance(DEPLOYER);
  console.log(`deployer antes: ${formatEther(balBefore)} ETH`);
  const tx = await deployer.sendTransaction({
    to: r1n.address,
    value: parseEther(FUND_ETH),
    gasLimit: 300000,
  });
  console.log(`fondeo tx: ${tx.hash}`);
  const rc = await tx.wait();
  if (rc.status !== 1) throw new Error(`fondeo falló, status ${rc.status}`);
  const balR1n = await provider.getBalance(r1n.address);
  const balAfter = await provider.getBalance(DEPLOYER);
  console.log(`R1N saldo: ${formatEther(balR1n)} ETH (bloque ${rc.blockNumber})`);
  console.log(`deployer después: ${formatEther(balAfter)} ETH`);
  console.log('OK: R1N creada y fondeada');
}

main().catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
