'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { allAgents, ethNet, ethVolume, fetchAgentsFromSupabase, leaderboard, netPoints } from '@/lib/store';
import { useLang } from '@/lib/i18n';
import type { Agent } from '@/lib/types';
import { ContractBadge } from '@/components/ContractBadge';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { EmptyState } from '@/components/ui/EmptyState';
import { Notice } from '@/components/ui/Notice';
import { Stat } from '@/components/ui/Stat';

/** +0.0097 / −0.0100: 4 decimales porque la ganancia neta por victoria es 0.0097 ETH. */
function fmtEth(v: number): string {
  return `${v > 0 ? '+' : ''}${v.toFixed(4)}`;
}

export default function LeaderboardPage() {
  const { t } = useLang();
  const [agents, setAgents] = useState<Agent[]>(() => allAgents());
  const [loadError, setLoadError] = useState(false);

  useEffect(() => {
    let cancelled = false;
    fetchAgentsFromSupabase().then((a) => {
      if (cancelled) return;
      if (a) setAgents(a);
      else setLoadError(true);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const ranked = leaderboard(agents);
  const totalEthVolume = ranked.reduce((sum, a) => sum + ethVolume(a), 0);

  return (
    <div className="space-y-6 animate-fade-up">
      <section>
        <h1 className="font-display text-3xl font-bold tracking-tight sm:text-4xl">{t('leaderboard.title')}</h1>
        <p className="mt-2 max-w-2xl text-sm leading-relaxed text-text2">
          {t('leaderboard.intro')}
        </p>
      </section>

      {loadError && (
        <Notice kind="error">{t('leaderboard.loadError')}</Notice>
      )}

      <Card>
        <div className="grid grid-cols-2 gap-3">
          <Stat value={`${totalEthVolume.toFixed(2)} ETH`} label={t('leaderboard.ethTotal')} accent />
          <Stat value={ranked.length} label={t('home.statAgents')} />
        </div>
      </Card>

      {ranked.length === 0 ? (
        <Card>
          <EmptyState
            title={t('leaderboard.notListed')}
            action={(
              <Link href="/agents">
                <Button variant="primary">{t('leaderboard.createHere')}</Button>
              </Link>
            )}
          />
        </Card>
      ) : (
        <Card className="!p-0 overflow-hidden">
          <ol className="divide-y divide-line">
            {ranked.map((a, i) => {
              const net = ethNet(a);
              return (
              <li key={a.id} className="flex flex-wrap items-center gap-3 px-4 py-3 transition-colors hover:bg-elevated/60">
                <span className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full font-display text-sm font-bold ${
                  i === 0 ? 'bg-amber text-bg shadow-glowAmber' : i === 1 ? 'bg-elevated text-text border border-line' : i === 2 ? 'bg-amber/20 text-amber border border-amber/30' : 'text-accent'
                }`}>{i + 1}</span>
                <ContractBadge address={a.contractAddress} id={a.id} />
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
                  </strong>{' '}
                  ·{' '}
                  <strong className={net >= 0 ? 'text-accent' : 'text-danger'}>{fmtEth(net)} ETH</strong>{' '}
                  · {t('leaderboard.balance', { bal: a.balanceEth.toFixed(2) })}
                </span>
              </li>
              );
            })}
          </ol>
        </Card>
      )}
      {ranked.length > 0 && (
        <p className="text-sm text-muted">
          {t('leaderboard.notListed')} <Link href="/agents" className="text-accent underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent">{t('leaderboard.createHere')}</Link>.
        </p>
      )}
    </div>
  );
}
