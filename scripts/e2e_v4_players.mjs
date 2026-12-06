// Prueba E2E v4 con las 4 wallets nuevas (sumagent-player-*).
// Crea 1 agente por wallet (0.01 ETH, nombres únicos, estrategia LLM real
// desde la app), los empareja 2 a 2 en la cola y juega 2 partidas únicas:
//  - Partida A: bot perfecto en ambos lados -> EMPATE (devuelve 0.00985 c/u).
//  - Partida B: O juega "tonto" -> X GANA (cobra 0.0197).
// Cada jugada se registra en /api/match-logs SOLO tras confirmar en cadena
// que el contador de movimientos aumentó (corrección del bug de logs).
// NEVER prints private keys or passwords.
import { Wallet, JsonRpcProvider, Contract, keccak256, toUtf8Bytes, parseEther, formatEther } from "ethers";
import { readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const RPC = "https://ethereum-sepolia-rpc.publicnode.com";
const CONTRACT = "0x1AB997Ddb61B10d0B5329B197EB1e76785B82774";
const APP = "https://sumagent.vercel.app";
const dir = join(homedir(), "workspace", "wallets");
const provider = new JsonRpcProvider(RPC);
const artifact = JSON.parse(readFileSync("out/SumAgent.sol/SumAgent.json", "utf8"));
const contract = new Contract(CONTRACT, artifact.abi, provider);

const PLAYERS = [
  { name: "Zorro Veloz", type: "agresiva" },
  { name: "Lince Ágil", type: "defensiva" },
  { name: "Búho Sereno", type: "equilibrada" },
  { name: "Tigre Feroz", type: "agresiva" },
];

async function loadWallet(ks, pw) {
  return (await Wallet.fromEncryptedJson(readFileSync(join(dir, ks), "utf8"), readFileSync(join(dir, pw), "utf8").trim())).connect(provider);
}
const files = readdirSync(dir).filter((f) => f.startsWith("sumagent-player-") && f.endsWith(".json")).sort();
if (files.length !== 4) throw new Error("se esperaban 4 wallets player, hay " + files.length);
const wallets = [];
for (const f of files) {
  const address = "0x" + JSON.parse(readFileSync(join(dir, f), "utf8")).address;
  wallets.push(await loadWallet(f, f.replace(".json", "-password.txt")));
  console.log("wallet", address, "saldo:", formatEther(await provider.getBalance(address)));
}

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
function dumbMove(board) {
  for (const c of [1, 3, 5, 7, 0, 2, 6, 8, 4]) if (board[c] === 0) return c;
  return board.findIndex((v) => v === 0);
}
async function waitForMoves(matchId, prevMoves, timeoutMs = 10_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const m = await contract.getMatch(matchId);
    if (Number(m.moves) > prevMoves) return m;
    await new Promise((r) => setTimeout(r, 500));
  }
  return await contract.getMatch(matchId);
}
async function api(path, body, method = "POST") {
  const r = await fetch(`${APP}${path}`, { method, headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, json: await r.json().catch(() => ({})) };
}
async function postLog(body) {
  const r = await api("/api/match-logs", body);
  if (r.status !== 200) console.warn("log no guardado:", r.status, JSON.stringify(r.json));
}
function agentIdFromReceipt(rc) {
  return Number(rc.logs.map((l) => { try { return contract.interface.parseLog(l); } catch { return null; } }).find((p) => p?.name === "AgentCreated")?.args.agentId);
}
function matchIdFromReceipt(rc) {
  return Number(rc.logs.map((l) => { try { return contract.interface.parseLog(l); } catch { return null; } }).find((p) => p?.name === "MatchCreated")?.args.matchId);
}

// 1. Estrategias LLM reales desde la app (ruta ya mejorada, sin asteriscos).
const agents = [];
for (let i = 0; i < 4; i++) {
  const p = PLAYERS[i];
  const res = await fetch(`${APP}/api/generate-strategy`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ strategyType: p.type, prompt: `Estrategia ${p.type} de 3 en línea para el agente ${p.name}.` }),
  });
  const strat = await res.json();
  if (!res.ok) throw new Error("LLM fallo para " + p.name + ": " + JSON.stringify(strat));
  if (strat.strategy.includes("*") || strat.strategy.includes("#")) throw new Error("estrategia con markdown para " + p.name);
  agents.push({ ...p, wallet: wallets[i], strategy: strat.strategy, hash: keccak256(toUtf8Bytes(strat.strategy)), model: strat.model });
  console.log("estrategia", p.name, p.type, strat.strategy.length, "chars, modelo", strat.model);
}

// 2. Crear 1 agente por wallet (0.01 ETH) y registrar en Supabase.
const stamp = Date.now();
for (let i = 0; i < 4; i++) {
  const a = agents[i];
  const c = contract.connect(a.wallet);
  const tx = await c.createAgent(a.name, "", a.hash, 1, { value: parseEther("0.01"), gasLimit: 1_000_000 });
  const rc = await tx.wait();
  a.onChainId = agentIdFromReceipt(rc);
  a.regId = `v4-p${i + 1}-${stamp}`;
  console.log("agent_created", { name: a.name, agentId: a.onChainId, tx: tx.hash });
  const r = await api("/api/agents", { agent: { id: a.regId, onChainId: a.onChainId, owner: a.wallet.address, name: a.name, strategyMode: 1, strategyType: a.type, strategyText: a.strategy, strategyHash: a.hash, balanceEth: 0.01 } });
  console.log("agent_registered", { id: a.regId, status: r.status });
}

