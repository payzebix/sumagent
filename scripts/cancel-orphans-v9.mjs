// One-off: cancela las partidas huérfanas v9 #10 y #21 (orden del usuario
// 2026-11-27). Solo el retador (X) o su operador puede cancelar una partida
// Pending (contrato v9, cancelMatch). #10: X=v9-37, operador R1N.
// #21: X=v9-20, operador R3. Cada cancelación libera 0.001 ETH del X.
import { readFileSync } from 'node:fs';
import { ethers } from 'ethers';

const ROOT = new URL('..', import.meta.url).pathname;
const env = Object.fromEntries(
  readFileSync(`${ROOT}.env.local`, 'utf8').split('\n').filter(Boolean)
    .map((l) => { const i = l.indexOf('='); return [l.slice(0, i), l.slice(i + 1)]; }),
);
const abi = JSON.parse(readFileSync(`${ROOT}out/SumAgentV9.sol/SumAgentV9.json`, 'utf8')).abi;
const provider = new ethers.JsonRpcProvider('https://ethereum-sepolia-rpc.publicnode.com');
const c = new ethers.Contract(env.NEXT_PUBLIC_SUMAGENT_CONTRACT, abi, provider);

async function cancel(matchId, agentX, privKey, label) {
  const wallet = new ethers.Wallet(privKey, provider);
  const write = new ethers.Contract(env.NEXT_PUBLIC_SUMAGENT_CONTRACT, abi, wallet);
  const before = await c.getMatch(matchId);
  console.log(`#${matchId} antes: status ${Number(before.status)} (0=Pending), X=v9-${agentX}`);
  const lockedBefore = await c.lockedStake(agentX);
  console.log(`  lockedStake v9-${agentX} antes: ${ethers.formatEther(lockedBefore)}`);
  const tx = await write.cancelMatch(matchId, { gasLimit: 500_000 });
  console.log(`  ${label} cancelMatch tx: ${tx.hash}`);
  const rc = await tx.wait();
  console.log(`  confirmada, bloque ${rc.blockNumber}, status ${rc.status}`);
  if (rc.status !== 1) throw new Error(`cancelMatch #${matchId} revirtió`);
  const after = await c.getMatch(matchId);
  const lockedAfter = await c.lockedStake(agentX);
  const ag = await c.getAgent(agentX);
  console.log(`#${matchId} después: status ${Number(after.status)} (3=Cancelled), lockedStake v9-${agentX}: ${ethers.formatEther(lockedAfter)}, balance: ${ethers.formatEther(ag.balance)}`);
}

await cancel(10, 37, env.RELAYER_R1N_PRIVATE_KEY, 'R1N');
await cancel(21, 20, env.RELAYER_R3_PRIVATE_KEY, 'R3');
console.log('Huérfanos #10 y #21 cancelados.');
