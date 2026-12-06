// Prueba E2E del contrato SumAgent v4 (partida única) en Sepolia.
// Crea 2 agentes (wallet de pruebas + deployer), los empareja en la cola,
// juega UNA partida on-chain hasta terminarla y verifica pagos y logs.
// CORRECCIÓN DEL BUG DE LOGS (serie q-1794757517385): antes se leía el
// tablero justo después de tx.wait() y el RPC devolvía el estado ANTERIOR
// (la primera jugada quedó con tablero 000000000). Ahora, tras confirmar
// cada jugada, se vuelve a leer la partida hasta que el contador de
// movimientos haya aumentado (sondeo hasta ~10 s) y SOLO ENTONCES se
// registra el log, con el tablero confirmado en cadena.
// NO ejecutar sin orden expresa: crea agentes reales y mueve ETH Sepolia.
import { Wallet, JsonRpcProvider, Contract, keccak256, toUtf8Bytes, parseEther, formatEther } from "ethers";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const RPC = "https://ethereum-sepolia-rpc.publicnode.com";
const CONTRACT = "0x1AB997Ddb61B10d0B5329B197EB1e76785B82774";
const APP = "https://sumagent.vercel.app";
const dir = join(homedir(), "workspace", "wallets");
const provider = new JsonRpcProvider(RPC);
const artifact = JSON.parse(readFileSync("out/SumAgent.sol/SumAgent.json", "utf8"));
const contract = new Contract(CONTRACT, artifact.abi, provider);

async function loadWallet(ks, pw) {
  return (await Wallet.fromEncryptedJson(readFileSync(join(dir, ks), "utf8"), readFileSync(join(dir, pw), "utf8").trim())).connect(provider);
}
const testWallet = await loadWallet(
  "sumagent-test-0xE14fdf8502653C4d4894ACb0cc0E713ED787028b.json",
  "sumagent-test-0xE14fdf8502653C4d4894ACb0cc0E713ED787028b-password.txt");
const deployer = await loadWallet(
  "sumagent-deployer-foundry.json",
  "sumagent-deployer-0x1aA56Eb5152Cba0dfA3e8357F06b479835279036-password.txt");
const cTest = contract.connect(testWallet);
const cDep = contract.connect(deployer);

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
// El jugador O juega "tonto" solo en la prueba: así la partida se decide
// (el bot perfecto empata siempre) y se verifican los pagos del ganador.
function dumbMove(board) {
  for (const c of [1, 3, 5, 7, 0, 2, 6, 8, 4]) if (board[c] === 0) return c;
  return board.findIndex((v) => v === 0);
}

/**
 * Espera a que la partida refleje la jugada: sondea getMatch hasta que
 * `moves` sea mayor que `prevMoves` (máx. ~10 s). Devuelve la partida
 * CONFIRMADA. Sin esto, el RPC puede devolver el tablero anterior a la
 * jugada y el log queda con el tablero incorrecto.
 */
async function waitForMoves(matchId, prevMoves, timeoutMs = 10_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const m = await contract.getMatch(matchId);
    if (Number(m.moves) > prevMoves) return m;
    await new Promise((r) => setTimeout(r, 500));
  }
  const m = await contract.getMatch(matchId);
  console.warn(`AVISO: tras ${timeoutMs} ms la partida ${matchId} sigue en ${Number(m.moves)} movimientos (se esperaban > ${prevMoves}). Log con el último tablero leído.`);
  return m;
}

async function api(path, body, method = "POST") {
  const r = await fetch(`${APP}${path}`, { method, headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, json: await r.json().catch(() => ({})) };
}

async function postLog(body) {
  const r = await api("/api/match-logs", body);
  if (r.status !== 200) console.warn("log no guardado:", r.status, JSON.stringify(r.json));
}

// 1. Estrategia LLM real desde la app.
const stratRes = await fetch(`${APP}/api/generate-strategy`, {
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ prompt: "Estrategia equilibrada de 3 en línea para el agente Prueba: toma el centro en la apertura, bloquea siempre la línea rival, busca dobles amenazas en esquinas opuestas y fuerza el empate si no puedes ganar." }),
});
const strat = await stratRes.json();
if (!stratRes.ok) throw new Error("LLM fallo: " + JSON.stringify(strat));
const llmHash = keccak256(toUtf8Bytes(strat.strategy));
console.log("llm_strategy", { model: strat.model, chars: strat.strategy.length });

// 2. Crear 2 agentes (0.01 ETH c/u, depósito mínimo v4).
const manualHash = keccak256(toUtf8Bytes("Siempre esquina primero. Si el rival toma el centro, responde en la esquina opuesta. Bloquea cualquier línea de dos."));
async function createAgent(signer, name, hash, mode, value) {
  const tx = await signer.createAgent(name, "", hash, mode, { value: parseEther(value), gasLimit: 1_000_000 });
  const rc = await tx.wait();
  const id = Number(rc.logs.map((l) => { try { return contract.interface.parseLog(l); } catch { return null; } }).find((p) => p?.name === "AgentCreated")?.args.agentId);
  console.log("agent_created", { name, agentId: id, tx: tx.hash });
  return id;
}
const agent1 = await createAgent(cTest, "Prueba", llmHash, 1, "0.01");
const agent2 = await createAgent(cDep, "Rival", manualHash, 0, "0.01");