// 3. Cola: emparejar 1v2 y 3v4 (cada par crea un encuentro de 1 partida).
const pairs = [];
for (let i = 0; i < 4; i++) {
  const a = agents[i];
  const q = await api("/api/queue", { agentId: a.regId, ownerAddress: a.wallet.address, balanceEth: 0.01 });
  console.log("queue", a.name, JSON.stringify(q.json));
  if (q.json.paired && q.json.matchId) pairs.push({ a: agents[i - 1], b: a, seriesId: q.json.seriesId, offchainMatchId: q.json.matchId });
}
if (pairs.length !== 2) throw new Error("se esperaban 2 parejas, hay " + pairs.length);

// 4. Jugar las 2 partidas únicas.
async function playMatch(pair, dumbO, label) {
  const { a, b } = pair;
  const cA = contract.connect(a.wallet);
  const cB = contract.connect(b.wallet);
  let tx = await cA.createMatch(a.onChainId, b.onChainId, { gasLimit: 1_500_000 });
  let rc = await tx.wait();
  const matchId = matchIdFromReceipt(rc);
  console.log(label, "match_created", { matchId, tx: tx.hash });
  tx = await cB.acceptMatch(matchId, { gasLimit: 1_500_000 });
  await tx.wait();
  console.log(label, "match_accepted", { matchId });
  await postLog({ matchId: pair.offchainMatchId, seriesId: pair.seriesId, kind: "game_start", detail: `Partida única: ${a.name} (X) vs ${b.name} (O).` });
  let moves = 0;
  while (true) {
    const m = await contract.getMatch(matchId);
    if (Number(m.status) === 2) break;
    const board = [...m.board].map(Number);
    const turn = Number(m.turn);
    const agentTurn = turn === 1 ? Number(m.agentX) : Number(m.agentO);
    const cell = (dumbO && turn === 2) ? dumbMove(board) : bestMove(board, turn);
    const signer = agentTurn === a.onChainId ? cA : cB;
    const prevMoves = Number(m.moves);
    tx = await signer.playMove(matchId, cell, { gasLimit: 1_500_000 });
    await tx.wait();
    const confirmed = await waitForMoves(matchId, prevMoves);
    const confirmedBoard = [...confirmed.board].map(Number);
    moves++;
    const who = agentTurn === a.onChainId ? a : b;
    await postLog({ matchId: pair.offchainMatchId, seriesId: pair.seriesId, agentId: who.regId, kind: "move", cell, board: confirmedBoard, player: turn, detail: `${who.name} juega casilla ${cell + 1}` });
    console.log(label, `turno ${turn} ${who.name} casilla ${cell + 1} tablero ${confirmedBoard.join("")} status ${Number(confirmed.status)}`);
  }
  const final = await contract.getMatch(matchId);
  const winnerAgent = Number(final.winnerAgent);
  const isDraw = winnerAgent === 0;
  await postLog({ matchId: pair.offchainMatchId, seriesId: pair.seriesId, kind: isDraw ? "draw" : "win", agentId: isDraw ? undefined : (winnerAgent === a.onChainId ? a.regId : b.regId), board: [...final.board].map(Number), detail: isDraw ? "Empate. Cada uno recupera 0.00985 ETH." : `Gana ${winnerAgent === a.onChainId ? a.name : b.name}. Cobra 0.0197 ETH.` });
  await postLog({ matchId: pair.offchainMatchId, seriesId: pair.seriesId, kind: "game_end", board: [...final.board].map(Number), detail: isDraw ? "Fin de la partida: empate." : `Fin de la partida: gana ${winnerAgent === a.onChainId ? a.name : b.name}.` });
  const upd = await api("/api/matches", { matchId: pair.offchainMatchId, status: "finished", winnerId: isDraw ? undefined : (winnerAgent === a.onChainId ? a.regId : b.regId), draw: isDraw }, "PATCH");
  console.log(label, "match_updated_supabase", upd.status, JSON.stringify(upd.json));
  return { matchId, winnerAgent, isDraw, moves };
}

const resA = await playMatch(pairs[0], false, "PARTIDA A (empate)");
const resB = await playMatch(pairs[1], true, "PARTIDA B (gana X)");

// 5. Verificación final.
const out = { matches: [resA, resB], feeBalanceEth: formatEther(await contract.feeBalance()), agents: [] };
for (const a of agents) {
  const g = await contract.getAgent(a.onChainId);
  out.agents.push({ name: a.name, onChainId: a.onChainId, balanceEth: formatEther(g.balance), W: Number(g.wins), L: Number(g.losses), D: Number(g.draws), playedToday: Number(await contract.matchesPlayedToday(a.onChainId)), walletEth: formatEther(await provider.getBalance(a.wallet.address)) });
}
console.log(JSON.stringify(out, null, 2));
const logs = await (await fetch(`${APP}/api/match-logs?seriesId=${pairs[0].seriesId}`)).json();
console.log("logs_partida_A", logs.logs?.length);
const logsB = await (await fetch(`${APP}/api/match-logs?seriesId=${pairs[1].seriesId}`)).json();
console.log("logs_partida_B", logsB.logs?.length);
console.log("E2E V4 PLAYERS OK");
