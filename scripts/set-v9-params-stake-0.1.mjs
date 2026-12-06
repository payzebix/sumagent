// Cambio de mínimos 2026-12-02 (orden del usuario):
//   MIN_CREATE_DEPOSIT = 0.3 ETH (crear agente)
//   MATCH_STAKE        = 0.1 ETH (apuesta por partida)
// ORDEN OBLIGATORIO: primero MIN_CREATE_DEPOSIT (setMatchStake exige
// newStake <= MIN_CREATE_DEPOSIT). Las partidas ya abiertas liquidan con
// su apuesta original (matchStakeOf), así que las que están jugando siguen
// a 0.01 hasta liquidar.
// Uso: node scripts/set-v9-params-stake-0.1.mjs
// NEVER prints private keys or passwords. Only address + tx + receipt.
import { Wallet, JsonRpcProvider, Contract, parseEther, formatEther } from "ethers";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const V9 = "0xc60B4F633DFB7f3Ce7405c1279Bd3bC88F78f9f4";
const RPC = "https://ethereum-sepolia-rpc.publicnode.com";

const dir = join(homedir(), "workspace", "wallets");
const provider = new JsonRpcProvider(RPC);
const keystore = readFileSync(
  join(dir, "sumagent-deployer-0x1aA56Eb5152Cba0dfA3e8357F06b479835279036.json"),
  "utf8",
);
const password = readFileSync(
  join(dir, "sumagent-deployer-0x1aA56Eb5152Cba0dfA3e8357F06b479835279036-password.txt"),
  "utf8",
).trim();
const wallet = (await Wallet.fromEncryptedJson(keystore, password)).connect(provider);
console.log("owner:", wallet.address);

const artifact = JSON.parse(readFileSync("out/SumAgentV9.sol/SumAgentV9.json", "utf8"));
const contract = new Contract(V9, artifact.abi, wallet);

async function readAll(tag) {
  const [min, stake, daily, agents] = await Promise.all([
    contract.MIN_CREATE_DEPOSIT(),
    contract.MATCH_STAKE(),
    contract.MAX_DAILY_MATCHES(),
    contract.MAX_AGENTS_PER_OWNER_PER_DAY(),
  ]);
  console.log(tag, {
    MIN_CREATE_DEPOSIT: formatEther(min),
    MATCH_STAKE: formatEther(stake),
    MAX_DAILY_MATCHES: Number(daily),
    MAX_AGENTS_PER_OWNER_PER_DAY: Number(agents),
  });
}

await readAll("antes:");

async function set(name, fn, arg) {
  const tx = await fn(arg, { gasLimit: 300_000 });
  console.log(name, "tx:", tx.hash);
  const receipt = await tx.wait();
  console.log(name, "status:", receipt.status, "block:", receipt.blockNumber);
  if (receipt.status !== 1) throw new Error(`${name} revirtió`);
}

// 1) Primero el mínimo de creación (0.3), porque setMatchStake exige stake <= min.
await set("setMinCreateDeposit(0.3)", contract.setMinCreateDeposit, parseEther("0.3"));
// 2) Luego la apuesta (0.1 <= 0.3 OK).
await set("setMatchStake(0.1)", contract.setMatchStake, parseEther("0.1"));

await readAll("después:");
console.log("OK: mínimos actualizados a crear 0.3 / partida 0.1");
