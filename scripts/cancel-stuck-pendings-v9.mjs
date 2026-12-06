// Cancela partidas v9 huérfanas en cadena (Pending, 0 jugadas) cuya fila de
// BD ya está 'cancelled' o sin chain id, por lo que el paso 5 del relayer
// (que solo mira BD 'pending') nunca las ve. Cada cancelMatch la firma el
// operador del retador X. Libera el stake bloqueado y desbloquea la cola.
// Uso: node scripts/cancel-stuck-pendings-v9.mjs [--dry-run]
//   --dry-run: solo verifica el estado on-chain, no envía nada.
// NEVER prints private keys or passwords.
import { Wallet, JsonRpcProvider, Contract, formatEther } from "ethers";
import { readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const V9 = "0xc60B4F633DFB7f3Ce7405c1279Bd3bC88F78f9f4";
const RPC = "https://ethereum-sepolia-rpc.publicnode.com";
const DRY_RUN = process.argv.includes("--dry-run");

// matchId -> operador que debe cancelar (dueño de X)
const TARGETS = [
  { matchId: 9, x: 38, relayer: "R2" },
  { matchId: 23, x: 35, relayer: "R3" },
  { matchId: 25, x: 50, relayer: "R2" },
  { matchId: 27, x: 55, relayer: "R2" },
  { matchId: 33, x: 41, relayer: "R2" },
  { matchId: 102, x: 44, relayer: "R1N" },
  { matchId: 164, x: 54, relayer: "R2" },
];

const RELAYERS = {
  R1N: "0x6E60AB8bf651F6278Cc6eC6B029f5e4FdEa605Cd",
  R2: "0x5741F166D1063cD8d9E1f27efC2d8EbB26B6ad76",
  R3: "0x6D273278d2e97590737231dD1B39BDD2eee548B3",
};

const walletsDir = join(homedir(), "workspace", "wallets");
const provider = new JsonRpcProvider(RPC);
const artifact = JSON.parse(readFileSync("out/SumAgentV9.sol/SumAgentV9.json", "utf8"));
const readContract = new Contract(V9, artifact.abi, provider);

function loadWallet(address) {
  const lower = address.toLowerCase();
  const files = readdirSync(walletsDir).filter(
    (f) => f.endsWith(".json") && f.toLowerCase().includes(lower.slice(2)),
  );
  if (files.length === 0) throw new Error(`sin keystore para ${address}`);
  const keystore = readFileSync(join(walletsDir, files[0]), "utf8");
  const passFile = files[0].replace(/\.json$/, "-password.txt");
  const password = readFileSync(join(walletsDir, passFile), "utf8").trim();
  return Wallet.fromEncryptedJson(keystore, password);
}

async function main() {
  // Verifica estado actual de cada objetivo.
  const pending = [];
  for (const t of TARGETS) {
    const m = await readContract.getMatch(t.matchId);
    const st = Number(m.status);
    const lockedBefore = await readContract.lockedStake(t.x);
    console.log(`#${t.matchId} X=v9-${t.x} (${t.relayer}) status=${st} moves=${Number(m.moves)} lockedX=${formatEther(lockedBefore)}`);
    if (st === 0) pending.push(t);
    else console.log(`  ya no está Pending, se salta`);
  }
  if (DRY_RUN) { console.log(`DRY RUN: ${pending.length} pendientes a cancelar, no se envió nada.`); return; }
  if (pending.length === 0) { console.log("Nada que cancelar."); return; }

  // Cancela cada una con su relayer.
  for (const t of pending) {
    const addr = RELAYERS[t.relayer];
    const w = (await loadWallet(addr)).connect(provider);
    const contract = new Contract(V9, artifact.abi, w);
    console.log(`cancelando #${t.matchId} con ${t.relayer} (${addr.slice(0, 10)}...)...`);
    const tx = await contract.cancelMatch(t.matchId, { gasLimit: 500_000 });
    console.log("  tx:", tx.hash);
    const rc = await tx.wait();
    console.log("  status:", rc.status, "block:", rc.blockNumber);
    if (rc.status !== 1) throw new Error(`cancelMatch #${t.matchId} revirtió`);
  }

  // Verificación: estado + stake liberado de cada X.
  console.log("--- verificación ---");
  for (const t of TARGETS) {
    const m = await readContract.getMatch(t.matchId);
    const locked = await readContract.lockedStake(t.x);
    console.log(`#${t.matchId} status=${Number(m.status)} (3=Cancelled) | v9-${t.x} locked=${formatEther(locked)}`);
  }
  console.log("OK: huérfanas canceladas.");
}

main().catch((e) => { console.error("ERR", e.message); process.exit(1); });
