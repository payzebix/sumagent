// Auditoría on-chain SOLO LECTURA de Sumagent v9.
// Escanea todas las partidas (1..nextMatchId-1) y todos los agentes (1..~95).
// No envía ninguna transacción.
import { JsonRpcProvider, Contract, formatEther } from "ethers";
import { readFileSync } from "node:fs";

const V9 = "0xc60B4F633DFB7f3Ce7405c1279Bd3bC88F78f9f4";
const RPC = "https://ethereum-sepolia-rpc.publicnode.com";
const provider = new JsonRpcProvider(RPC);
const artifact = JSON.parse(readFileSync("out/SumAgentV9.sol/SumAgentV9.json", "utf8"));
const c = new Contract(V9, artifact.abi, provider);

const STATUS = ["Pending", "Active", "Escrowed", "Cancelled", "Settled"];
const now = Math.floor(Date.now() / 1000);
const R1N = "0x6e60ab8bf651f6278cc6ec6b029f5e4fdea605cd";
const R2 = "0x5741f166d1063cd8d9e1f27efc2d8ebb26b6ad76";
const R3 = "0x6d273278d2e97590737231dd1b39bdd2eee548b3";
const DEPLOYER = "0x1aa56eb5152cba0dfa3e8357f06b479835279036";

async function batchMap(ids, fn, size = 25) {
  const out = [];
  for (let i = 0; i < ids.length; i += size) {
    const chunk = ids.slice(i, i + size);
    const res = await Promise.all(chunk.map((id) => fn(id).catch((e) => ({ __err: id, msg: String(e.message).slice(0, 120) }))));
    out.push(...res);
  }
  return out;
}

