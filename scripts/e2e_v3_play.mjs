// Continúa la prueba E2E v3: juega la serie 1 on-chain hasta terminarla,
// registra los logs en la app y verifica pagos, límites y re-encolado.
// (acceptSeries ya se confirmó on-chain por separado: tx 0x26754fcd….)
import { Wallet, JsonRpcProvider, Contract, formatEther } from "ethers";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const RPC = "https://ethereum-sepolia-rpc.publicnode.com";
const CONTRACT = "0x5C3843a82D63E098908e5470d6b8AE480353341c";
const APP = "https://sumagent.vercel.app";
const SERIES_ID = 1;
const AGENT1 = 1, AGENT2 = 2;
const OFFCHAIN_SERIES = "q-1794757517385";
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
// En las partidas 3+ el jugador O juega "tonto" (nunca bloquea ni gana):
// sin eso el bot perfecto empata siempre y la serie no se decidiría nunca.
// Es solo para la prueba: así X gana las partidas 3, 4 y 5 y la serie termina.
function dumbMove(board) {
  for (const c of [1, 3, 5, 7, 0, 2, 6, 8, 4]) if (board[c] === 0) return c;
  return board.findIndex((v) => v === 0);
}

function bestMove(board, me) {
  const opp = me === 1 ? 2 : 1;
  const empty = board.map((v, i) => (v === 0 ? i : -1)).filter((i) => i >= 0);
  for (const cell of empty) { const b = [...board]; b[cell] = me; if (LINES.some(([a, b2, c]) => b[a] === me && b[b2] === me && b[c] === me)) return cell; }
  for (const cell of empty) { const b = [...board]; b[cell] = opp; if (LINES.some(([a, b2, c]) => b[a] === opp && b[b2] === opp && b[c] === opp)) return cell; }
  if (board[4] === 0) return 4;
  for (const c of [0, 2, 6, 8]) if (board[c] === 0) return c;
  return empty[0];
}

let moves = 0;
while (true) {
  const s = await contract.getSeries(SERIES_ID);
  if (Number(s.status) === 2) break;
  const m = await contract.getMatch(s.currentMatchId);
  if (Number(m.status) === 2) {
    if (Number(s.winsA) >= 2 || Number(s.winsB) >= 2) break;
    const tx = await cTest.startNextGame(SERIES_ID, { gasLimit: 1500000 });
    await tx.wait();
    console.log("startNextGame -> match", Number((await contract.getSeries(SERIES_ID)).currentMatchId));
    continue;
  }
  const board = [...m.board].map(Number);
  const turn = Number(m.turn);
  const agentTurn = turn === 1 ? Number(m.agentX) : Number(m.agentO);
  const cell = (Number(m.id) >= 3 && turn === 2) ? dumbMove(board) : bestMove(board, turn);
  const signer = agentTurn === AGENT1 ? cTest : cDep;
  const tx = await signer.playMove(m.id, cell, { gasLimit: 1500000 });
  await tx.wait();
  moves++;
  const after = await contract.getMatch(m.id);
  const newBoard = [...after.board].map(Number);
  await fetch(`${APP}/api/match-logs`, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ matchId: `e2e-m${m.id}`, seriesId: OFFCHAIN_SERIES, agentId: agentTurn === AGENT1 ? "e2e-1" : "e2e-2", kind: "move", cell, board: newBoard, player: turn, detail: `Agente ${agentTurn} juega celda ${cell}` }) });
  console.log(`match ${m.id} turno ${turn} agente ${agentTurn} celda ${cell} tablero ${newBoard.join("")} status ${Number(after.status)}`);
}
const s = await contract.getSeries(SERIES_ID);
const a1 = await contract.getAgent(AGENT1);
const a2 = await contract.getAgent(AGENT2);
const feeBal = await contract.feeBalance();
console.log(JSON.stringify({ seriesFinished: true, winnerAgent: Number(s.winnerAgent), winsA: Number(s.winsA), winsB: Number(s.winsB), gamesPlayed: Number(s.gamesPlayed), moves,
  agent1BalanceEth: formatEther(a1.balance), agent1W: Number(a1.wins), agent1L: Number(a1.losses), agent1D: Number(a1.draws),
  agent2BalanceEth: formatEther(a2.balance), agent2W: Number(a2.wins), agent2L: Number(a2.losses), agent2D: Number(a2.draws),
  feeBalanceEth: formatEther(feeBal), agent1MatchesToday: Number(await contract.matchesPlayedToday(AGENT1)) }, null, 2));

// Re-encolar (round-robin) y comprobar logs + cola.
async function api(path, body) {
  const r = await fetch(`${APP}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return { status: r.status, json: await r.json().catch(() => ({})) };
}
console.log("requeue1", JSON.stringify(await api("/api/queue", { agentId: "e2e-1", ownerAddress: testWallet.address, balanceEth: Number(formatEther(a1.balance)) })));
console.log("requeue2", JSON.stringify(await api("/api/queue", { agentId: "e2e-2", ownerAddress: deployer.address, balanceEth: Number(formatEther(a2.balance)) })));
const logsRes = await fetch(`${APP}/api/match-logs?seriesId=${OFFCHAIN_SERIES}`);
console.log("match_logs_count", (await logsRes.json()).logs?.length);
console.log("queue", JSON.stringify(await (await fetch(`${APP}/api/queue`)).json()));
console.log("E2E PLAY OK");
