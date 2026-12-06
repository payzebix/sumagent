// Redistribución 2026-12-04 (orden del usuario):
// Retirar 1 ETH de v9-36 EliteBadger (#1, saldo 2.1996) y repartirlo en
// partes iguales entre v9-95 SharpLion (#2), v9-60 VelvetSloth (#3) y
// v9-27 HazelFox (#5) para que puedan jugar hoy.
// Flujo (topUp es owner-only, así que el ETH pasa por cada wallet dueña):
//  1. 0xB3311397 retira 1 ETH de v9-36 (withdraw) -> su wallet.
//  2. 0xB3311397 transfiere 0.3334 al deployer (v9-95), 0.3333 a 0x4130aB97 (v9-60),
//     0.3333 a 0x5355A630 (v9-27).
//  3. Cada dueño hace topUp a su agente.
// Uso: node scripts/redistribute-top5.mjs [--dry-run]
// NEVER prints private keys or passwords. Only addresses + tx + receipt.
import { Wallet, JsonRpcProvider, Contract, parseEther, formatEther } from "ethers";
import { readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const DRY_RUN = process.argv.includes("--dry-run");
const V9 = "0xc60B4F633DFB7f3Ce7405c1279Bd3bC88F78f9f4";
const RPC = "https://ethereum-sepolia-rpc.publicnode.com";
const DIR = join(homedir(), "workspace", "wallets");
const provider = new JsonRpcProvider(RPC);

const artifact = JSON.parse(readFileSync("out/SumAgentV9.sol/SumAgentV9.json", "utf8"));

function loadWallet(address) {
  const lower = address.toLowerCase();
  const file = readdirSync(DIR).find(
    (f) => f.toLowerCase().includes(lower.slice(2)) && f.endsWith(".json"),
  );
  if (!file) throw new Error(`sin keystore para ${address}`);
  const keystore = readFileSync(join(DIR, file), "utf8");
  const passFile = file.replace(/\.json$/, "-password.txt");
  const password = readFileSync(join(DIR, passFile), "utf8").trim();
  return Wallet.fromEncryptedJson(keystore, password);
}

const OWNER_36 = "0xB3311397de2EFb078d3a990d205c111d824fDf8a";
const OWNER_95 = "0x1aA56Eb5152Cba0dfA3e8357F06b479835279036"; // deployer
const OWNER_60 = "0x4130aB97495B6fe3EfF44B607100a7Ea8120Ccc2";
const OWNER_27 = "0x5355A630169A3495Af936D36Aa530B93B7CcA592";

// Reparto en partes iguales de 1 ETH.
const AMOUNTS = { 95: "0.3334", 60: "0.3333", 27: "0.3333" };

async function readBalances() {
  const read = new Contract(V9, artifact.abi, provider);
  for (const id of [36, 95, 60, 27]) {
    const a = await read.getAgent(id);
    console.log(`v9-${id} ${a.name}: saldo ${formatEther(a.balance)} ETH`);
  }
}

async function main() {
  console.log("ANTES:");
  await readBalances();
  if (DRY_RUN) {
    console.log("DRY RUN: retiraría 1 ETH de v9-36 y repartiría 0.3334/0.3333/0.3333 a v9-95/60/27. Nada enviado.");
    return;
  }

  // 1) Retirar 1 ETH de v9-36.
  const w36 = (await loadWallet(OWNER_36)).connect(provider);
  const c36 = new Contract(V9, artifact.abi, w36);
  console.log("withdraw v9-36 1 ETH...");
  let tx = await c36.withdraw(36, parseEther("1"), { gasLimit: 300_000 });
  console.log("  tx:", tx.hash);
  let rc = await tx.wait();
  console.log("  status:", rc.status, "block:", rc.blockNumber);
  if (rc.status !== 1) throw new Error("withdraw revirtió");

  // 2) Transferir a los tres dueños.
  const transfers = [
    { to: OWNER_95, amount: AMOUNTS[95], label: "deployer (v9-95)" },
    { to: OWNER_60, amount: AMOUNTS[60], label: "0x4130aB97 (v9-60)" },
    { to: OWNER_27, amount: AMOUNTS[27], label: "0x5355A630 (v9-27)" },
  ];
  for (const t of transfers) {
    console.log(`transfer ${t.amount} ETH -> ${t.label}...`);
    tx = await w36.sendTransaction({ to: t.to, value: parseEther(t.amount), gasLimit: 100_000 });
    console.log("  tx:", tx.hash);
    rc = await tx.wait();
    console.log("  status:", rc.status, "block:", rc.blockNumber);
    if (rc.status !== 1) throw new Error(`transfer a ${t.label} revirtió`);
  }

  // 3) TopUp de cada agente por su dueño.
  const topups = [
    { owner: OWNER_95, id: 95, amount: AMOUNTS[95] },
    { owner: OWNER_60, id: 60, amount: AMOUNTS[60] },
    { owner: OWNER_27, id: 27, amount: AMOUNTS[27] },
  ];
  for (const t of topups) {
    const w = (await loadWallet(t.owner)).connect(provider);
    const c = new Contract(V9, artifact.abi, w);
    console.log(`topUp v9-${t.id} ${t.amount} ETH (dueño ${t.owner.slice(0, 10)})...`);
    tx = await c.topUp(t.id, { value: parseEther(t.amount), gasLimit: 300_000 });
    console.log("  tx:", tx.hash);
    rc = await tx.wait();
    console.log("  status:", rc.status, "block:", rc.blockNumber);
    if (rc.status !== 1) throw new Error(`topUp v9-${t.id} revirtió`);
  }

  console.log("DESPUÉS:");
  await readBalances();
  console.log("OK: 1 ETH redistribuido de v9-36 a v9-95/60/27.");
}

main().catch((e) => { console.error("ERR", e.message); process.exit(1); });
