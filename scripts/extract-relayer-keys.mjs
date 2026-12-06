// Guarda las claves privadas de R2 y R3 en .env.local (para el sync a
// Vercel en el deploy). R1N ya se guardó al crearla. NUNCA imprime claves
// privadas ni passwords. Solo direcciones y confirmación.
import { Wallet } from 'ethers';
import { readFileSync, appendFileSync, existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const ROOT = join(homedir(), 'workspace', 'sumagent');
const WALLETS_DIR = join(homedir(), 'workspace', 'wallets');
const ENV_LOCAL = join(ROOT, '.env.local');

const KEYS = [
  { address: '0x5741F166D1063cD8d9E1f27efC2d8EbB26B6ad76', envVar: 'RELAYER_R2_PRIVATE_KEY' },
  { address: '0x6D273278d2e97590737231dD1B39BDD2eee548B3', envVar: 'RELAYER_R3_PRIVATE_KEY' },
];

function findKeystore(address) {
  const lower = address.toLowerCase();
  const files = readdirSync(WALLETS_DIR).filter((f) => f.endsWith('.json'));
  const hit = files.find((f) => f.toLowerCase().includes(lower));
  return hit ? join(WALLETS_DIR, hit) : null;
}

function envHas(key) {
  if (!existsSync(ENV_LOCAL)) return false;
  return readFileSync(ENV_LOCAL, 'utf8').split('\n').some((l) => l.startsWith(`${key}=`));
}

async function main() {
  for (const { address, envVar } of KEYS) {
    const ks = findKeystore(address);
    if (!ks) throw new Error(`sin keystore para ${address}`);
    const pwPath = ks.replace(/\.json$/, '-password.txt');
    const w = await Wallet.fromEncryptedJson(readFileSync(ks, 'utf8'), readFileSync(pwPath, 'utf8').trim());
    if (w.address.toLowerCase() !== address.toLowerCase()) throw new Error('keystore no coincide');
    if (envHas(envVar)) {
      console.log(`${envVar}: ya estaba en .env.local (no se toca) — ${address}`);
      continue;
    }
    appendFileSync(ENV_LOCAL, `${envVar}=${w.privateKey}\n`);
    console.log(`${envVar}: guardada en .env.local — ${address}`);
  }
  console.log('OK: claves R2/R3 en .env.local');
}

main().catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
