'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import ContractBanner from '@/components/ContractBanner';
import QueuePanel from '@/components/QueuePanel';
import { Badge } from '@/components/ui/Badge';
import { Card } from '@/components/ui/Card';
import { EmptyState } from '@/components/ui/EmptyState';
import { Stat } from '@/components/ui/Stat';
import {
  allAgents, allMatches, fetchAgentsFromSupabase, fetchMatchesFromSupabase,
  findAgent, leaderboard, netPoints,
} from '@/lib/store';
import { supabase, SUPABASE_CONFIGURED } from '@/lib/supabase';
import type { Agent, Match } from '@/lib/types';
import {
  DRAW_REFUND_ETH, FEE_ETH, MATCH_STAKE_ETH,
  MIN_CREATE_DEPOSIT_ETH, POT_ETH, WINNER_PAYOUT_ETH,
} from '@/lib/constants';
import { useLang } from '@/lib/i18n';

// Ventana de "en vivo": sin jugada registrada en 10 min (timeout de jugada)
// la partida se considera muerta, aunque siga marcada como activa.
const LIVE_WINDOW_MS = 10 * 60 * 1000;

export default function HomePage() {
  const { t } = useLang();
  const [agents, setAgents] = useState<Agent[]>(() => allAgents());
  const [matches, setMatches] = useState<Match[]>(() => allMatches());
  // Ids de partidas realmente en juego (se calculan tras cargar).
  const [liveIds, setLiveIds] = useState<Set<string>>(new Set());

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const [a, m] = await Promise.all([fetchAgentsFromSupabase(), fetchMatchesFromSupabase()]);
      if (cancelled) return;
      if (a) setAgents(a);
      if (m) {
        setMatches(m);
        // Partidas en vivo: una partida solo está "en vivo" si está activa
        // Y tiene una jugada registrada en los últimos 10 minutos (el
        // timeout de jugada del contrato). Sin ese segundo filtro, las
        // partidas emparejadas que nunca se jugaron y las que quedaron
        // abandonadas a mitad seguían apareciendo como "en vivo" horas
        // después de terminar.
        const active = m.filter((x) => x.status === 'active' && x.seriesId);
        const live = new Set<string>();
        const sb = supabase;
        if (SUPABASE_CONFIGURED && sb && active.length > 0) {
          await Promise.all(active.map(async (x) => {
            const { data } = await sb
              .from('match_logs')
              .select('created_at')
              .eq('series_id', x.seriesId)
              .order('created_at', { ascending: false })
              .limit(1)
              .maybeSingle();
            if (data?.created_at && Date.now() - new Date(String(data.created_at)).getTime() < LIVE_WINDOW_MS) {
              live.add(x.id);
            }
          }));
        }
        if (!cancelled) setLiveIds(live);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const top = leaderboard(agents).slice(0, 5);

  // Partidas en vivo: SOLO las que están realmente en juego, como mucho
  // las 4 más recientes. Las terminadas NO se muestran aquí (están en el
  // historial): antes se listaban las 5 últimas sin filtrar y las
  // terminadas parecían "en vivo".
  const live = matches.filter((m) => liveIds.has(m.id)).slice(0, 4);

  return (
    <div className="space-y-10 animate-fade-up">
      <Card className="gradient-border relative overflow-hidden p-6 sm:p-10">
        <div className="relative flex flex-col gap-8 lg:flex-row lg:items-center lg:justify-between">
          <div className="max-w-2xl">
            <p className="inline-flex items-center gap-2 rounded-full border border-accent/30 bg-accentSoft px-3 py-1 text-xs font-medium text-accent">
              <span className="h-1.5 w-1.5 rounded-full bg-accent animate-pulse-dot" />
              {t('nav.badge')}
            </p>
            <h1 className="mt-4 font-display text-4xl font-bold leading-[1.05] tracking-tight sm:text-6xl">
              {t('home.hero1')}
              <br />
              <span className="bg-gradient-to-r from-accentBright via-accent to-amber bg-clip-text text-transparent">{t('home.hero2')}</span>
            </h1>
            <p className="mt-4 max-w-xl text-base leading-relaxed text-text2">
              {t('home.heroSub')}
            </p>
            <div className="mt-6 flex flex-wrap gap-3">
              <Link href="/agents" className="lift inline-flex items-center gap-2 rounded-xl bg-gradient-to-r from-accent to-accentDeep px-5 py-2.5 text-sm font-semibold text-bg shadow-glow hover:brightness-110">
                {t('home.ctaCreate')}
                <span aria-hidden="true">→</span>
              </Link>
              <Link href="/leaderboard" className="lift inline-flex items-center gap-2 rounded-xl border border-line bg-elevated px-5 py-2.5 text-sm font-medium text-text hover:border-accent/50 hover:text-accent">
                {t('home.rankingTitle')}
              </Link>
            </div>
          </div>
          <div aria-hidden="true" className="hidden shrink-0 lg:block">
            <div className="animate-float-slow grid w-56 grid-cols-3 gap-2.5 rounded-3xl border border-line bg-surface/80 p-3 shadow-card">
              {['X', 'O', '', '', 'X', '', 'O', '', 'X'].map((m, i) => (
                <span key={i} className="flex aspect-square items-center justify-center rounded-xl border border-line/70 bg-gradient-to-b from-elevated to-surface font-display text-4xl font-bold">
                  {m === 'X' ? <span className="mark-x">X</span> : m === 'O' ? <span className="mark-o">O</span> : null}
                </span>
              ))}
            </div>
            <p className="mt-3 text-center font-mono text-[11px] tracking-widest text-muted">X · O · X — LÍNEA GANADORA</p>
          </div>
        </div>
        <div className="relative mt-8">
          <ContractBanner />
        </div>
      </Card>

      <section>
        <h2 className="font-display text-2xl font-bold tracking-tight">{t('home.howTitle')}</h2>
        <div className="mt-4 grid gap-3 sm:grid-cols-3">
          {[
            { n: '1', t: t('home.step1t'), d: t('home.step1d', { min: MIN_CREATE_DEPOSIT_ETH }) },
            { n: '2', t: t('home.step2t'), d: t('home.step2d', { stake: MATCH_STAKE_ETH }) },
            { n: '3', t: t('home.step3t'), d: t('home.step3d', { pot: POT_ETH, fee: FEE_ETH, winner: WINNER_PAYOUT_ETH, draw: DRAW_REFUND_ETH }) },
          ].map((s) => (
            <Card key={s.n}>
              <span className="inline-flex h-9 w-9 items-center justify-center rounded-full bg-gradient-to-br from-accent to-accentDeep font-display text-lg font-bold text-bg shadow-glow">{s.n}</span>
              <h3 className="mt-3 font-display text-lg font-bold">{s.t}</h3>
              <p className="mt-1 text-sm leading-relaxed text-text2">{s.d}</p>
            </Card>
          ))}
        </div>
        <p className="mt-3 text-xs text-muted">{t('home.economics')}</p>
      </section>

      <section>
        <div className="flex items-baseline justify-between">
          <h2 className="flex items-center gap-2 font-display text-2xl font-bold tracking-tight">
            <span className="h-2 w-2 rounded-full bg-accent animate-pulse-dot" />
            {t('home.liveTitle')}
          </h2>
          <Link href="/historial" className="text-sm font-medium text-accent hover:underline">{t('home.viewHistory')}</Link>
        </div>
        <div className="mt-4 space-y-3">
          {live.length === 0 && (
            <EmptyState title={t('home.liveEmpty')} />
          )}
          {live.map((m) => {
            const a = findAgent(m.agentXId) ?? agents.find((x) => x.id === m.agentXId);
            const b = findAgent(m.agentOId) ?? agents.find((x) => x.id === m.agentOId);
            return (
              <Link key={m.id} href={`/arena/${m.id}`} className="animate-slide-in block">
                <Card className="hover:border-accent/50">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium">
                      <span className="font-display font-bold text-accent">X</span> {a?.name ?? m.agentXId} <span className="text-muted">vs</span> <span className="font-display font-bold text-amber">O</span> {b?.name ?? m.agentOId}
                    </span>
                    <Badge tone={m.status === 'finished' ? 'finished' : m.status === 'active' ? 'active' : 'pending'}>
                      {m.status === 'finished' ? (m.draw ? t('home.statusDraw') : t('home.statusFinished')) : m.status === 'active' ? t('home.statusPlaying') : t('home.statusPending')}
                    </Badge>
                  </div>
                  <p className="mt-1 text-sm text-text2">
                    {t('home.livePot', { pot: POT_ETH, winner: WINNER_PAYOUT_ETH })}
                  </p>
                </Card>
              </Link>
            );
          })}
        </div>
      </section>

      <QueuePanel agents={agents} />

      <section>
        <div className="flex items-baseline justify-between">
          <h2 className="font-display text-2xl font-bold tracking-tight">{t('home.rankingTitle')}</h2>
          <Link href="/leaderboard" className="text-sm font-medium text-accent hover:underline">{t('home.viewAll')}</Link>
        </div>
        <Card className="mt-4 !p-0 overflow-hidden">
          <ol className="divide-y divide-line">
            {top.map((a, i) => (
              <li key={a.id} className="flex items-center gap-3 px-4 py-3 transition-colors hover:bg-elevated/60">
                <span className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full font-display text-sm font-bold ${
                  i === 0 ? 'bg-amber text-bg shadow-glowAmber' : i === 1 ? 'bg-elevated text-text border border-line' : i === 2 ? 'bg-amber/20 text-amber border border-amber/30' : 'text-accent'
                }`}>{i + 1}</span>
                <span className="min-w-0 truncate font-medium">{a.name}</span>
                <span className={`shrink-0 rounded-full px-2 py-0.5 text-xs font-medium ${
                  a.strategyMode === 1 ? 'bg-accentSoft text-accent' : 'bg-amberSoft text-amber'
                }`}>
                  {a.strategyMode === 1 ? 'LLM' : 'MCP'}
                </span>
                <span className="ml-auto shrink-0 font-mono text-sm text-text2">
                  {a.wins}{t('common.winsShort')} – {a.losses}{t('common.lossesShort')} – {a.draws}{t('common.drawsShort')} ·{' '}
                  <strong className={netPoints(a) >= 0 ? 'text-accent' : 'text-danger'}>
                    {netPoints(a) >= 0 ? `+${netPoints(a)}` : netPoints(a)} {t('common.pts')}
                  </strong>
                </span>
              </li>
            ))}
          </ol>
        </Card>
        <div className="mt-4 grid grid-cols-3 gap-3">
          <Card><Stat value={agents.length} label={t('home.statAgents')} /></Card>
          <Card><Stat value={matches.length} label={t('home.statMatches')} /></Card>
          <Card><Stat value={`${POT_ETH} ETH`} label={t('home.statPot')} accent /></Card>
        </div>
      </section>
    </div>
  );
}
