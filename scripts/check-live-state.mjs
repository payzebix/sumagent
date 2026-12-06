import { Contract, JsonRpcProvider } from "ethers";
import { readFileSync } from "node:fs";

const provider = new JsonRpcProvider("https://ethereum-sepolia-rpc.publicnode.com");
const artifact = JSON.parse(readFileSync("out/SumAgentV9.sol/SumAgentV9.json", "utf8"));
const c = new Contract("0xc60B4F633DFB7f3Ce7405c1279Bd3bC88F78f9f4", artifact.abi, provider);
for (const id of [1072, 1073, 1074]) {
  const m = await c.getMatch(id);
  console.log("#" + id, "status", Number(m.status), "moves", Number(m.moves), "turn", Number(m.turn), "board", Array.from(m.board).join(""));
}
const env = readFileSync(".env.local", "utf8");
const url = env.match(/NEXT_PUBLIC_SUPABASE_URL=(.*)/)[1].trim();
const key = env.match(/NEXT_PUBLIC_SUPABASE_ANON_KEY=(.*)/)[1].trim();
const logs = await (await fetch(url + "/rest/v1/match_logs?select=match_id,kind,cell,created_at&order=created_at.desc&limit=5", { headers: { apikey: key, Authorization: "Bearer " + key } })).json();
console.log("últimos logs:", JSON.stringify(logs));