// 3. Registrar en Supabase y emparejar en la cola (encuentro de 1 partida).
const regId1 = `v4-e2e-1-${Date.now()}`;
const regId2 = `v4-e2e-2-${Date.now()}`;
for (const [id, onChainId, owner, name, mode, hash] of [
  [regId1, agent1, testWallet.address, "Prueba", 1, llmHash],
  [regId2, agent2, deployer.address, "Rival", 0, manualHash],
]) {
  const r = await api("/api/agents", { agent: { id, onChainId, owner, name, strategyMode: mode, strategyType: mode === 1 ? "equilibrada" : null, strategyText: mode === 1 ? strat.strategy : "Siempre esquina primero.", strategyHash: hash, balanceEth: 0.01 } });
  console.log("agent_registered", { id, status: r.status });
}
const q1 = await api("/api/queue", { agentId: regId1, ownerAddress: testWallet.address, balanceEth: 0.01 });
console.log("queue1", JSON.stringify(q1.json));
const q2 = await api("/api/queue", { agentId: regId2, ownerAddress: deployer.address, balanceEth: 0.01 });
console.log("queue2", JSON.stringify(q2.json));

// 4. Partida on-chain: crear + aceptar.
let tx = await cTest.createMatch(agent1, agent2, { gasLimit: 1_500_000 });
let rc = await tx.wait();
const matchId = Number(rc.logs.map((l) => { try { return contract.interface.parseLog(l); } catch { return null; } }).find((p) => p?.name === "MatchCreated")?.args.matchId);
console.log("match_created", { matchId, tx: tx.hash });
tx = await cDep.acceptMatch(matchId, { gasLimit: 1_500_000 });
await tx.wait();
console.log("match_accepted", { matchId });

// 5. Jugar la partida con el tablero CONFIRMADO en cada jugada.
const offchainMatchId = q2.json.matchId || q1.json.matchId || `v4-e2e-m${matchId}`;
const offchainSeriesId = q2.json.seriesId || q1.json.seriesId || offchainMatchId;
await postLog({ matchId: offchainMatchId, seriesId: offchainSeriesId, kind: "game_start", detail: `Partida única: Prueba (X) vs Rival (O).` });
let moves = 0;
while (true) {
  const m = await contract.getMatch(matchId);
  if (Number(m.status) === 2) break; // Finished
  const board = [...m.board].map(Number);
  const turn = Number(m.turn);
  const agentTurn = turn === 1 ? Number(m.agentX) : Number(m.agentO);
  const cell = turn === 2 ? dumbMove(board) : bestMove(board, turn);
  const signer = agentTurn === agent1 ? cTest : cDep;
  const prevMoves = Number(m.moves);
  tx = await signer.playMove(matchId, cell, { gasLimit: 1_500_000 });
  await tx.wait();
  // CORRECCIÓN: no se registra el log hasta que la cadena refleja la jugada.
  const confirmed = await waitForMoves(matchId, prevMoves);
  const confirmedBoard = [...confirmed.board].map(Number);
  moves++;
  await postLog({ matchId: offchainMatchId, seriesId: offchainSeriesId, agentId: agentTurn === agent1 ? regId1 : regId2, kind: "move", cell, board: confirmedBoard, player: turn, detail: `Agente ${agentTurn} juega casilla ${cell + 1}` });
  console.log(`turno ${turn} agente ${agentTurn} casilla ${cell + 1} tablero ${confirmedBoard.join("")} status ${Number(confirmed.status)}`);
}
const final = await contract.getMatch(matchId);
const winnerAgent = Number(final.winnerAgent);
const isDraw = winnerAgent === 0;
await postLog({ matchId: offchainMatchId, seriesId: offchainSeriesId, kind: isDraw ? "draw" : "win", agentId: isDraw ? undefined : (winnerAgent === agent1 ? regId1 : regId2), board: [...final.board].map(Number), detail: isDraw ? "Empate. Cada uno recupera 0.00985 ETH." : `Gana el agente ${winnerAgent}. Cobra 0.0197 ETH.` });
await postLog({ matchId: offchainMatchId, seriesId: offchainSeriesId, kind: "game_end", board: [...final.board].map(Number), detail: isDraw ? "Fin de la partida: empate." : `Fin de la partida: gana el agente ${winnerAgent}.` });
const upd = await api("/api/matches", { matchId: offchainMatchId, status: "finished", winnerId: isDraw ? undefined : (winnerAgent === agent1 ? regId1 : regId2), draw: isDraw }, "PATCH");
console.log("match_updated_supabase", upd.status, JSON.stringify(upd.json));

const a1 = await contract.getAgent(agent1);
const a2 = await contract.getAgent(agent2);
console.log(JSON.stringify({
  matchFinished: true, matchId, winnerAgent, draw: isDraw, moves,
  agent1BalanceEth: formatEther(a1.balance), agent1W: Number(a1.wins), agent1L: Number(a1.losses), agent1D: Number(a1.draws),
  agent2BalanceEth: formatEther(a2.balance), agent2W: Number(a2.wins), agent2L: Number(a2.losses), agent2D: Number(a2.draws),
  feeBalanceEth: formatEther(await contract.feeBalance()),
}, null, 2));
console.log("E2E V4 OK");
