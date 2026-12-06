// One-off (2026-11-16): reclama los timeouts de las 12 partidas del sistema
// que quedaron Activas en cadena tras terminar por USDC en BD, liberando el
// stake bloqueado de #20/#23/#24 (freeBalance en underflow). Autorizado por el
// usuario 2026-11-16 21:07 Caracas. La #17 (LunarFox) NO está aquí: la reclama
// el usuario desde la arena. El relayer es operador de todos los ganadores.
import { Wallet, JsonRpcProvider, Contract } from 'ethers';
import { readFileSync, existsSync } from 'fs';
import { join } from 'path';

const ROOT = new URL('..', import.meta.url).pathname;
const RPC = 'https://ethereum-sepolia-rpc.publicnode.com';
const CONTRACT = '0x0C58b1C893217F541957a9cFC9a514217e456794';
const RELAYER = '0x1aA56Eb5152Cba0dfA3e8357F06b479835279036';
const MOVE_TIMEOUT = 600;

// matchId -> ganador esperado del timeout (rival del jugador en turno)
const TARGETS = new Map([
  [19, 24], [24, 22], [31, 24], [34, 20], [36, 22], [37, 25],
  [38, 20], [40, 25], [41, 22], [42, 20], [43, 25], [44, 22],
]);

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
const contractAddress = (env.NEXT_PUBLIC_SUMAGENT_CONTRACT || CONTRACT).trim();
const provider = new JsonRpcProvider(RPC);
const walletsDir = join(process.env.HOME, 'workspace', 'wallets');
const ks = join(walletsDir, 'sumagent-deployer-0x1aA56Eb5152Cba0dfA3e8357F06b479835279036.json');
const pwFile = join(walletsDir, 'sumagent-deployer-0x1aA56Eb5152Cba0dfA3e8357F06b479835279036-password.txt');
const wallet = (await Wallet.fromEncryptedJson(readFileSync(ks, 'utf8'), readFileSync(pwFile, 'utf8').trim())).connect(provider);
if (wallet.address.toLowerCase() !== RELAYER.toLowerCase()) {
  throw new Error(`La keystore no es el relayer: ${wallet.address} != ${RELAYER}`);
}

const contract = new Contract(contractAddress, [
  'function getMatch(uint256) view returns (tuple(uint128 agentX, uint128 agentO, uint8 turn, uint8 moves, uint8 status, uint128 winnerAgent, uint64 lastMoveAt, uint8[9] board))',
  'function claimTimeout(uint256 matchId)',
  'function agentOperator(uint256) view returns (address)',
], wallet);

const now = (await provider.getBlock('latest')).timestamp;
let ok = 0, failed = 0;
for (const [matchId, expectedWinner] of TARGETS) {
  try {
    const m = await contract.getMatch(matchId);
    if (Number(m.status) !== 1) {
      console.log(`#${matchId}: status=${m.status} (no activa), salto`);
      continue;
    }
    const winner = Number(m.turn) === 1 ? Number(m.agentO) : Number(m.agentX);
    if (winner !== expectedWinner) {
      console.log(`#${matchId}: ganador timeout real #${winner} != esperado #${expectedWinner}, salto por seguridad`);
      failed++;
      continue;
    }
    if (now < Number(m.lastMoveAt) + MOVE_TIMEOUT) {
      console.log(`#${matchId}: timeout aún no alcanzado (lastMove ${m.lastMoveAt}), salto`);
      failed++;
      continue;
    }
    const op = await contract.agentOperator(winner);
    if (op.toLowerCase() !== RELAYER.toLowerCase()) {
      console.log(`#${matchId}: el relayer no es operador del ganador #${winner} (es ${op}), salto`);
      failed++;
      continue;
    }
    const tx = await contract.claimTimeout(matchId, { gasLimit: 300000 });
    const receipt = await tx.wait(1);
    const after = await contract.getMatch(matchId);
    if (Number(after.status) === 2 && Number(after.winnerAgent) === expectedWinner) {
      console.log(`#${matchId}: RECLAMADO ganador #${expectedWinner} tx=${tx.hash} bloque=${receipt.blockNumber}`);
      ok++;
    } else {
      console.log(`#${matchId}: tx ${tx.hash} pero estado final inesperado status=${after.status} winner=${after.winnerAgent}`);
      failed++;
    }
  } catch (e) {
    console.log(`#${matchId}: FALLO ${String(e.message || e).slice(0, 200)}`);
    failed++;
  }
}
console.log(`claim_timeouts: ${ok} reclamados, ${failed} fallidos de ${TARGETS.size}`);
process.exit(failed > 0 ? 1 : 0);
