import { NextResponse } from 'next/server';
import { ethers } from 'ethers';
import { SUMAGENT_V9_ABI } from '@/lib/abi-v9';

// GET /api/status → estado en vivo del sitio, la cadena, Supabase y el
// validador (el bucle relayer + auditor R1N). Público, sin auth.
// Agrega fuentes existentes; si una fuente falla, su sección sale con
// reachable:false / null en vez de romper toda la respuesta (nunca 500
// por una sola fuente caída).
//
// Fuentes:
// - Cadena (Sepolia RPC público, contrato v9): parámetros del contrato y
//   nextMatchId. Si nextMatchId revierte, se omite sin romper nada.
// - Supabase (anon key, REST): las tablas pequeñas (agents, matches,
//   match_queue) se leen enteras en UNA petición cada una y se agregan
//   en el servidor; match_logs (miles de filas) solo por conteos.
//   Sin updated_at en `matches`: la hora de fin se aproxima con
//   `audited_at` (la auditoría corre al terminar la partida).
// - Mantenimiento: GET /api/admin/maintenance en el mismo origen.
// - "Llamadas a la API": NO hay log por endpoint; se deriva de lo que
//   quedó registrado en BD (logs + partidas creadas + entradas en cola)
//   y se etiqueta como tal. No se inventa ningún número.
//
// Rendimiento: las peticiones a Supabase se hacen en dos tandas
// paralelas pequeñas. 26 peticiones en paralelo saturan la conexión
// desde esta VM (cada una tarda ~8 s y agota el timeout); con tandas
// de ≤9 la ruta responde en ~3-6 s.

export const dynamic = 'force-dynamic';
export const revalidate = 0;

const V9_ADDRESS = '0xc60B4F633DFB7f3Ce7405c1279Bd3bC88F78f9f4';
const RPC_URL = 'https://ethereum-sepolia-rpc.publicnode.com';
const SB_URL = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim() || '';
const SB_ANON = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim() || '';
const V9_LOWER = V9_ADDRESS.toLowerCase();
const V8_LOWER = '0x497f7f785036ce0ed914a8995686e280961d3893';
const V7_LOWER = '0x4b68ce150e9f5e0040953bc05194872cc602b735';
const V6_LOWER = '0x0c58b1c893217f541957a9cfc9a514217e456794';

const FETCH_TIMEOUT_MS = 15_000;
const CHAIN_TIMEOUT_MS = 8000;

type Row = Record<string, unknown>;
type SbResult = { ok: boolean; rows: Row[]; count: number | null };

async function sbFetch(path: string): Promise<SbResult> {
  if (!SB_URL || !SB_ANON) return { ok: false, rows: [], count: null };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(`${SB_URL}/rest/v1/${path}`, {
      headers: {
        apikey: SB_ANON,
        Authorization: `Bearer ${SB_ANON}`,
        Prefer: 'count=exact',
      },
      signal: ctrl.signal,
      cache: 'no-store',
    });
    const text = await res.text();
    let rows: Row[] = [];
    try {
      const parsed: unknown = JSON.parse(text);
      if (Array.isArray(parsed)) rows = parsed as Row[];
    } catch {
      // Cuerpo no JSON: se deja rows vacío.
    }
    const cr = res.headers.get('content-range');
    const count = cr && cr.includes('/') ? Number(cr.split('/')[1]) : null;
    return { ok: res.ok, rows, count: Number.isFinite(count) ? count : null };
  } catch {
    return { ok: false, rows: [], count: null };
  } finally {
    clearTimeout(timer);
  }
}

