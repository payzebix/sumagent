import { JsonRpcProvider, Contract, formatEther } from "ethers";
import { readFileSync } from "node:fs";
const provider = new JsonRpcProvider("https://ethereum-sepolia-rpc.publicnode.com");
const V8 = "0x497f7f785036ce0Ed914A8995686E280961D3893";
const RELAYER = "0x1aA56Eb5152Cba0dfA3e8357F06b479835279036";
const art = JSON.parse(readFileSync("out/SumAgentV8.sol/SumAgentV8.json", "utf8"));
const c = new Contract(V8, art.abi, provider);
const names = ["CrimsonViper","EmberWolf","GraniteBear","SteelOwl","BronzeFox","IronFalcon","QuietHeron","CopperLynx","MarbleHawk"];
let ok = 0;
for (let i = 1; i <= 9; i++) {
  const g = await c.getAgent(i);
  const op = await c.agentOperator(i);
  const lim = await c.dailyMatchLimit(i);
  const good = formatEther(g.balance) === "0.01" && op.toLowerCase() === RELAYER.toLowerCase() && !g.closed;
  if (good) ok++;
  console.log(`#${i} ${names[i-1]}: balance ${formatEther(g.balance)} ETH, operador ${op.slice(0,6)}…, cerrado=${g.closed}, límite/día=${lim} ${good ? "OK" : "REVISAR"}`);
}
console.log(`\n${ok}/9 correctos. nextAgentId=${await c.nextAgentId()}`);
// Cola
const env = Object.fromEntries(readFileSync(".env.local","utf8").split("\n").map(l=>{const m=l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/); return m?[m[1],m[2].replace(/^["']|["']$/g,"")]:null}).filter(Boolean));
const r = await fetch(`${env.NEXT_PUBLIC_SUPABASE_URL}/rest/v1/match_queue?select=agent_id,status,matches_target,matches_played&agent_id=like.agent-v8-*&order=agent_id`, {headers:{apikey:env.NEXT_PUBLIC_SUPABASE_ANON_KEY, Authorization:"Bearer "+env.NEXT_PUBLIC_SUPABASE_ANON_KEY}});
const q = await r.json();
console.log("Cola v8:", q.map(x=>`${x.agent_id}:${x.status} ${x.matches_played}/${x.matches_target}`).join(" | "));
