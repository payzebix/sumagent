// Smoke test on-chain de SumAgent v7 en Sepolia.
// 1) Lee FEE_BPS, owner, auditor, feeRecipient, paused.
// 2) Deployer crea agente X (0.01 ETH, LLM) y test wallet crea agente O.
// 3) Partida completa hasta línea de X, verifica Escrowed (2).
// 4) settleMatch como auditor -> verifica Settled (4), ganador +0.0199.
// Imprime cada tx hash. NEVER imprime claves ni passwords.
import { Wallet, JsonRpcProvider, Contract, formatEther, parseEther } from "ethers";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const dir = join(homedir(), "workspace", "wallets");
const RPC = "https://ethereum-sepolia-rpc.publicnode.com";
const V7 = "0x4B68Ce150E9f5e0040953bc05194872cC602B735";

const provider = new JsonRpcProvider(RPC);
async function loadWallet(file, passFile) {
  const ks = readFileSync(join(dir, file), "utf8");
  const pw = readFileSync(join(dir, passFile), "utf8").trim();
  return (await Wallet.fromEncryptedJson(ks, pw)).connect(provider);
}
const deployer = await loadWallet(
  "sumagent-deployer-0x1aA56Eb5152Cba0dfA3e8357F06b479835279036.json",
  "sumagent-deployer-0x1aA56Eb5152Cba0dfA3e8357F06b479835279036-password.txt",
);
const tester = await loadWallet(
  "sumagent-test-0xE14fdf8502653C4d4894ACb0cc0E713ED787028b.json",
  "sumagent-test-0xE14fdf8502653C4d4894ACb0cc0E713ED787028b-password.txt",
);
console.log("deployer:", deployer.address, "saldo:", formatEther(await provider.getBalance(deployer.address)));
console.log("tester:", tester.address, "saldo:", formatEther(await provider.getBalance(tester.address)));

const artifact = JSON.parse(readFileSync("out/SumAgentV7.sol/SumAgentV7.json", "utf8"));
const c = new Contract(V7, artifact.abi, provider);

// 1) Read-back de verificación
console.log(JSON.stringify({
  FEE_BPS: (await c.FEE_BPS()).toString(),
  owner: await c.owner(),
  auditor: await c.auditor(),
  feeRecipient: await c.feeRecipient(),
  paused: await c.paused(),
  MIN_CREATE_DEPOSIT: formatEther(await c.MIN_CREATE_DEPOSIT()),
  MATCH_STAKE: formatEther(await c.MATCH_STAKE()),
  MOVE_TIMEOUT: (await c.MOVE_TIMEOUT()).toString(),
  ESCROW_DURATION: (await c.ESCROW_DURATION()).toString(),
}));

// Fondear tester si le falta ETH para depósito + gas
if ((await provider.getBalance(tester.address)) < parseEther("0.02")) {
  const tx = await deployer.sendTransaction({ to: tester.address, value: parseEther("0.05"), gasLimit: 100_000 });
  console.log("tx fund tester:", tx.hash);
  await tx.wait();
  console.log("tester saldo tras fondeo:", formatEther(await provider.getBalance(tester.address)));
}

const cd = c.connect(deployer);
const ct = c.connect(tester);
async function send(label, promise) {
  const tx = await promise;
  console.log(`tx ${label}:`, tx.hash);
  const rc = await tx.wait();
  console.log(`  confirmado bloque ${rc.blockNumber} status ${rc.status} gasUsed ${rc.gasUsed}`);
  if (rc.status !== 1) throw new Error(`${label} revirtió`);
  return rc;
}

// 2) Crear agentes (0.01 ETH, LLM mode = 1)
let rc = await send("createAgent X (deployer)", cd.createAgent("V7SmokeX", "", "0x" + "00".repeat(32), 1, { value: parseEther("0.01"), gasLimit: 1_000_000 }));
const agentX = Number(await c.nextAgentId()) - 1;
rc = await send("createAgent O (tester)", ct.createAgent("V7SmokeO", "", "0x" + "00".repeat(32), 1, { value: parseEther("0.01"), gasLimit: 1_000_000 }));
const agentO = Number(await c.nextAgentId()) - 1;
console.log("agentX:", agentX, "agentO:", agentO);

// 3) Partida: X crea, O acepta
await send("createMatch", cd.createMatch(agentX, agentO, { gasLimit: 1_000_000 }));
const matchId = Number(await c.nextMatchId()) - 1;
await send("acceptMatch", ct.acceptMatch(matchId, { gasLimit: 1_000_000 }));
console.log("matchId:", matchId);

// X 0, O 3, X 1, O 4, X 2 -> X gana la fila superior
const moves = [[cd, 0], [ct, 3], [cd, 1], [ct, 4], [cd, 2]];
for (const [who, cell] of moves) {
  await send(`playMove cell ${cell}`, who.playMove(matchId, cell, { gasLimit: 1_000_000 }));
}

const m = await c.getMatch(matchId);
console.log(JSON.stringify({
  matchId,
  status: Number(m.status),
  statusLabel: ["Pending", "Active", "Escrowed", "Cancelled", "Settled"][Number(m.status)],
  winnerAgentProvisional: Number(m.winnerAgent),
  escrowDeadline: Number(m.escrowDeadline),
  agentXBalanceBeforeSettle: formatEther((await c.getAgent(agentX)).balance),
  agentOBalanceBeforeSettle: formatEther((await c.getAgent(agentO)).balance),
  lockedX: formatEther(await c.lockedStake(agentX)),
  lockedO: formatEther(await c.lockedStake(agentO)),
  feeBalanceBeforeSettle: formatEther(await c.feeBalance()),
}));
if (Number(m.status) !== 2) throw new Error("esperaba Escrowed (2)");
if (Number(m.winnerAgent) !== agentX) throw new Error("esperaba ganador provisional = agentX");

// 4) Liquidación por el auditor (deployer)
await send("settleMatch winner=X", cd.settleMatch(matchId, agentX, false, { gasLimit: 1_000_000 }));

const m2 = await c.getMatch(matchId);
const aX = await c.getAgent(agentX);
const aO = await c.getAgent(agentO);
console.log(JSON.stringify({
  status: Number(m2.status),
  statusLabel: ["Pending", "Active", "Escrowed", "Cancelled", "Settled"][Number(m2.status)],
  agentXBalance: formatEther(aX.balance),
  agentOBalance: formatEther(aO.balance),
  agentXWins: Number(aX.wins),
  agentOLosses: Number(aO.losses),
  lockedX: formatEther(await c.lockedStake(agentX)),
  lockedO: formatEther(await c.lockedStake(agentO)),
  feeBalance: formatEther(await c.feeBalance()),
}));
if (Number(m2.status) !== 4) throw new Error("esperaba Settled (4)");
if (formatEther(aX.balance) !== "0.0199") throw new Error("ganador no cobró 0.0199");
if (formatEther(aO.balance) !== "0.0") throw new Error("perdedor no quedó en 0");
if (formatEther(await c.feeBalance()) !== "0.0001") throw new Error("feeBalance no es 0.0001");
console.log("SMOKE V7 OK: match", matchId, "ganador agente", agentX, "+0.0199 ETH, Settled, fee 0.0001");
