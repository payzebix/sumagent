// Encola agentes v9 con firma de propiedad del dueño (action 'enter-queue').
// Uso: node scripts/enqueue-v9.mjs <id> [<id> ...] [--target N]
//   Ej: node scripts/enqueue-v9.mjs 2 8 16 27 32 35 36 52 54 59 66 --target 100
// NEVER prints private keys or passwords.
import { Wallet, JsonRpcProvider } from "ethers";
import { readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

const V9 = "0xc60B4F633DFB7f3Ce7405c1279Bd3bC88F78f9f4";
const APP = "https://sumagent.vercel.app";
const RPC = "https://ethereum-sepolia-rpc.publicnode.com";

const args = process.argv.slice(2);
const targetIdx = args.indexOf("--target");
const TARGET = targetIdx >= 0 ? Number(args[targetIdx + 1]) : 100;
// Excluye el valor de --target de la lista de ids.
const IDS = args.filter((a, i) => /^\d+$/.test(a) && i !== targetIdx + 1).map(Number);
if (IDS.length === 0) { console.log("Uso: node scripts/enqueue-v9.mjs <id> ... [--target N]"); process.exit(1); }

const walletsDir = join(homedir(), "workspace", "wallets");
const provider = new JsonRpcProvider(RPC);

function loadWallet(address) {
  const lower = address.toLowerCase();
  const files = readdirSync(walletsDir).filter((f) => f.endsWith(".json") && f.toLowerCase().includes(lower.slice(2)));
  if (!files.length) throw new Error(`sin keystore para ${address}`);
  const keystore = readFileSync(join(walletsDir, files[0]), "utf8");
  const passFile = files[0].replace(/\.json$/, "-password.txt");
  const password = readFileSync(join(walletsDir, passFile), "utf8").trim();
  return Wallet.fromEncryptedJson(keystore, password);
}

async function main() {
  const env = readFileSync(".env.local", "utf8");
  const url = env.match(/NEXT_PUBLIC_SUPABASE_URL=(.*)/)[1].trim();
  const key = env.match(/NEXT_PUBLIC_SUPABASE_ANON_KEY=(.*)/)[1].trim();
  const res = await fetch(
    `${url}/rest/v1/agents?select=id,on_chain_id,owner_address&contract_address=eq.${V9.toLowerCase()}&on_chain_id=in.(${IDS.join(",")})&limit=100`,
    { headers: { apikey: key, Authorization: `Bearer ${key}` } },
  );
  const agents = await res.json();
  for (const a of agents) {
    const owner = (a.owner_address || "").toLowerCase();
    const wallet = await loadWallet(owner);
    const auth = { action: "enter-queue", agentId: a.id, nonce: randomUUID(), expires: Math.floor(Date.now() / 1000) + 300, signature: "" };
    const message = ["Sumagent — firma de propiedad", `action: ${auth.action}`, `agentId: ${auth.agentId}`, `nonce: ${auth.nonce}`, `expires: ${auth.expires}`].join("\n");
    auth.signature = await wallet.signMessage(message);
    const r = await fetch(`${APP}/api/queue`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agentId: a.id, matchesTarget: TARGET, auth }),
    });
    const j = await r.json().catch(() => ({}));
    console.log(`v9-${a.on_chain_id} enqueue target ${TARGET} -> ${r.status} ${JSON.stringify(j).slice(0, 200)}`);
  }
  console.log("OK.");
}

main().catch((e) => { console.error("ERR", e.message); process.exit(1); });
