// Cambia el auditor v9 al nuevo R1N (solo el owner/deployer puede).
// Uso: node scripts/set-auditor-v9.mjs
// Verifica en cadena que auditor() == R1N después. NUNCA imprime claves.
import { Wallet, JsonRpcProvider, Contract } from 'ethers';
import { readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const RPC = 'https://ethereum-sepolia-rpc.publicnode.com';
const V9 = '0xc60B4F633DFB7f3Ce7405c1279Bd3bC88F78f9f4';
const DEPLOYER = '0x1aA56Eb5152Cba0dfA3e8357F06b479835279036';
const R1N = '0x6E60AB8bf651F6278Cc6eC6B029f5e4FdEa605Cd';
const ROOT = join(homedir(), 'workspace', 'sumagent');
const WALLETS_DIR = join(homedir(), 'workspace', 'wallets');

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

async function main() {
  const provider = new JsonRpcProvider(RPC);
  const artifact = JSON.parse(readFileSync(join(ROOT, 'out', 'SumAgentV9.sol', 'SumAgentV9.json'), 'utf8'));
  const v9read = new Contract(V9, artifact.abi, provider);
  const before = await v9read.auditor();
  console.log(`auditor antes: ${before}`);
  if (before.toLowerCase() === R1N.toLowerCase()) {
    console.log('auditor ya es R1N; nada que hacer');
    return;
  }
  const deployer = await loadWallet(DEPLOYER, provider);
  const v9 = v9read.connect(deployer);
  const tx = await v9.setAuditor(R1N, { gasLimit: 100000 });
  console.log(`setAuditor tx: ${tx.hash}`);
  const rc = await tx.wait();
  if (rc.status !== 1) throw new Error(`setAuditor falló, status ${rc.status}`);
  const after = await v9read.auditor();
  console.log(`auditor después: ${after} (bloque ${rc.blockNumber})`);
  if (after.toLowerCase() !== R1N.toLowerCase()) throw new Error('verificación falló: auditor != R1N');
  console.log('OK: auditor v9 = R1N verificado en cadena');
}

main().catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
