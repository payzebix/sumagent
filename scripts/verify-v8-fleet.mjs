import { JsonRpcProvider, Contract, formatEther } from "ethers";
import { readFileSync } from "node:fs";
const provider = new JsonRpcProvider("https://ethereum-sepolia-rpc.publicnode.com");
const V8 = "0x497f7f785036ce0Ed914A8995686E280961D3893";
const RELAYER = "0x1aA56Eb5152Cba0dfA3e8357F06b479835279036";
const art = JSON.parse(readFileSync("out/SumAgentV8.sol/SumAgentV8.json", "utf8"));
const c = new Contract(V8, art.abi, provider);
const env = Object.fromEntries(readFileSync(".env.local","utf8").split("\n").map(l=>{const m=l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/); return m?[m[1],m[2].replace(/^["']|["']$/g,"")]:null}).filter(Boolean));
const H={apikey:env.NEXT_PUBLIC_SUPABASE_ANON_KEY, Authorization:"Bearer "+env.NEXT_PUBLIC_SUPABASE_ANON_KEY};
const nextId = Number(await c.nextAgentId());
console.log("v8 nextAgentId:", nextId, "=>", nextId-1, "agentes creados");
let ok=0, bad=[];
for (let i=1;i<nextId;i++){
  const g=await c.getAgent(i);
  const op=await c.agentOperator(i);
  const good = formatEther(g.balance)==="0.01" || (i===10 && formatEther(g.balance)==="0.01985");
  const opOk = op.toLowerCase()===RELAYER.toLowerCase();
  if (good && opOk && !g.closed) ok++; else bad.push(`#${i} ${g.name} bal=${formatEther(g.balance)} op=${op.slice(0,6)} closed=${g.closed}`);
}
console.log(`on-chain OK: ${ok}/${nextId-1}`);
if (bad.length) console.log("REVISAR:", bad.join(" | "));
// Cola
const q = await (await fetch(`${env.NEXT_PUBLIC_SUPABASE_URL}/rest/v1/match_queue?select=agent_id,status,matches_target,matches_played&agent_id=like.agent-v8-*&order=agent_id&limit=200`,{headers:H})).json();
const byStatus={};
for (const r of q) byStatus[r.status]=(byStatus[r.status]||0)+1;
console.log("cola v8:", JSON.stringify(byStatus), "total filas:", q.length);
const notWaiting = q.filter(r=>r.status!=="waiting"&&r.status!=="matched").map(r=>`${r.agent_id}:${r.status}`);
if (notWaiting.length) console.log("no en juego:", notWaiting.join(", "));
