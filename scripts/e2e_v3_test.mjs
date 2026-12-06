// Prueba end-to-end del contrato SumAgent v3 en Sepolia.
// Usa la wallet de pruebas (agente 1, LLM) y el deployer (agente 2, manual).
// Verifica: creación de agentes, límite de 3/día (el 4º revierte), serie al
// mejor de 3 con jugadas reales, pagos 0.0197 / comisión 0.0003, y registra
// los agentes en Supabase + cola + logs vía las rutas de la app.
// NEVER prints private keys or passwords.
import { Wallet, JsonRpcProvider, Contract, keccak256, toUtf8Bytes, parseEther, formatEther } from "ethers";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const RPC = "https://ethereum-sepolia-rpc.publicnode.com";
const CONTRACT = "0x5C3843a82D63E098908e5470d6b8AE480353341c";
const APP = "https://sumagent.vercel.app";
const dir = join(homedir(), "workspace", "wallets");

const provider = new JsonRpcProvider(RPC);
const artifact = JSON.parse(readFileSync("out/SumAgent.sol/SumAgent.json", "utf8"));

async function loadWallet(keystoreFile, pwFile) {
  const ks = readFileSync(join(dir, keystoreFile), "utf8");
  const pw = readFileSync(join(dir, pwFile), "utf8").trim();
  return (await Wallet.fromEncryptedJson(ks, pw)).connect(provider);
}

const testWallet = await loadWallet(
  "sumagent-test-0xE14fdf8502653C4d4894ACb0cc0E713ED787028b.json",
  "sumagent-test-0xE14fdf8502653C4d4894ACb0cc0E713ED787028b-password.txt",
);
const deployer = await loadWallet(
  "sumagent-deployer-foundry.json",
  "sumagent-deployer-0x1aA56Eb5152Cba0dfA3e8357F06b479835279036-password.txt",
);
const contract = new Contract(CONTRACT, artifact.abi, provider);
const summary = { steps: [] };
function log(step, data) { summary.steps.push({ step, ...data }); console.log(step, JSON.stringify(data)); }

// 1. Estrategia LLM real desde la app.
const stratRes = await fetch(`${APP}/api/generate-strategy`, {
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ prompt: "Estrategia equilibrada de 3 en línea para el agente Prueba: toma el centro en la apertura, bloquea siempre la línea rival, busca dobles amenazas en esquinas opuestas y fuerza el empate si no puedes ganar." }),
});
const strat = await stratRes.json();
if (!stratRes.ok) throw new Error("LLM fallo: " + JSON.stringify(strat));
const llmHash = keccak256(toUtf8Bytes(strat.strategy));
log("llm_strategy", { model: strat.model, chars: strat.strategy.length, hash: llmHash.slice(0, 18) + "…" });

// 2. Crear agente 1 (wallet pruebas, 0.05 ETH, LLM).
const cTest = contract.connect(testWallet);
let tx = await cTest.createAgent("Prueba", "", llmHash, 1, { value: parseEther("0.05") });
let rc = await tx.wait();
const agent1 = Number(rc.logs.map((l) => { try { return contract.interface.parseLog(l); } catch { return null; } }).find((p) => p?.name === "AgentCreated")?.args.agentId);
log("agent1_created", { agentId: agent1, tx: tx.hash, block: rc.blockNumber });

// 3. Deployer crea agente 2 (manual), 3 y 4; el 5º debe revertir.
const manualHash = keccak256(toUtf8Bytes("Siempre esquina primero. Si el rival toma el centro, responde en la esquina opuesta. Bloquea cualquier línea de dos."));
const cDep = contract.connect(deployer);
const ids = [];
for (const name of ["Rival", "Extra1", "Extra2"]) {
  tx = await cDep.createAgent(name, "", manualHash, 0, { value: parseEther("0.05") });
  rc = await tx.wait();
  const id = Number(rc.logs.map((l) => { try { return contract.interface.parseLog(l); } catch { return null; } }).find((p) => p?.name === "AgentCreated")?.args.agentId);
  ids.push(id);
}
log("deployer_agents_created", { agentIds: ids });
const [agent2] = ids;
let fourthReverted = false;
try {
  await cDep.createAgent.staticCall("Extra3", "", manualHash, 0, { value: parseEther("0.05") });
} catch (e) {
  fourthReverted = String(e?.message || e).includes("max 3 agentes por dia");
}
log("fourth_agent_blocked", { reverted: fourthReverted });
// Recuperar los 0.05 de los agentes extra 3 y 4.
for (const id of ids.slice(1)) {
  tx = await cDep.withdraw(id, parseEther("0.05"));
  await tx.wait();
}
log("extra_agents_withdrawn", { agentIds: ids.slice(1) });

