// Dry-run de SOLO LECTURA del cierre masivo: para cada agente v6 dado,
// lee getAgent + freeBalance en SU contrato y la partida en BD, y muestra
// la decisión que tomaría el flujo (cerrar / saltar + motivo). NO envía
// ninguna transacción, NO cierra nada, NO retira nada.
// Uso: node scripts/test-bulk-close-dryrun.mjs agent-v6-8 agent-v6-10 agent-v6-12
import { ethers } from 'ethers';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const RPC = 'https://ethereum-sepolia-rpc.publicnode.com';
const env = {};
for (const l of readFileSync(join(homedir(), 'workspace', 'sumagent', '.env.local'), 'utf8').split('\n')) {
  const m = l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
  if (m) env[m[1]] = m[2];
}
const provider = new ethers.JsonRpcProvider(RPC);
const artifact = JSON.parse(readFileSync(join(homedir(), 'workspace', 'sumagent', 'out', 'SumAgent.sol', 'SumAgent.json'), 'utf8'));

async function sb(table, query) {
  const res = await fetch(`${env.NEXT_PUBLIC_SUPABASE_URL}/rest/v1/${table}?${query}`, {
    headers: { apikey: env.NEXT_PUBLIC_SUPABASE_ANON_KEY, Authorization: `Bearer ${env.NEXT_PUBLIC_SUPABASE_ANON_KEY}` },
  });
  return res.json();
}

for (const agentId of process.argv.slice(2)) {
  const rows = await sb('agents', `select=id,name,owner_address,on_chain_id,contract_address&id=eq.${encodeURIComponent(agentId)}`);
  const a = rows[0];
  if (!a) { console.log(`${agentId}: sin fila en BD`); continue; }
  const contract = new ethers.Contract(a.contract_address, artifact.abi, provider);
  let g, free;
  try {
    g = await contract.getAgent(a.on_chain_id);
  } catch (e) {
    console.log(`${agentId} (${a.name}): no se lee getAgent: ${String(e).slice(0, 120)}`);
    continue;
  }
  try {
    free = await contract.freeBalance(a.on_chain_id);
  } catch {
    free = null; // v6 underflow → se trata como bloqueado
  }
  const balance = Number(ethers.formatEther(g.balance));
  const freeEth = free === null ? null : Number(ethers.formatEther(free));
  const closed = Boolean(g.closed);
  const matches = await sb('matches', `select=id,status&or=(agent_x_id.eq.${agentId},agent_o_id.eq.${agentId})&status=in.(pending,active)&limit=1`);
  const queued = await sb('match_queue', `select=agent_id&agent_id=eq.${agentId}&status=eq.matched&limit=1`);
  const busyDb = (matches.length ?? 0) > 0 || (queued.length ?? 0) > 0;
  let decision;
  if (closed) decision = 'SALTAR: ya estaba cerrado';
  else if (busyDb || (freeEth !== null && freeEth < balance - 1e-9) || freeEth === null) {
    decision = freeEth === null
      ? 'SALTAR: freeBalance revierte (underflow v6 → se trata como bloqueado)'
      : 'SALTAR: en partida, ciérralo cuando termine';
  } else decision = `CERRAR: closeAgent + withdraw de barrido (saldo ${balance.toFixed(4)} ETH)`;
  console.log(`${agentId} (${a.name}) balance=${balance.toFixed(4)} free=${freeEth === null ? 'REVIERTE' : freeEth.toFixed(4)} closed=${closed} busyDb=${busyDb} → ${decision}`);
}
console.log('dry-run: ninguna transacción enviada.');
