'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { Badge } from '@/components/ui/Badge';
import { Card } from '@/components/ui/Card';
import { EmptyState } from '@/components/ui/EmptyState';
import { Notice } from '@/components/ui/Notice';
import { Skeleton } from '@/components/ui/Skeleton';
import { Stat } from '@/components/ui/Stat';

// Página de estado del sistema: velocidad del validador, movimientos,
// llamadas a la API (derivadas de BD, etiquetadas), cola, contrato y
// alertas. Sondea /api/status cada 30 s. Textos en español (fijos, sin
// i18n): es una página de operación, no de usuario final.

interface AlertItem {
  level: 'warn' | 'error';
  code: string;
  message: string;
  count?: number;
}

interface StatusData {
  generatedAt: string;
  site: {
    up: boolean;
    appUp: boolean;
    supabaseReachable: boolean;
    rpcReachable: boolean;
    contractReachable: boolean;
    maintenance: boolean | null;
    mcpMaintenance: boolean | null;
  };
  chain: {
    reachable: boolean;
    latencyMs?: number;
    address?: string;
    minDepositEth?: number;
    stakeEth?: number;
    feeBps?: number;
    maxDailyMatches?: number;
    maxAgentsPerDay?: number;
    moveTimeoutSec?: number;
    escrowSec?: number;
    auditor?: string;
    auditorShort?: string;
    nextMatchId?: number | null;
  };
  validator: {
    movesPerHour1h: number | null;
    movesPerHour24h: number | null;
    matchesFinished1h: number | null;
    matchesFinished24h: number | null;
    firstMoveLatencySec: { avgSec: number | null; medianSec: number | null; sample: number };
    createToAuditSec: { avgSec: number | null; sample: number; label?: string };
    escrowToSettleSec: number | null;
    escrowToSettleNote?: string;
    liveness: { minutesSinceActivity: number | null; status: string; lastActivityAt: string | null; lastActivityKind: string | null };
    escrowedWaiting: { matchId: string; createdAt: string; ageMin: number; xName: string; oName: string; auditedAt: string | null }[];
  };
  moves: { total: number | null; last1h: number | null; last24h: number | null };
  apiCalls: {
    label: string;
    last1h: number | null;
    last24h: number | null;
    breakdown1h: { logs: number | null; matchesCreated: number | null; queueEnqueued: number | null };
    breakdown24h: { logs: number | null; matchesCreated: number | null; queueEnqueued: number | null };
  };
  queue: {
    waiting: number | null;
    matched: number | null;
    done: number | null;
    waitingLowBalance: { agentId: string; name: string; balanceEth: number; stakeEth: number }[];
    waitingLowBalanceCount: number;
  };
  matches: {
    byStatus: { pending: number | null; active: number | null; escrowed: number | null; usdc_finished: number | null; finished: number | null; cancelled: number | null };
    created1h: number | null;
    created24h: number | null;
    pendingStale: { matchId: string; createdAt: string; ageMin: number; xName: string; oName: string }[];
  };
  agents: { total: number | null; byContract: { v9: number | null; v8: number | null; v7: number | null; v6: number | null } };
  alerts: AlertItem[];
  recent: { kind: string; at: string; text: string; matchId: string }[];
}

function fmtNum(v: number | null | undefined): string {
  return typeof v === 'number' ? v.toLocaleString('es-VE') : '—';
}

function fmtLatency(sec: number | null | undefined): string {
  if (typeof sec !== 'number') return '—';
  if (sec < 60) return `${sec} s`;
  if (sec < 3600) return `${Math.round(sec / 60)} min`;
  return `${(sec / 3600).toFixed(1)} h`;
}

function fmtAgo(iso: string | null | undefined): string {
  if (!iso) return '—';
  const mins = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60_000));
  if (mins < 1) return 'ahora mismo';
  if (mins < 60) return `hace ${mins} min`;
  const h = Math.floor(mins / 60);
  if (h < 24) return `hace ${h} h ${mins % 60} min`;
  return `hace ${Math.floor(h / 24)} d`;
}