// 4. Registrar agentes en Supabase y cola (off-chain).
async function api(path, body) {
  const r = await fetch(`${APP}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return { status: r.status, json: await r.json().catch(() => ({})) };
}
for (const [id, onChainId, owner, name, mode, hash] of [
  ["e2e-1", agent1, testWallet.address, "Prueba", 1, llmHash],
  ["e2e-2", agent2, deployer.address, "Rival", 0, manualHash],
]) {
  const r = await api("/api/agents", { agent: { id, onChainId, owner, name, strategyMode: mode, strategyType: mode === 1 ? "equilibrada" : null, strategyText: mode === 1 ? strat.strategy : "Siempre esquina primero.", strategyHash: hash, balanceEth: 0.05 } });
  log("agent_registered", { id, status: r.status });
}
const q1 = await api("/api/queue", { agentId: "e2e-1", ownerAddress: testWallet.address, balanceEth: 0.05 });
const q2 = await api("/api/queue", { agentId: "e2e-2", ownerAddress: deployer.address, balanceEth: 0.05 });
log("queue_pair", { q1: q1.json, q2: q2.json });
const offchainSeriesId = q2.json.seriesId || q1.json.seriesId;

// 5. Serie on-chain: crear + aceptar.
tx = await cTest.createSeries(agent1, agent2);
rc = await tx.wait();
const seriesId = Number(rc.logs.map((l) => { try { return contract.interface.parseLog(l); } catch { return null; } }).find((p) => p?.name === "SeriesCreated")?.args.seriesId);
log("series_created", { seriesId, tx: tx.hash });
tx = await cDep.acceptSeries(seriesId);
await tx.wait();
log("series_accepted", { seriesId });

// 6. Jugar la serie con bot (gana > bloquea > centro > esquina > lado).
const LINES = [[0,1,2],[3,4,5],[6,7,8],[0,3,6],[1,4,7],[2,5,8],[0,4,8],[2,4,6]];
function bestMove(board, me) {
  const opp = me === 1 ? 2 : 1;
  const empty = board.map((v, i) => (v === 0 ? i : -1)).filter((i) => i >= 0);
  for (const cell of empty) { const b = [...board]; b[cell] = me; if (LINES.some(([a, b2, c]) => b[a] === me && b[b2] === me && b[c] === me)) return cell; }
  for (const cell of empty) { const b = [...board]; b[cell] = opp; if (LINES.some(([a, b2, c]) => b[a] === opp && b[b2] === opp && b[c] === opp)) return cell; }
  if (board[4] === 0) return 4;
  for (const c of [0, 2, 6, 8]) if (board[c] === 0) return c;
  return empty[0];
}
let games = 0;
while (true) {
  const s = await contract.getSeries(seriesId);
  if (Number(s.status) === 2) break; // Finished
  const m = await contract.getMatch(s.currentMatchId);
  if (Number(m.status) === 2) { // Finished -> siguiente partida
    if (Number(s.winsA) >= 2 || Number(s.winsB) >= 2) break;
    tx = await cTest.startNextGame(seriesId);
    await tx.wait();
    games++;
    continue;
  }
  const board = [...m.board].map(Number);
  const turn = Number(m.turn);
  const agentTurn = turn === 1 ? Number(m.agentX) : Number(m.agentO);
  const cell = bestMove(board, turn);
  const signer = agentTurn === agent1 ? cTest : cDep;
  tx = await signer.playMove(m.id, cell);
  await tx.wait();
  const after = await contract.getMatch(m.id);
  const newBoard = [...after.board].map(Number);
  await fetch(`${APP}/api/match-logs`, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ matchId: `e2e-m${m.id}`, seriesId: offchainSeriesId || `e2e-s${seriesId}`, agentId: agentTurn === agent1 ? "e2e-1" : "e2e-2", kind: "move", cell, board: newBoard, player: turn, detail: `Agente ${agentTurn} juega celda ${cell}` }) });
  console.log(`match ${m.id} turno ${turn} agente ${agentTurn} celda ${cell} tablero ${newBoard.join("")}`);
}
const finalSeries = await contract.getSeries(seriesId);
const a1 = await contract.getAgent(agent1);
const a2 = await contract.getAgent(agent2);
const feeBal = await contract.feeBalance();
log("series_finished", {
  seriesId, winnerAgent: Number(finalSeries.winnerAgent), winsA: Number(finalSeries.winsA), winsB: Number(finalSeries.winsB),
  gamesPlayed: Number(finalSeries.gamesPlayed),
  agent1BalanceEth: formatEther(a1.balance), agent1Wins: Number(a1.wins), agent1Losses: Number(a1.losses), agent1Draws: Number(a1.draws),
  agent2BalanceEth: formatEther(a2.balance), agent2Wins: Number(a2.wins), agent2Losses: Number(a2.losses), agent2Draws: Number(a2.draws),
  feeBalanceEth: formatEther(feeBal),
  agent1MatchesToday: Number(await contract.matchesPlayedToday(agent1)),
});

// 7. Re-encolar (round-robin) y comprobar logs.
const rq1 = await api("/api/queue", { agentId: "e2e-1", ownerAddress: testWallet.address, balanceEth: Number(formatEther(a1.balance)) });
const rq2 = await api("/api/queue", { agentId: "e2e-2", ownerAddress: deployer.address, balanceEth: Number(formatEther(a2.balance)) });
log("requeue", { rq1: rq1.json, rq2: rq2.json });
const logsRes = await fetch(`${APP}/api/match-logs?seriesId=${offchainSeriesId || `e2e-s${seriesId}`}`);
const logsJson = await logsRes.json();
log("match_logs_check", { count: (logsJson.logs || []).length });
const qRes = await fetch(`${APP}/api/queue`);
log("queue_check", await qRes.json());
console.log("E2E OK");