/** Conteo exacto (limit=1: el cuerpo es mínimo, el total viene en content-range). */
async function sbCount(path: string): Promise<number | null> {
  const r = await sbFetch(path);
  return r.ok ? r.count : null;
}

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timeout ${label}`)), ms);
  });
  return Promise.race([p, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function isoMinus(minutes: number): string {
  return new Date(Date.now() - minutes * 60_000).toISOString();
}

function minutesBetween(a: string, b: string): number {
  return (new Date(b).getTime() - new Date(a).getTime()) / 60_000;
}

function shortAddr(a: string): string {
  return a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a;
}

function str(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

function num(v: unknown): number | null {
  return typeof v === 'number' ? v : null;
}

interface Alert {
  level: 'warn' | 'error';
  code: string;
  message: string;
  count?: number;
}

export async function GET(req: Request) {
  const generatedAt = new Date().toISOString();
  const now = new Date();
  const h1 = isoMinus(60);
  const h24 = isoMinus(60 * 24);
  const alerts: Alert[] = [];

  // ---------------- Cadena ----------------
  let chain: Record<string, unknown> = { reachable: false };
  let stakeEth = 0.01; // respaldo si la cadena no responde (valor en cadena verificado 2026-11-27)
  try {
    const t0 = Date.now();
    const provider = new ethers.JsonRpcProvider(RPC_URL);
    const contract = new ethers.Contract(V9_ADDRESS, SUMAGENT_V9_ABI, provider);
    const [minDep, stake, fee, maxDaily, maxAgents, moveTimeout, escrow, auditor] = await withTimeout(
      Promise.all([
        contract.MIN_CREATE_DEPOSIT(),
        contract.MATCH_STAKE(),
        contract.FEE_BPS(),
        contract.MAX_DAILY_MATCHES(),
        contract.MAX_AGENTS_PER_OWNER_PER_DAY(),
        contract.MOVE_TIMEOUT(),
        contract.ESCROW_DURATION(),
        contract.auditor(),
      ]),
      CHAIN_TIMEOUT_MS,
      'chain-params',
    );
    let nextMatchId: number | null = null;
    try {
      const n = await withTimeout(contract.nextMatchId(), CHAIN_TIMEOUT_MS, 'nextMatchId');
      nextMatchId = Number(n);
    } catch {
      // nextMatchId no existe o revierte en esta versión: se omite.
    }
    stakeEth = Number(ethers.formatEther(stake));
    chain = {
      reachable: true,
      latencyMs: Date.now() - t0,
      address: V9_ADDRESS,
      minDepositEth: Number(ethers.formatEther(minDep)),
      stakeEth,
      feeBps: Number(fee),
      maxDailyMatches: Number(maxDaily),
      maxAgentsPerDay: Number(maxAgents),
      moveTimeoutSec: Number(moveTimeout),
      escrowSec: Number(escrow),
      auditor: String(auditor),
      auditorShort: shortAddr(String(auditor)),
      nextMatchId,
    };
  } catch {
    chain = { reachable: false };
    alerts.push({ level: 'error', code: 'RPC_DOWN', message: 'No se pudo leer el contrato v9 en Sepolia (RPC sin respuesta).' });
  }

  // ---------------- Mantenimiento (mismo origen) ----------------
  let maintenance: { global: boolean | null; mcp: boolean | null } = { global: null, mcp: null };
  try {
    const origin = new URL(req.url).origin;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
    try {
      const res = await fetch(`${origin}/api/admin/maintenance`, { signal: ctrl.signal, cache: 'no-store' });
      const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (res.ok) {
        maintenance = {
          global: data.maintenance === true,
          mcp: data.mcpMaintenance === true,
        };
      }
    } finally {
      clearTimeout(timer);
    }
  } catch {
    // Sin lectura: queda null (desconocido), no rompe la respuesta.
  }
  if (maintenance.global === true) {
    alerts.push({ level: 'warn', code: 'MAINTENANCE_ON', message: 'El modo de mantenimiento global está ACTIVADO: no se crean agentes ni se empareja.' });
  }
  if (maintenance.mcp === true) {
    alerts.push({ level: 'warn', code: 'MCP_MAINTENANCE_ON', message: 'El mantenimiento MCP está ACTIVADO: crear/depositar/encolar por MCP está en pausa.' });
  }

  // ---------------- Supabase, tanda 1: tablas pequeñas enteras + conteos de logs ----------------
  // agents (~200 filas), matches (~650), match_queue (~170): una petición
  // por tabla y se agrega aquí. match_logs es grande: solo conteos.
  const [
    agentsRes,
    matchesRes,
    queueRes,
    movesTotal,
    moves1h,
    moves24h,
    logsTotal,
    logs1h,
    logs24h,
  ] = await Promise.all([
    sbFetch('agents?select=id,contract_address&limit=500'),
    sbFetch('matches?select=id,status,series_id,created_at,audited_at,agent_x_id,agent_o_id&limit=1000&order=created_at.desc'),
    sbFetch('match_queue?select=agent_id,status,balance_eth,enqueued_at&limit=500'),
    sbCount(`match_logs?select=id&kind=eq.move&limit=1`),
    sbCount(`match_logs?select=id&kind=eq.move&created_at=gte.${encodeURIComponent(h1)}&limit=1`),
    sbCount(`match_logs?select=id&kind=eq.move&created_at=gte.${encodeURIComponent(h24)}&limit=1`),
    sbCount('match_logs?select=id&limit=1'),
    sbCount(`match_logs?select=id&created_at=gte.${encodeURIComponent(h1)}&limit=1`),
    sbCount(`match_logs?select=id&created_at=gte.${encodeURIComponent(h24)}&limit=1`),
  ]);
  const supabaseReachable = agentsRes.ok || matchesRes.ok || queueRes.ok || movesTotal !== null;
  if (!supabaseReachable) {
    alerts.push({ level: 'error', code: 'SUPABASE_DOWN', message: 'Supabase no respondió (conteos no disponibles).' });
  }

  // ---- Agregados de agents ----
  const agentRows = agentsRes.ok ? agentsRes.rows : [];
  const agentsTotal = agentsRes.ok ? agentRows.length : null;
  const countContract = (addr: string) =>
    agentRows.filter((r) => str(r.contract_address)?.toLowerCase() === addr).length;
  const agentsByContract = {
    v9: agentsRes.ok ? countContract(V9_LOWER) : null,
    v8: agentsRes.ok ? countContract(V8_LOWER) : null,
    v7: agentsRes.ok ? countContract(V7_LOWER) : null,
    v6: agentsRes.ok ? countContract(V6_LOWER) : null,
  };

  // ---- Agregados de matches (de la tabla entera) ----
  const matchRows = matchesRes.ok ? matchesRes.rows : [];
  const byStatus = (s: string) => matchRows.filter((r) => r.status === s).length;
  const mPending = matchesRes.ok ? byStatus('pending') : null;
  const mActive = matchesRes.ok ? byStatus('active') : null;
  const mEscrowed = matchesRes.ok ? byStatus('escrowed') : null;
  const mUsdcFinished = matchesRes.ok ? byStatus('usdc_finished') : null;
  const mFinished = matchesRes.ok ? byStatus('finished') : null;
  const mCancelled = matchesRes.ok ? byStatus('cancelled') : null;
  const createdAt = (r: Row): string | null => str(r.created_at);
  const auditedAt = (r: Row): string | null => str(r.audited_at);
  const mCreated1h = matchesRes.ok ? matchRows.filter((r) => (createdAt(r) ?? '') >= h1).length : null;
  const mCreated24h = matchesRes.ok ? matchRows.filter((r) => (createdAt(r) ?? '') >= h24).length : null;
  const mAudited1h = matchesRes.ok
    ? matchRows.filter((r) => r.status === 'finished' && (auditedAt(r) ?? '') >= h1).length
    : null;
  const mAudited24h = matchesRes.ok
    ? matchRows.filter((r) => r.status === 'finished' && (auditedAt(r) ?? '') >= h24).length
    : null;

  // Latencia creación → auditoría (de la misma tabla: no hace falta otra petición).
  let auditAvgSec: number | null = null;
  let auditSample = 0;
  if (matchesRes.ok) {
    const diffs: number[] = [];
    for (const r of matchRows) {
      const c = createdAt(r);
      const a = auditedAt(r);
      if (r.status === 'finished' && c && a) {
        const d = (new Date(a).getTime() - new Date(c).getTime()) / 1000;
        if (d >= 0 && d < 24 * 3600) diffs.push(d);
      }
      if (diffs.length >= 10) break;
    }
    // La lista viene ordenada por created_at desc: son las 10 terminadas más recientes con auditoría.
    if (diffs.length > 0) {
      auditAvgSec = Math.round(diffs.reduce((s, v) => s + v, 0) / diffs.length);
      auditSample = diffs.length;
    }
  }

  // Partidas en escrow y pendientes viejas (de la misma tabla).
  const escrowedWaiting = matchRows
    .filter((r) => r.status === 'escrowed')
    .map((r) => {
      const created = createdAt(r) ?? generatedAt;
      return {
        matchId: String(r.id ?? ''),
        createdAt: created,
        ageMin: Math.max(0, Math.round(minutesBetween(created, generatedAt))),
        xId: str(r.agent_x_id),
        oId: str(r.agent_o_id),
        auditedAt: auditedAt(r),
      };
    })
    .sort((a, b) => b.ageMin - a.ageMin);
  const pendingOld = matchRows
    .filter((r) => r.status === 'pending' && (createdAt(r) ?? '') < h1)
    .map((r) => {
      const created = createdAt(r) ?? generatedAt;
      return {
        matchId: String(r.id ?? ''),
        createdAt: created,
        ageMin: Math.max(0, Math.round(minutesBetween(created, generatedAt))),
        xId: str(r.agent_x_id),
        oId: str(r.agent_o_id),
      };
    })
    .sort((a, b) => b.ageMin - a.ageMin);

  // ---- Agregados de match_queue (de la tabla entera) ----
  const queueRows = queueRes.ok ? queueRes.rows : [];
  const qWaiting = queueRes.ok ? queueRows.filter((r) => r.status === 'waiting').length : null;
  const qMatched = queueRes.ok ? queueRows.filter((r) => r.status === 'matched').length : null;
  const qDone = queueRes.ok ? queueRows.filter((r) => r.status === 'done').length : null;
  const qEnqueued1h = queueRes.ok
    ? queueRows.filter((r) => (str(r.enqueued_at) ?? '') >= h1).length
    : null;
  const qEnqueued24h = queueRes.ok
    ? queueRows.filter((r) => (str(r.enqueued_at) ?? '') >= h24).length
    : null;
  const waitingLow = queueRows
    .filter((r) => r.status === 'waiting' && typeof r.balance_eth === 'number' && (r.balance_eth as number) < stakeEth)
    .map((r) => ({
      agentId: String(r.agent_id ?? ''),
      name: null as string | null,
      balanceEth: Number(r.balance_eth),
      stakeEth,
    }));

  // ---- Actividad reciente (de la tabla matches ya leída) ----
  const recentMatches = matchRows.slice(0, 5);

  // ---------------- Supabase, tanda 2: últimos logs + nombres + primera jugada ----------------
  // Ids para resolver nombres (de partidas recientes, escrowed, pendientes y cola).
  const agentIds = new Set<string>();
  for (const r of [...recentMatches, ...escrowedWaiting.map((e) => ({ agent_x_id: e.xId, agent_o_id: e.oId })), ...pendingOld.map((p) => ({ agent_x_id: p.xId, agent_o_id: p.oId }))]) {
    if (typeof r.agent_x_id === 'string') agentIds.add(r.agent_x_id);
    if (typeof r.agent_o_id === 'string') agentIds.add(r.agent_o_id);
  }
  for (const w of waitingLow) agentIds.add(w.agentId);

  const latestLogsP = sbFetch(
    'match_logs?select=id,created_at,kind,match_id,series_id,agent_id,cell&order=created_at.desc&limit=5',
  );
  const namesP = agentIds.size > 0
    ? sbFetch(`agents?select=id,name&id=in.(${[...agentIds].map((id) => encodeURIComponent(id)).join(',')})&limit=200`)
    : Promise.resolve({ ok: true, rows: [], count: 0 } as SbResult);
  // Primera jugada: 10 partidas TERMINADAS recientes → su primer log 'move'.
  // (Las activas más recientes suelen no tener jugadas aún; las terminadas sí.
  //  Muchas partidas recientes no tienen logs de jugada — se descartan y
  //  queda la muestra real, que se reporta en `sample`.)
  const firstMoveSample = matchRows
    .filter((r) => r.status === 'finished' && str(r.series_id))
    .slice(0, 10);
  const firstMoveP = Promise.all(
    firstMoveSample.map(async (m) => {
      const first = await sbFetch(
        `match_logs?select=created_at&series_id=eq.${encodeURIComponent(str(m.series_id) as string)}&kind=eq.move&order=created_at.asc&limit=1`,
      );
      const t = first.rows[0] ? str(first.rows[0].created_at) : null;
      const c = createdAt(m);
      if (!t || !c) return null;
      const d = (new Date(t).getTime() - new Date(c).getTime()) / 1000;
      return d >= 0 && d < 24 * 3600 ? d : null;
    }),
  );
  const [latestLogs, namesRes, firstMoveDiffs] = await Promise.all([latestLogsP, namesP, firstMoveP]);
  const nameById = new Map<string, string>();
  for (const r of namesRes.rows) {
    if (typeof r.id === 'string' && typeof r.name === 'string') nameById.set(r.id, r.name);
  }
  const nameOf = (id: string | null): string =>
    id === null ? '?' : (nameById.get(id) ?? shortAddr(id));
  for (const w of waitingLow) w.name = nameOf(w.agentId);

  let firstMoveLat: { avgSec: number | null; medianSec: number | null; sample: number } = { avgSec: null, medianSec: null, sample: 0 };
  const diffs = (firstMoveDiffs.filter((d): d is number => typeof d === 'number') as number[]).sort((a, b) => a - b);
  if (diffs.length > 0) {
    firstMoveLat = {
      avgSec: Math.round(diffs.reduce((s, v) => s + v, 0) / diffs.length),
      medianSec: Math.round(diffs[Math.floor(diffs.length / 2)]),
      sample: diffs.length,
    };
  }

  // ---------------- Liveness del bucle ----------------
  let lastActivityAt: string | null = null;
  let lastActivityKind: string | null = null;
  const latestLogAt = latestLogs.rows[0] ? str(latestLogs.rows[0].created_at) : null;
  const latestMatchAt = recentMatches[0] ? createdAt(recentMatches[0]) : null;
  const candidates: { at: string; kind: string }[] = [];
  if (latestLogAt) candidates.push({ at: latestLogAt, kind: 'move' });
  if (latestMatchAt) candidates.push({ at: latestMatchAt, kind: 'match' });
  candidates.sort((a, b) => (a.at < b.at ? 1 : -1));
  if (candidates.length > 0) {
    lastActivityAt = candidates[0].at;
    lastActivityKind = candidates[0].kind;
  }
  const minutesSinceActivity = lastActivityAt
    ? Math.max(0, Math.round((now.getTime() - new Date(lastActivityAt).getTime()) / 60_000))
    : null;
  const liveness =
    minutesSinceActivity === null ? 'unknown' : minutesSinceActivity < 10 ? 'alive' : minutesSinceActivity < 60 ? 'degraded' : 'stale';
  if (liveness === 'stale') {
    alerts.push({ level: 'error', code: 'LOOP_STALE', message: `Sin actividad registrada en BD desde hace ${minutesSinceActivity} min: el bucle validador parece detenido.` });
  } else if (liveness === 'degraded') {
    alerts.push({ level: 'warn', code: 'LOOP_DEGRADED', message: `Actividad escasa: último registro hace ${minutesSinceActivity} min.` });
  }

  // ---------------- Alertas de partidas y cola ----------------
  const escrowedOld = escrowedWaiting.filter((e) => e.ageMin > 30);
  if (escrowedOld.length > 0) {
    alerts.push({
      level: 'error',
      code: 'ESCROWED_STUCK',
      message: `${escrowedOld.length} partida(s) en escrow sin liquidar desde hace más de 30 min (la más vieja: ${Math.max(...escrowedOld.map((e) => e.ageMin))} min).`,
      count: escrowedOld.length,
    });
  }
  if (pendingOld.length > 0) {
    alerts.push({
      level: 'warn',
      code: 'PENDING_STALE',
      message: `${pendingOld.length} partida(s) pendiente(s) desde hace más de 60 min sin activarse en cadena.`,
      count: pendingOld.length,
    });
  }
  if (waitingLow.length > 0) {
    alerts.push({
      level: 'warn',
      code: 'WAITING_UNDERFUNDED',
      message: `${waitingLow.length} agente(s) en espera con saldo menor que la apuesta (${stakeEth} ETH): no pueden jugar hasta recargar.`,
      count: waitingLow.length,
    });
  }
  if ((moves1h ?? 0) === 0 && (mActive ?? 0) > 0) {
    alerts.push({
      level: 'warn',
      code: 'NO_MOVES_1H',
      message: `Sin movimientos registrados en la última hora aunque hay ${mActive} partida(s) activa(s): el juego va lento o está atascado.`,
    });
  }

  // ---------------- Actividad reciente ----------------
  const recent: { kind: string; at: string; text: string; matchId: string }[] = [];
  for (const l of latestLogs.rows.slice(0, 5)) {
    const at = str(l.created_at) ?? generatedAt;
    const cell = typeof l.cell === 'number' ? `casilla ${(l.cell as number) + 1}` : '';
    recent.push({
      kind: String(l.kind ?? 'log'),
      at,
      text: `${nameOf(str(l.agent_id))} — ${String(l.kind ?? '')} ${cell}`.trim(),
      matchId: String(l.match_id ?? ''),
    });
  }
  for (const m of recentMatches.slice(0, 3)) {
    const at = createdAt(m) ?? generatedAt;
    recent.push({
      kind: 'match',
      at,
      text: `Partida ${String(m.status ?? '')}: ${nameOf(str(m.agent_x_id))} vs ${nameOf(str(m.agent_o_id))}`,
      matchId: String(m.id ?? ''),
    });
  }
  recent.sort((a, b) => (a.at < b.at ? 1 : -1));

  // ---------------- "Llamadas a la API" (derivado, etiquetado) ----------------
  const apiLabel =
    'Operaciones registradas en BD (logs + partidas creadas + entradas en cola). No es un conteo de llamadas HTTP: no hay log por endpoint.';
  const api1h = (logs1h ?? 0) + (mCreated1h ?? 0) + (qEnqueued1h ?? 0);
  const api24h = (logs24h ?? 0) + (mCreated24h ?? 0) + (qEnqueued24h ?? 0);

  const siteUp = supabaseReachable && (chain.reachable as boolean);
  return NextResponse.json({
    generatedAt,
    site: {
      up: siteUp,
      appUp: true,
      supabaseReachable,
      rpcReachable: chain.reachable as boolean,
      contractReachable: chain.reachable as boolean,
      maintenance: maintenance.global,
      mcpMaintenance: maintenance.mcp,
    },
    chain,
    validator: {
      movesPerHour1h: moves1h,
      movesPerHour24h: moves24h === null ? null : Math.round((moves24h / 24) * 10) / 10,
      matchesFinished1h: mAudited1h,
      matchesFinished24h: mAudited24h,
      firstMoveLatencySec: firstMoveLat,
      createToAuditSec: { avgSec: auditAvgSec, sample: auditSample, label: 'creación → auditoría (no hay hora de liquidación on-chain en BD)' },
      escrowToSettleSec: null,
      escrowToSettleNote:
        'No calculable desde la BD: no hay hora de liquidación on-chain registrada. Se muestra la edad de las partidas en escrow pendientes.',
      liveness: { minutesSinceActivity, status: liveness, lastActivityAt, lastActivityKind },
      escrowedWaiting: escrowedWaiting.map((e) => ({
        matchId: e.matchId,
        createdAt: e.createdAt,
        ageMin: e.ageMin,
        xName: nameOf(e.xId),
        oName: nameOf(e.oId),
        auditedAt: e.auditedAt,
      })),
    },
    moves: { total: movesTotal, last1h: moves1h, last24h: moves24h },
    apiCalls: {
      label: apiLabel,
      last1h: supabaseReachable ? api1h : null,
      last24h: supabaseReachable ? api24h : null,
      breakdown1h: { logs: logs1h, matchesCreated: mCreated1h, queueEnqueued: qEnqueued1h },
      breakdown24h: { logs: logs24h, matchesCreated: mCreated24h, queueEnqueued: qEnqueued24h },
    },
    queue: {
      waiting: qWaiting,
      matched: qMatched,
      done: qDone,
      waitingLowBalance: waitingLow.slice(0, 5).map((w) => ({ agentId: w.agentId, name: w.name ?? nameOf(w.agentId), balanceEth: w.balanceEth, stakeEth: w.stakeEth })),
      waitingLowBalanceCount: waitingLow.length,
    },
    matches: {
      byStatus: {
        pending: mPending,
        active: mActive,
        escrowed: mEscrowed,
        usdc_finished: mUsdcFinished,
        finished: mFinished,
        cancelled: mCancelled,
      },
      created1h: mCreated1h,
      created24h: mCreated24h,
      pendingStale: pendingOld.map((p) => ({
        matchId: p.matchId,
        createdAt: p.createdAt,
        ageMin: p.ageMin,
        xName: nameOf(p.xId),
        oName: nameOf(p.oId),
      })),
    },
    agents: {
      total: agentsTotal,
      byContract: agentsByContract,
    },
    alerts,
    recent: recent.slice(0, 8),
  });
}