async function main() {
  const nextMatchId = Number(await c.nextMatchId());
  const nextAgentId = Number(await c.nextAgentId());
  console.log("nextMatchId:", nextMatchId, "| nextAgentId:", nextAgentId, "| ahora UTC:", new Date(now * 1000).toISOString());

  // Parámetros del contrato
  const [minDep, stake, fee, maxDaily, maxAgents, moveTimeout, escrow, newGamesPaused, allowlist, auditor] = await Promise.all([
    c.MIN_CREATE_DEPOSIT(), c.MATCH_STAKE(), c.FEE_BPS(), c.MAX_DAILY_MATCHES(),
    c.MAX_AGENTS_PER_OWNER_PER_DAY(), c.MOVE_TIMEOUT(), c.ESCROW_DURATION(),
    c.newGamesPaused(), c.allowlistEnabled(), c.auditor(),
  ]);
  console.log("\n== PARÁMETROS ==");
  console.log("MIN_CREATE_DEPOSIT:", formatEther(minDep), "| MATCH_STAKE:", formatEther(stake), "| FEE_BPS:", fee.toString());
  console.log("MAX_DAILY_MATCHES:", maxDaily.toString(), "| MAX_AGENTS_PER_OWNER_PER_DAY:", maxAgents.toString());
  console.log("MOVE_TIMEOUT:", moveTimeout.toString(), "s | ESCROW_DURATION:", escrow.toString(), "s");
  console.log("newGamesPaused:", newGamesPaused, "| allowlist:", allowlist, "| auditor:", auditor, "| auditor==R1N:", auditor.toLowerCase() === R1N);

  // Escaneo de partidas
  console.log("\n== PARTIDAS 1.." + (nextMatchId - 1) + " ==");
  const matchIds = Array.from({ length: nextMatchId - 1 }, (_, i) => i + 1);
  const matches = await batchMap(matchIds, async (id) => {
    const m = await c.getMatch(id);
    return { id, status: Number(m.status), x: Number(m.agentX), o: Number(m.agentO), moves: Number(m.moves), turn: Number(m.turn), winner: Number(m.winnerAgent), lastMoveAt: Number(m.lastMoveAt), escrowDeadline: Number(m.escrowDeadline) };
  });
  const counts = {};
  for (const m of matches) counts[STATUS[m.status]] = (counts[STATUS[m.status]] || 0) + 1;
  console.log("Por estado:", JSON.stringify(counts));
  const errs = matches.filter((m) => m.__err);
  if (errs.length) console.log("Errores de lectura:", JSON.stringify(errs));

  const pendings = matches.filter((m) => m.status === 0);
  const actives = matches.filter((m) => m.status === 1);
  const escrowed = matches.filter((m) => m.status === 2);
  console.log("\n-- PENDING (" + pendings.length + ") --");
  for (const m of pendings) {
    const ageMin = m.lastMoveAt > 0 ? Math.round((now - m.lastMoveAt) / 60) : null;
    console.log(` #${m.id} X=v9-${m.x} O=v9-${m.o} moves=${m.moves} lastMoveAt=${m.lastMoveAt} (${ageMin === null ? "sin jugadas" : ageMin + " min"})`);
  }
  console.log("\n-- ACTIVE (" + actives.length + ") --");
  for (const m of actives) {
    const idleMin = m.lastMoveAt > 0 ? Math.round((now - m.lastMoveAt) / 60) : null;
    console.log(` #${m.id} X=v9-${m.x} O=v9-${m.o} moves=${m.moves} turn=${m.turn === 1 ? "X" : "O"} lastMove hace ${idleMin === null ? "?" : idleMin + " min"} (timeout 600s=${idleMin !== null && idleMin >= 10 ? "VENCIDO" : "ok"})`);
  }
  console.log("\n-- ESCROWED (" + escrowed.length + ") --");
  for (const m of escrowed) {
    const dlPassed = m.escrowDeadline > 0 && now > m.escrowDeadline;
    console.log(` #${m.id} X=v9-${m.x} O=v9-${m.o} moves=${m.moves} winner=${m.winner} escrowDeadline=${m.escrowDeadline} (${dlPassed ? "VENCIDO hace " + Math.round((now - m.escrowDeadline) / 60) + " min" : "vigente"})`);
  }

  // Escaneo de agentes
  console.log("\n== AGENTES v9 1.." + (nextAgentId - 1) + " ==");
  const agentIds = Array.from({ length: nextAgentId - 1 }, (_, i) => i + 1);
  const agents = await batchMap(agentIds, async (id) => {
    const [g, locked, op] = await Promise.all([c.getAgent(id), c.lockedStake(id), c.agentOperator(id)]);
    return {
      id, owner: g.owner, name: g.name, mode: Number(g.strategyMode), balance: Number(formatEther(g.balance)),
      wins: Number(g.wins), losses: Number(g.losses), draws: Number(g.draws),
      active: g.active, closed: g.closed, locked: Number(formatEther(locked)), operator: op,
    };
  });
  const aerrs = agents.filter((a) => a.__err);
  if (aerrs.length) console.log("Errores lectura agentes:", JSON.stringify(aerrs));

  // Agentes en partidas activas/pending (para cruzar lockedStake)
  const inMatch = new Map(); // agentId -> matchId
  for (const m of [...actives, ...pendings, ...escrowed]) {
    inMatch.set(m.x, m.id);
    inMatch.set(m.o, m.id);
  }

  console.log("\n-- lockedStake > 0 --");
  for (const a of agents.filter((a) => a.locked > 0)) {
    const mid = inMatch.get(a.id);
    console.log(` v9-${a.id} ${a.name} locked=${a.locked} ${mid ? "en partida #" + mid + " (" + STATUS[matches[mid - 1].status] + ")" : "SIN PARTIDA ACTIVA/PENDING/ESCROWED -> STAKE ATORADO"} closed=${a.closed} saldo=${a.balance}`);
  }
  console.log("\n-- operador 0x0000... --");
  for (const a of agents.filter((a) => a.operator === "0x0000000000000000000000000000000000000000")) {
    console.log(` v9-${a.id} ${a.name} modo=${a.mode === 1 ? "LLM" : "MCP"} closed=${a.closed} saldo=${a.balance} locked=${a.locked}`);
  }
  console.log("\n-- cerrados con saldo > 0 --");
  for (const a of agents.filter((a) => a.closed && a.balance > 0)) {
    console.log(` v9-${a.id} ${a.name} saldo=${a.balance} locked=${a.locked}`);
  }
  console.log("\n-- saldo < 0.01 (no pueden jugar) --");
  const lowBal = agents.filter((a) => !a.closed && a.balance < 0.01);
  console.log("Total:", lowBal.length);
  for (const a of lowBal) console.log(` v9-${a.id} ${a.name} saldo=${a.balance} W${a.wins}/L${a.losses} modo=${a.mode === 1 ? "LLM" : "MCP"}`);

  // Distribución de operadores
  console.log("\n-- DISTRIBUCIÓN OPERADORES (no cerrados) --");
  const opCount = {};
  const opAgents = {};
  for (const a of agents.filter((a) => !a.closed)) {
    const op = a.operator.toLowerCase();
    opCount[op] = (opCount[op] || 0) + 1;
    (opAgents[op] = opAgents[op] || []).push(a.id);
  }
  for (const [op, n] of Object.entries(opCount).sort((a, b) => b[1] - a[1])) {
    const label = op === R1N ? "R1N" : op === R2 ? "R2" : op === R3 ? "R3" : op === DEPLOYER ? "DEPLOYER" : op === "0x0000000000000000000000000000000000000000" ? "SIN OPERADOR" : "OTRO";
    console.log(` ${label} ${op} : ${n} agentes -> [${opAgents[op].join(",")}]`);
  }
  console.log("\n-- operadores NO R1N/R2/R3 ni deployer ni 0x0 (posibles MCP de sesión u huérfanos) --");
  for (const a of agents.filter((a) => {
    const op = a.operator.toLowerCase();
    return !a.closed && op !== R1N && op !== R2 && op !== R3 && op !== DEPLOYER && op !== "0x0000000000000000000000000000000000000000";
  })) {
    console.log(` v9-${a.id} ${a.name} modo=${a.mode === 1 ? "LLM" : "MCP"} operador=${a.operator} dueño=${a.owner} saldo=${a.balance}`);
  }
  console.log("\n-- operador = DEPLOYER --");
  for (const a of agents.filter((a) => a.operator.toLowerCase() === DEPLOYER)) {
    console.log(` v9-${a.id} ${a.name} modo=${a.mode === 1 ? "LLM" : "MCP"} dueño=${a.owner} closed=${a.closed} saldo=${a.balance}`);
  }

  // Resumen general de agentes
  const closedAgents = agents.filter((a) => a.closed);
  const totalLocked = agents.reduce((s, a) => s + a.locked, 0);
  const totalBal = agents.reduce((s, a) => s + a.balance, 0);
  console.log("\n== RESUMEN AGENTES ==");
  console.log("Total agentes:", agents.length, "| cerrados:", closedAgents.length, "| abiertos:", agents.length - closedAgents.length);
  console.log("Suma lockedStake:", totalLocked.toFixed(4), "ETH | Suma saldos:", totalBal.toFixed(4), "ETH");
  console.log("Cerrados:", closedAgents.map((a) => a.id).join(","));

  // Huérfanas: partidas Pending cuyos agentes están cerrados
  console.log("\n-- HUÉRFANAS: Pending con X u O cerrado --");
  const closedSet = new Set(closedAgents.map((a) => a.id));
  for (const m of pendings) {
    if (closedSet.has(m.x) || closedSet.has(m.o)) console.log(` #${m.id} X=v9-${m.x}${closedSet.has(m.x) ? " CERRADO" : ""} O=v9-${m.o}${closedSet.has(m.o) ? " CERRADO" : ""}`);
  }
  console.log("(fin)");
}

main().catch((e) => { console.error("ERR", e); process.exit(1); });
