// Re-apunta a R1N los 22 agentes v9 cuyo operador actual es el deployer.
// Cada setAgentOperator lo firma el DUEÑO del agente (keystore en este VM).
// Idempotente: salta los que ya tienen operador R1N. Verifica en cadena.
// Uso: node scripts/repoint-operators-r1n.mjs
// NUNCA imprime claves privadas ni passwords. Solo ids, dueños, tx.
import { Wallet, JsonRpcProvider, Contract } from 'ethers';
import { readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const RPC = 'https://ethereum-sepolia-rpc.publicnode.com';
const V9 = '0xc60B4F633DFB7f3Ce7405c1279Bd3bC88F78f9f4';
const DEPLOYER = '0x1aA56Eb5152Cba0dfA3e8357F06b479835279036';
const R1N = '0x6E60AB8bf651F6278Cc6eC6B029f5e4FdEa605Cd';
const R1_AGENTS = [13, 14, 18, 19, 23, 24, 28, 32, 37, 44, 46, 47, 53, 59, 60, 61, 62, 63, 64, 65, 66, 67];
const ROOT = join(homedir(), 'workspace', 'sumagent');
const WALLETS_DIR = join(homedir(), 'workspace', 'wallets');

function findKeystore(address) {
  const lower = address.toLowerCase();
  const files = readdirSync(WALLETS_DIR).filter((f) => f.endsWith('.json'));
  const hit = files.find((f) => f.toLowerCase().includes(lower));
  return hit ? join(WALLETS_DIR, hit) : null;
}

const walletCache = new Map();
async function loadWallet(address, provider) {
  const key = address.toLowerCase();
  if (walletCache.has(key)) return walletCache.get(key);
  const ks = findKeystore(address);
  if (!ks) return null;
  const pwPath = ks.replace(/\.json$/, '-password.txt');
  const w = await Wallet.fromEncryptedJson(readFileSync(ks, 'utf8'), readFileSync(pwPath, 'utf8').trim());
  if (w.address.toLowerCase() !== key) throw new Error(`keystore ${ks} no es ${address}`);
  const connected = w.connect(provider);
  walletCache.set(key, connected);
  return connected;
}

async function main() {
  const provider = new JsonRpcProvider(RPC);
  const artifact = JSON.parse(readFileSync(join(ROOT, 'out', 'SumAgentV9.sol', 'SumAgentV9.json'), 'utf8'));
  const v9read = new Contract(V9, artifact.abi, provider);
  let done = 0, skipped = 0, failed = 0;
  for (const id of R1_AGENTS) {
    try {
      const agent = await v9read.getAgent(id);
      const owner = agent.owner ?? agent[0];
      const op = await v9read.agentOperator(id);
      if (op.toLowerCase() === R1N.toLowerCase()) {
        console.log(`v9-${id}: ya R1N, salto`);
        skipped++;
        continue;
      }
      if (op.toLowerCase() !== DEPLOYER.toLowerCase()) {
        console.log(`v9-${id}: operador actual ${op} no es deployer ni R1N, salto`);
        skipped++;
        continue;
      }
      const wallet = await loadWallet(owner, provider);
      if (!wallet) {
        console.log(`v9-${id}: SIN keystore del dueño ${owner}, salto`);
        failed++;
        continue;
      }
      const v9 = v9read.connect(wallet);
      const tx = await v9.setAgentOperator(id, R1N, { gasLimit: 100000 });
      const rc = await tx.wait();
      if (rc.status !== 1) throw new Error(`tx status ${rc.status}`);
      const opAfter = await v9read.agentOperator(id);
      if (opAfter.toLowerCase() !== R1N.toLowerCase()) throw new Error('verificación falló');
      console.log(`v9-${id}: dueño ${owner} -> R1N, tx ${tx.hash}`);
      done++;
    } catch (e) {
      console.log(`v9-${id}: FALLO ${e.message}`);
      failed++;
    }
  }
  console.log(`Resumen: ${done} re-apuntados, ${skipped} saltados, ${failed} fallidos`);
  if (failed > 0) process.exit(1);
  console.log('OK: los 22 agentes verificados con operador R1N (o ya lo tenían)');
}

main().catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