function fmtTime(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleTimeString('es-VE', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function StatusDot({ ok, unknown }: { ok: boolean; unknown?: boolean }) {
  if (unknown) return <span className="inline-block h-2.5 w-2.5 rounded-full bg-muted" />;
  return (
    <span className={`inline-block h-2.5 w-2.5 rounded-full ${ok ? 'bg-accent animate-pulse-dot' : 'bg-danger'}`} />
  );
}

export default function StatusPage() {
  const [data, setData] = useState<StatusData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [lastOk, setLastOk] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/status', { cache: 'no-store' });
      const json = (await res.json().catch(() => null)) as StatusData | null;
      if (!res.ok || !json) throw new Error(`HTTP ${res.status}`);
      setData(json);
      setError(null);
      setLastOk(new Date().toISOString());
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Error al cargar el estado.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
    const id = setInterval(load, 30_000);
    return () => clearInterval(id);
  }, [load]);

  if (loading && !data) {
    return (
      <div className="space-y-6 animate-fade-up">
        <h1 className="font-display text-3xl font-bold tracking-tight sm:text-4xl">Estado del sistema</h1>
        <Card>
          <Skeleton className="h-6 w-2/3" />
          <Skeleton lines={3} className="mt-3" />
        </Card>
        <Card>
          <Skeleton lines={4} />
        </Card>
      </div>
    );
  }

  const live = data?.validator.liveness;
  const liveTone: 'active' | 'pending' | 'finished' =
    live?.status === 'alive' ? 'active' : live?.status === 'degraded' ? 'pending' : 'finished';
  const liveLabel =
    live?.status === 'alive'
      ? 'En vivo'
      : live?.status === 'degraded'
        ? 'Degradado'
        : live?.status === 'stale'
          ? 'Detenido'
          : 'Desconocido';

  return (
    <div className="space-y-6 animate-fade-up">
      <section>
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="font-display text-3xl font-bold tracking-tight sm:text-4xl">Estado del sistema</h1>
          {data && (
            <Badge tone={data.site.up ? 'active' : 'pending'}>
              {data.site.up ? 'Operativo' : 'Con problemas'}
            </Badge>
          )}
          {data && <Badge tone={liveTone}>{liveLabel}</Badge>}
        </div>
        <p className="mt-2 max-w-2xl text-sm leading-relaxed text-text2">
          Velocidad del validador, movimientos, llamadas a la API, cola y contrato — todo en vivo, actualizado cada 30 s.
        </p>
        <p className="mt-1 font-mono text-xs text-muted">
          Generado: {data ? fmtTime(data.generatedAt) : '—'}
          {lastOk ? ` · última lectura correcta: ${fmtTime(lastOk)}` : ''}
        </p>
      </section>

      {error && (
        <Notice kind="error">
          No se pudo actualizar el estado ({error}). Se muestra la última lectura disponible.
        </Notice>
      )}

      {data && data.alerts.length > 0 && (
        <Card className="border-amber/40">
          <h2 className="font-display text-xl font-bold tracking-tight">Alertas ({data.alerts.length})</h2>
          <ul className="mt-3 space-y-2">
            {data.alerts.map((a) => (
              <li
                key={a.code}
                className={`rounded-xl border px-3 py-2 text-sm ${
                  a.level === 'error' ? 'border-danger/40 bg-dangerSoft text-danger' : 'border-amber/40 bg-amberSoft text-amber'
                }`}
              >
                <span className="font-mono text-xs font-semibold">{a.code}</span> — {a.message}
              </li>
            ))}
          </ul>
        </Card>
      )}

      {/* Estado del sitio */}
      <Card>
        <h2 className="font-display text-xl font-bold tracking-tight">Estado del sitio</h2>
        <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {[
            { label: 'Aplicación (esta página)', ok: data?.site.appUp ?? false },
            { label: 'Supabase (base de datos)', ok: data?.site.supabaseReachable ?? false },
            { label: 'RPC Sepolia', ok: data?.site.rpcReachable ?? false },
            { label: 'Contrato v9', ok: data?.site.contractReachable ?? false },
          ].map((s) => (
            <div key={s.label} className="flex items-center gap-2.5 rounded-xl border border-line bg-elevated px-3 py-2.5 text-sm">
              <StatusDot ok={s.ok} />
              <span className="font-medium">{s.label}</span>
              <span className={`ml-auto font-mono text-xs ${s.ok ? 'text-accent' : 'text-danger'}`}>
                {s.ok ? 'OK' : 'CAÍDO'}
              </span>
            </div>
          ))}
          <div className="flex items-center gap-2.5 rounded-xl border border-line bg-elevated px-3 py-2.5 text-sm">
            <StatusDot ok={data?.site.maintenance !== true} unknown={data?.site.maintenance === null} />
            <span className="font-medium">Mantenimiento global</span>
            <span className="ml-auto font-mono text-xs text-text2">
              {data?.site.maintenance == null ? 'desconocido' : data.site.maintenance ? 'ACTIVADO' : 'apagado'}
            </span>
          </div>
          <div className="flex items-center gap-2.5 rounded-xl border border-line bg-elevated px-3 py-2.5 text-sm">
            <StatusDot ok={data?.site.mcpMaintenance !== true} unknown={data?.site.mcpMaintenance === null} />
            <span className="font-medium">Mantenimiento MCP</span>
            <span className="ml-auto font-mono text-xs text-text2">
              {data?.site.mcpMaintenance == null ? 'desconocido' : data.site.mcpMaintenance ? 'ACTIVADO' : 'apagado'}
            </span>
          </div>
        </div>
        {data?.chain.reachable && typeof data.chain.latencyMs === 'number' && (
          <p className="mt-3 font-mono text-xs text-muted">Latencia RPC: {data.chain.latencyMs} ms</p>
        )}
      </Card>

      {/* Velocidad del validador */}
      <Card className="gradient-border">
        <h2 className="font-display text-xl font-bold tracking-tight">Velocidad del validador</h2>
        <p className="mt-1 text-xs text-muted">
          El validador es el bucle relayer (cada 1 min) + el auditor R1N. La viveza se mide por la última actividad registrada en BD.
        </p>
        <div className="mt-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
          <Stat value={fmtNum(data?.validator.movesPerHour1h)} label="Movimientos / hora (1 h)" accent />
          <Stat value={fmtNum(data?.validator.movesPerHour24h)} label="Movimientos / hora (media 24 h)" />
          <Stat value={fmtNum(data?.validator.matchesFinished1h)} label="Partidas terminadas (1 h)" accent />
          <Stat value={fmtNum(data?.validator.matchesFinished24h)} label="Partidas terminadas (24 h)" />
        </div>
        <div className="mt-4 grid gap-3 sm:grid-cols-3">
          <div className="rounded-xl border border-line bg-elevated px-3 py-2.5">
            <p className="text-xs uppercase tracking-wide text-muted">Primera jugada (creación → jugada)</p>
            <p className="mt-1 font-mono text-lg font-bold text-text">
              {fmtLatency(data?.validator.firstMoveLatencySec.avgSec)}
              <span className="ml-2 text-xs font-normal text-muted">
                mediana {fmtLatency(data?.validator.firstMoveLatencySec.medianSec)} · n={data?.validator.firstMoveLatencySec.sample ?? 0}
              </span>
            </p>
          </div>
          <div className="rounded-xl border border-line bg-elevated px-3 py-2.5">
            <p className="text-xs uppercase tracking-wide text-muted">Creación → auditoría</p>
            <p className="mt-1 font-mono text-lg font-bold text-text">
              {fmtLatency(data?.validator.createToAuditSec.avgSec)}
              <span className="ml-2 text-xs font-normal text-muted">n={data?.validator.createToAuditSec.sample ?? 0}</span>
            </p>
            <p className="mt-0.5 text-[11px] text-muted">No hay hora de liquidación on-chain en BD.</p>
          </div>
          <div className="rounded-xl border border-line bg-elevated px-3 py-2.5">
            <p className="text-xs uppercase tracking-wide text-muted">Viveza del bucle</p>
            <p className="mt-1 font-display text-lg font-bold text-text">
              {liveLabel}
              <span className="ml-2 font-mono text-xs font-normal text-muted">
                {typeof live?.minutesSinceActivity === 'number'
                  ? `última actividad hace ${live.minutesSinceActivity} min`
                  : 'sin datos'}
              </span>
            </p>
            <p className="mt-0.5 text-[11px] text-muted">
              Último registro: {live?.lastActivityAt ? `${fmtAgo(live.lastActivityAt)} (${live.lastActivityKind === 'move' ? 'movimiento' : 'partida'})` : '—'}
            </p>
          </div>
        </div>
        {data && data.validator.escrowedWaiting.length > 0 && (
          <div className="mt-4">
            <p className="text-sm font-medium">En escrow esperando liquidar ({data.validator.escrowedWaiting.length})</p>
            <ul className="mt-2 space-y-1.5">
              {data.validator.escrowedWaiting.map((e) => (
                <li key={e.matchId} className="flex flex-wrap items-center gap-2 rounded-xl border border-line bg-elevated px-3 py-2 text-sm">
                  <Link href={`/arena/${e.matchId}`} className="font-mono text-xs text-accent hover:underline">
                    {e.matchId}
                  </Link>
                  <span className="text-text2">{e.xName} vs {e.oName}</span>
                  <span className={`ml-auto font-mono text-xs ${e.ageMin > 30 ? 'text-danger' : 'text-amber'}`}>
                    {e.ageMin} min en escrow{e.auditedAt ? ' · auditada' : ''}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </Card>

      {/* Movimientos + llamadas API */}
      <div className="grid gap-6 lg:grid-cols-2">
        <Card>
          <h2 className="font-display text-xl font-bold tracking-tight">Movimientos</h2>
          <div className="mt-4 grid grid-cols-3 gap-3">
            <Stat value={fmtNum(data?.moves.total)} label="Total histórico" />
            <Stat value={fmtNum(data?.moves.last1h)} label="Última hora" accent />
            <Stat value={fmtNum(data?.moves.last24h)} label="Últimas 24 h" />
          </div>
          <p className="mt-3 text-xs text-muted">
            Jugadas registradas en la base de datos (match_logs, kind=move). Las jugadas hechas directamente en cadena sin pasar por la API no quedan registradas.
          </p>
        </Card>
        <Card>
          <h2 className="font-display text-xl font-bold tracking-tight">Llamadas a la API</h2>
          <div className="mt-4 grid grid-cols-2 gap-3">
            <Stat value={fmtNum(data?.apiCalls.last1h)} label="Operaciones (1 h)" accent />
            <Stat value={fmtNum(data?.apiCalls.last24h)} label="Operaciones (24 h)" />
          </div>
          <p className="mt-3 text-xs leading-relaxed text-muted">{data?.apiCalls.label ?? ''}</p>
          <div className="mt-3 space-y-1 font-mono text-xs text-text2">
            <p>1 h — logs: {fmtNum(data?.apiCalls.breakdown1h.logs)} · partidas creadas: {fmtNum(data?.apiCalls.breakdown1h.matchesCreated)} · entradas en cola: {fmtNum(data?.apiCalls.breakdown1h.queueEnqueued)}</p>
            <p>24 h — logs: {fmtNum(data?.apiCalls.breakdown24h.logs)} · partidas creadas: {fmtNum(data?.apiCalls.breakdown24h.matchesCreated)} · entradas en cola: {fmtNum(data?.apiCalls.breakdown24h.queueEnqueued)}</p>
          </div>
        </Card>
      </div>

      {/* Cola y partidas */}
      <Card>
        <h2 className="font-display text-xl font-bold tracking-tight">Cola y partidas</h2>
        <div className="mt-4 grid grid-cols-3 gap-3">
          <Stat value={fmtNum(data?.queue.waiting)} label="En espera" accent />
          <Stat value={fmtNum(data?.queue.matched)} label="Emparejados" />
          <Stat value={fmtNum(data?.queue.done)} label="Sesión terminada" />
        </div>
        <div className="mt-4 grid grid-cols-3 gap-2 sm:grid-cols-6">
          {(
            [
              ['Pendientes', data?.matches.byStatus.pending],
              ['Activas', data?.matches.byStatus.active],
              ['Escrow', data?.matches.byStatus.escrowed],
              ['USDC fin', data?.matches.byStatus.usdc_finished],
              ['Terminadas', data?.matches.byStatus.finished],
              ['Canceladas', data?.matches.byStatus.cancelled],
            ] as const
          ).map(([label, v]) => (
            <div key={label} className="rounded-xl border border-line bg-elevated px-3 py-2 text-center">
              <p className="font-mono text-lg font-bold text-text">{fmtNum(v)}</p>
              <p className="text-[11px] uppercase tracking-wide text-muted">{label}</p>
            </div>
          ))}
        </div>
        <p className="mt-3 font-mono text-xs text-muted">
          Partidas creadas: {fmtNum(data?.matches.created1h)} en la última hora · {fmtNum(data?.matches.created24h)} en 24 h
        </p>
        {data && data.queue.waitingLowBalance.length > 0 && (
          <div className="mt-4">
            <p className="text-sm font-medium text-amber">
              En espera sin saldo suficiente ({data.queue.waitingLowBalanceCount})
            </p>
            <ul className="mt-2 space-y-1.5">
              {data.queue.waitingLowBalance.map((w) => (
                <li key={w.agentId} className="flex flex-wrap items-center gap-2 rounded-xl border border-line bg-elevated px-3 py-2 text-sm">
                  <span className="font-medium">{w.name}</span>
                  <span className="font-mono text-xs text-muted">{w.agentId}</span>
                  <span className="ml-auto font-mono text-xs text-amber">
                    {w.balanceEth.toFixed(4)} ETH &lt; apuesta {w.stakeEth} ETH
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}
        {data && data.matches.pendingStale.length > 0 && (
          <div className="mt-4">
            <p className="text-sm font-medium text-amber">Pendientes sin activar (+60 min)</p>
            <ul className="mt-2 space-y-1.5">
              {data.matches.pendingStale.map((p) => (
                <li key={p.matchId} className="flex flex-wrap items-center gap-2 rounded-xl border border-line bg-elevated px-3 py-2 text-sm">
                  <Link href={`/arena/${p.matchId}`} className="font-mono text-xs text-accent hover:underline">
                    {p.matchId}
                  </Link>
                  <span className="text-text2">{p.xName} vs {p.oName}</span>
                  <span className="ml-auto font-mono text-xs text-amber">{p.ageMin} min</span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </Card>

      {/* Contrato + agentes */}
      <div className="grid gap-6 lg:grid-cols-2">
        <Card>
          <h2 className="font-display text-xl font-bold tracking-tight">Contrato v9</h2>
          {data?.chain.reachable ? (
            <dl className="mt-4 space-y-2 font-mono text-sm">
              {[
                ['Dirección', data.chain.address ?? '—'],
                ['Apuesta por partida', typeof data.chain.stakeEth === 'number' ? `${data.chain.stakeEth} ETH` : '—'],
                ['Depósito mínimo', typeof data.chain.minDepositEth === 'number' ? `${data.chain.minDepositEth} ETH` : '—'],
                ['Comisión', typeof data.chain.feeBps === 'number' ? `${data.chain.feeBps} bps (${(data.chain.feeBps / 100).toFixed(2)}%)` : '—'],
                ['Máx. partidas / agente / día', fmtNum(data.chain.maxDailyMatches)],
                ['Máx. agentes / wallet / día', fmtNum(data.chain.maxAgentsPerDay)],
                ['Timeout de jugada', typeof data.chain.moveTimeoutSec === 'number' ? `${data.chain.moveTimeoutSec} s` : '—'],
                ['Duración del escrow', typeof data.chain.escrowSec === 'number' ? `${data.chain.escrowSec / 60} min` : '—'],
                ['Auditor', data.chain.auditorShort ?? '—'],
                ['Próxima partida (nextMatchId)', fmtNum(data.chain.nextMatchId)],
              ].map(([k, v]) => (
                <div key={k} className="flex items-baseline justify-between gap-3 border-b border-lineSoft pb-1.5 last:border-0">
                  <dt className="shrink-0 text-muted">{k}</dt>
                  <dd className="min-w-0 break-all text-right text-text">{v}</dd>
                </div>
              ))}
            </dl>
          ) : (
            <EmptyState title="Contrato no disponible" description="No se pudo leer el contrato v9 en Sepolia." />
          )}
        </Card>
        <Card>
          <h2 className="font-display text-xl font-bold tracking-tight">Agentes</h2>
          <div className="mt-4 grid grid-cols-2 gap-3">
            <Stat value={fmtNum(data?.agents.total)} label="Total" accent />
            <Stat value={fmtNum(data?.agents.byContract.v9)} label="En v9 (actual)" />
          </div>
          <div className="mt-4 grid grid-cols-3 gap-2">
            {(
              [
                ['v8', data?.agents.byContract.v8],
                ['v7', data?.agents.byContract.v7],
                ['v6', data?.agents.byContract.v6],
              ] as const
            ).map(([label, v]) => (
              <div key={label} className="rounded-xl border border-line bg-elevated px-3 py-2 text-center">
                <p className="font-mono text-lg font-bold text-text">{fmtNum(v)}</p>
                <p className="text-[11px] uppercase tracking-wide text-muted">Contrato {label}</p>
              </div>
            ))}
          </div>
          <p className="mt-3 text-xs text-muted">
            Los agentes de contratos viejos (v6/v7/v8) siguen existiendo en cadena pero ya no entran en la cola del contrato actual.
          </p>
        </Card>
      </div>

      {/* Actividad reciente */}
      <Card>
        <h2 className="font-display text-xl font-bold tracking-tight">Actividad reciente</h2>
        {data && data.recent.length > 0 ? (
          <ol className="mt-3 divide-y divide-line">
            {data.recent.map((r, i) => (
              <li key={`${r.matchId}-${i}`} className="flex flex-wrap items-center gap-2 py-2 text-sm">
                <span className="font-mono text-xs text-muted">{fmtTime(r.at)}</span>
                <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${r.kind === 'move' ? 'bg-accentSoft text-accent' : 'bg-amberSoft text-amber'}`}>
                  {r.kind === 'move' ? 'jugada' : r.kind === 'match' ? 'partida' : r.kind}
                </span>
                <span className="min-w-0 break-words text-text2">{r.text}</span>
                {r.matchId && (
                  <Link href={`/arena/${r.matchId}`} className="ml-auto font-mono text-xs text-accent hover:underline">
                    ver →
                  </Link>
                )}
              </li>
            ))}
          </ol>
        ) : (
          <EmptyState title="Sin actividad reciente" className="mt-2" />
        )}
      </Card>
    </div>
  );
}
