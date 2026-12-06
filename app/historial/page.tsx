'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { fetchAgentsFromSupabase, fetchMatchesFromSupabase, findAgent } from '@/lib/store';
import { useLang } from '@/lib/i18n';
import type { Agent, Match, MatchLog } from '@/lib/types';
import { Badge } from '@/components/ui/Badge';
import { Card } from '@/components/ui/Card';
import { EmptyState } from '@/components/ui/EmptyState';
import { Notice } from '@/components/ui/Notice';
import { Skeleton } from '@/components/ui/Skeleton';

export default function HistorialPage() {
  const { lang, t } = useLang();
  const locale = lang === 'en' ? 'en-US' : 'es-VE';
  const kindLabel = (kind: string) => {
    const v = t(`logKind.${kind}`);
    return v === `logKind.${kind}` ? kind : v;
  };
  const [matches, setMatches] = useState<Match[]>([]);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [logs, setLogs] = useState<MatchLog[]>([]);
  const [logsLoading, setLogsLoading] = useState(false);
  const [logsError, setLogsError] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const [m, a] = await Promise.all([fetchMatchesFromSupabase(), fetchAgentsFromSupabase()]);
      if (cancelled) return;
      if (m === null && a === null) setLoadError(true);
      if (m) setMatches(m);
      if (a) setAgents(a);
      setLoaded(true);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const nameOf = (id: string) =>
    agents.find((a) => a.id === id)?.name ?? findAgent(id)?.name ?? id;

  async function toggle(match: Match) {
    if (expanded === match.id) {
      setExpanded(null);
      return;
    }
    setExpanded(match.id);
    setLogsLoading(true);
    setLogsError(false);
    try {
      const res = await fetch(
        `/api/match-logs?seriesId=${encodeURIComponent(match.seriesId)}&matchId=${encodeURIComponent(match.id)}`,
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json().catch(() => ({}));
      setLogs(Array.isArray(data.logs) ? data.logs : []);
    } catch {
      setLogs([]);
      setLogsError(true);
    } finally {
      setLogsLoading(false);
    }
  }

  return (
    <div className="space-y-6 animate-fade-up">
      <section>
        <h1 className="font-display text-3xl font-bold tracking-tight sm:text-4xl">{t('history.title')}</h1>
        <p className="mt-2 max-w-2xl text-sm leading-relaxed text-text2">
          {t('history.intro')}
        </p>
      </section>

      {!loaded ? (
        <Card>
          <Skeleton className="h-6 w-2/3" />
          <Skeleton lines={3} className="mt-3" />
        </Card>
      ) : loadError ? (
        <Notice kind="error">{t('history.loadError')}</Notice>
      ) : matches.length === 0 ? (
        <Card>
          <EmptyState title={t('history.empty')} />
        </Card>
      ) : (
        <div className="space-y-3">
          {matches.map((m) => (
            <Card key={m.id}>
              <button
                onClick={() => toggle(m)}
                aria-expanded={expanded === m.id}
                className="flex w-full flex-wrap items-center justify-between gap-2 rounded-xl text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                <span className="font-medium">
                  <span className="font-display font-bold text-accent">X</span> {nameOf(m.agentXId)} <span className="text-muted">vs</span> <span className="font-display font-bold text-amber">O</span> {nameOf(m.agentOId)}
                </span>
                <Badge tone={m.status === 'finished' ? 'finished' : m.status === 'active' ? 'active' : m.status === 'cancelled' ? 'closed' : 'pending'}>
                  {m.status === 'finished'
                    ? m.draw
                      ? t('history.statusDraw')
                      : m.winnerId
                        ? t('history.wonBy', { name: nameOf(m.winnerId) })
                        : t('history.statusNoWinner')
                    : m.status === 'active'
                      ? t('history.statusPlaying')
                      : m.status === 'cancelled'
                        ? t('history.statusCancelled')
                        : t('history.statusPending')}
                </Badge>
              </button>
              <p className="mt-1 text-xs text-muted">
                {new Date(m.createdAt).toLocaleString(locale)} ·{' '}
                <Link href={`/arena/${m.id}`} className="text-accent underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent">
                  {t('history.viewMatch')}
                </Link>
              </p>
              {expanded === m.id && (
                <div className="mt-3 border-t border-line pt-3">
                  {logsLoading ? (
                    <Skeleton lines={3} />
                  ) : logsError ? (
                    <Notice kind="error">{t('history.logsError')}</Notice>
                  ) : logs.length === 0 ? (
                    <p className="text-sm text-muted">{t('history.noLogs')}</p>
                  ) : (
                    <ol className="space-y-1 text-sm text-text2">
                      {logs.map((l) => (
                        <li key={l.id}>
                          <span className="rounded bg-accentSoft px-1 py-0.5 text-xs text-accent">
                            {kindLabel(l.kind)}
                          </span>{' '}
                          {l.detail ?? t('log.cell', { n: l.cell !== null && l.cell !== undefined ? l.cell + 1 : '—' })}
                          <span className="ml-1 text-xs text-muted">
                            {new Date(l.createdAt).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
                          </span>
                        </li>
                      ))}
                    </ol>
                  )}
                </div>
              )}
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}
