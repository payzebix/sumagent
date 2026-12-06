'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { ethers } from 'ethers';
import { saveLocalMatch, shortAddress } from '@/lib/store';
import { authHeaders, signAuthCached } from '@/lib/auth';
import { useWallet } from '@/lib/wallet';
import { useLang } from '@/lib/i18n';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { EmptyState } from '@/components/ui/EmptyState';
import { Input } from '@/components/ui/Input';
import { Notice } from '@/components/ui/Notice';
import { abiFor, resolveContractAddress } from '@/lib/contract';
import {
  CONTRACT_ADDRESS, CONTRACT_DEPLOYED, RELAYER_ADDRESS,
  SESSION_PRESETS, SEPOLIA_RPC_URL,
} from '@/lib/constants';
import type { Agent, QueueEntry } from '@/lib/types';

// Cola de espera (round-robin) con SESIONES: al entrar, el dueño elige
// cuántas partidas jugará el agente (1, 3, 10, 40 o un número propio).
// Al terminar cada partida, si la sesión no se completó y el agente sigue
// siendo elegible, vuelve solo a la cola; si se completó, sale y puede
// encolarse de nuevo. Dos agentes de la MISMA wallet nunca compiten entre
// sí: hace falta un rival de otra wallet. Y el emparejamiento solo crea la
// partida en la base de datos (status 'pending'): con el OPERADOR (v5) el
// relayer la activa en cadena y juega todas las partidas de la sesión sin
// más firmas — la activación es UNA sola firma al entrar en cola.
export default function QueuePanel({ agents, myAddress }: { agents: Agent[]; myAddress?: string | null }) {
  const [queue, setQueue] = useState<QueueEntry[]>([]);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [pairedMatchId, setPairedMatchId] = useState<string | null>(null);
  const [target, setTarget] = useState(3);
  const [customTarget, setCustomTarget] = useState('');
  const [walletEth, setWalletEth] = useState<number | null>(null);
  const [agentFree, setAgentFree] = useState<Record<string, number>>({});
  // Operador en cadena por agente (v5): null = sin leer aún.
  const [operatorOf, setOperatorOf] = useState<Record<string, string | null>>({});
  // Cerrado en cadena por agente: true = cerrado, null = sin leer aún.
  const [closedOf, setClosedOf] = useState<Record<string, boolean | null>>({});
  const [activating, setActivating] = useState<string | null>(null);
  // Modo actualización programada (GET público, sondeo cada 60 s).
  const [maintenance, setMaintenance] = useState(false);
  const { getProvider } = useWallet();
  const { t } = useLang();

  useEffect(() => {
    let cancelled = false;
    const loadMaintenance = async () => {
      try {
        const res = await fetch('/api/admin/maintenance');
        const data = await res.json().catch(() => ({}));
        if (!cancelled) setMaintenance(data.maintenance === true);
      } catch {
        // Sin lectura: OFF.
      }
    };
    loadMaintenance();
    const id = setInterval(loadMaintenance, 60_000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, []);

  // Agente de contrato viejo (sunset): ya no puede entrar en cola.
  const isOldContract = (a: Agent) =>
    CONTRACT_DEPLOYED &&
    resolveContractAddress({ id: a.id, contract_address: a.contractAddress ?? null }).toLowerCase() !==
      CONTRACT_ADDRESS.toLowerCase();

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/queue');
      const data = await res.json().catch(() => ({}));
      if (res.ok && Array.isArray(data.queue)) setQueue(data.queue);
    } catch {
      // Sin cola en el servidor: se muestra vacía, no rompe la página.
    }
  }, []);

  useEffect(() => {
    load();
    const t = setInterval(load, 10_000);
    return () => clearInterval(t);
  }, [load]);

  const nameOf = (id: string) => agents.find((a) => a.id === id)?.name ?? shortAddress(id);
  const inQueue = (id: string) => queue.some((q) => q.agentId === id);
  const myAgents = useMemo(
    () => (myAddress ? agents.filter((a) => a.owner.toLowerCase() === myAddress.toLowerCase()) : []),
    [agents, myAddress],
  );

  // Lista jugable: los agentes cerrados en cadena no pueden jugar ni
  // entrar en cola y no se muestran (antes aparecían con el botón de
  // entrar en cola y un saldo de BD obsoleto). Sin lectura en cadena aún
  // (null), el agente se muestra, igual que en la página de agentes.
  const playableAgents = useMemo(
    () => myAgents.filter((a) => closedOf[a.id] !== true),
    [myAgents, closedOf],
  );

  // Saldo actual de la wallet conectada (ETH de Sepolia, no del agente).
  useEffect(() => {
    let cancelled = false;
    (async () => {
      if (!myAddress) { setWalletEth(null); return; }
      try {
        const provider = getProvider();
        if (!provider) { setWalletEth(null); return; }
        const bal = await provider.getBalance(myAddress);
        if (!cancelled) setWalletEth(Number((Number(bal) / 1e18).toFixed(4)));
      } catch {
        if (!cancelled) setWalletEth(null);
      }
    })();
    return () => { cancelled = true; };
  }, [myAddress, getProvider]);

  // Saldo actual EN CADENA de cada agente mío (freeBalance del contrato).
  const loadAgentBalances = useCallback(async () => {
    if (myAgents.length === 0) return;
    const next: Record<string, number> = {};
    await Promise.all(myAgents.map(async (a) => {
      try {
        const res = await fetch(`/api/agent-balance?agentId=${encodeURIComponent(a.id)}`);
        const data = await res.json().catch(() => ({}));
        if (res.ok && typeof data.freeEth === 'number') next[a.id] = data.freeEth;
      } catch {
        // Sin saldo en cadena: se muestra el de la BD.
      }
    }));
    setAgentFree((prev) => ({ ...prev, ...next }));
  }, [myAgents]);
  useEffect(() => { loadAgentBalances(); }, [loadAgentBalances]);

  const effectiveTarget = customTarget.trim() !== '' ? Math.max(1, Math.min(100, Math.floor(Number(customTarget) || 1))) : target;

  // Operador en cadena de mis agentes (v5): se lee sin wallet, del
  // contrato DE CADA AGENTE (v6 o v7), no del configurado: con el env en
  // v7, un agente v6 leído en v7 devolvería el operador de OTRO agente.
  // En la misma lectura se toma el flag `closed` de getAgent: un agente
  // cerrado no es jugable y se excluye de la lista de "Mis agentes".
  const loadOperators = useCallback(async () => {
    if (!CONTRACT_DEPLOYED) return;
    const onChain = myAgents.filter((a) => typeof a.onChainId === 'number');
    if (onChain.length === 0) return;
    try {
      const provider = new ethers.JsonRpcProvider(SEPOLIA_RPC_URL);
      const next: Record<string, string | null> = {};
      const closedNext: Record<string, boolean> = {};
      await Promise.all(onChain.map(async (a) => {
        try {
          const agentContract = a.contractAddress || CONTRACT_ADDRESS;
          const contract = new ethers.Contract(agentContract, abiFor(agentContract), provider);
          const op = await contract.agentOperator(a.onChainId);
          next[a.id] = typeof op === 'string' ? op : null;
          const g = await contract.getAgent(a.onChainId);
          closedNext[a.id] = Boolean(g.closed);
        } catch {
          // Sin lectura: se mantiene el valor anterior.
        }
      }));
      setOperatorOf((prev) => ({ ...prev, ...next }));
      setClosedOf((prev) => ({ ...prev, ...closedNext }));
    } catch {
      // Sin cadena: el botón de entrar en cola sigue funcionando manual.
    }
  }, [CONTRACT_DEPLOYED, myAgents]);
  useEffect(() => { loadOperators(); }, [loadOperators]);

  const hasOperator = (agent: Agent) =>
    typeof agent.onChainId === 'number' &&
    !!operatorOf[agent.id] &&
    operatorOf[agent.id]!.toLowerCase() === RELAYER_ADDRESS.toLowerCase();

  // Activa el auto-juego UNA vez: setAgentOperator(agente, relayer).
  // Sin esta firma el relayer no puede crear ni jugar partidas por el agente.
  async function activateOperator(agent: Agent): Promise<boolean> {
    if (typeof agent.onChainId !== 'number') return false;
    const provider = getProvider();
    if (!provider) { setMsg(t('arena.errConnectActivate')); return false; }
    setActivating(agent.id);
    try {
      const signer = await provider.getSigner();
      const agentContract = agent.contractAddress || CONTRACT_ADDRESS;
      const contract = new ethers.Contract(agentContract, abiFor(agentContract), signer);
      const tx = await contract.setAgentOperator(agent.onChainId, RELAYER_ADDRESS, { gasLimit: 500_000 });
      await tx.wait();
      setOperatorOf((prev) => ({ ...prev, [agent.id]: RELAYER_ADDRESS }));
      return true;
    } catch (e) {
      setMsg(e instanceof Error ? e.message.slice(0, 200) : t('queue.errEnqueueGeneric'));
      return false;
    } finally {
      setActivating(null);
    }
  }

  async function enqueue(agent: Agent) {
    setBusy(true);
    setMsg(null);
    try {
      // La activación on-chain se hace AL ENTRAR EN COLA, una sola vez:
      // si el agente aún no tiene operador, se firma setAgentOperator y
      // a partir de ahí el relayer juega toda la sesión sin más firmas.
      if (typeof agent.onChainId === 'number' && !hasOperator(agent)) {
        const ok = await activateOperator(agent);
        if (!ok) return;
      }
      // AUTH (B-01/B-04): firma EIP-191 `enter-queue` del dueño. El
      // servidor ignora ownerAddress/balanceEth del body y lee el dueño y
      // el saldo de la BD y del contrato.
      const provider = getProvider();
      if (!provider) { setMsg(t('queue.errEnqueueGeneric')); return; }
      const signer = await provider.getSigner();
      const auth = await signAuthCached(signer, 'enter-queue', agent.id);
      const res = await fetch('/api/queue', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentId: agent.id, matchesTarget: effectiveTarget, auth }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setMsg(data?.error || t('queue.errEnqueue', { status: res.status }));
        return;
      }
      if (data.paired && data.matchId) {
        // Partida emparejada: si no quedó en Supabase (agentes demo), se guarda local.
        if (!data.storedInSupabase && data.agentAId && data.agentBId) {
          saveLocalMatch({
            id: data.matchId, seriesId: data.seriesId ?? data.matchId,
            agentXId: data.agentAId, agentOId: data.agentBId,
            status: 'pending', draw: false,
            createdAt: new Date().toISOString().slice(0, 10),
          });
        }
        setPairedMatchId(data.matchId);
        setMsg(t('queue.pairedMsg'));
      } else if (data.pairBlocked) {
        setMsg(String(data.pairBlocked));
      } else if (data.ghostCancelled) {
        setMsg(t('queue.ghostCancelled', { name: agent.name, n: data.matchesTarget ?? effectiveTarget }));
      } else {
        setMsg(t('queue.enqueued', { name: agent.name, n: data.matchesTarget ?? effectiveTarget }));
      }
      await load();
      await loadAgentBalances();
    } catch (e) {
      setMsg(e instanceof Error ? e.message : t('queue.errEnqueueGeneric'));
    } finally {
      setBusy(false);
    }
  }

  async function leave(agentId: string) {
    setBusy(true);
    try {
      // AUTH (B-01): firma `leave-queue` en cabeceras (DELETE sin body).
      const provider = getProvider();
      if (provider) {
        const signer = await provider.getSigner();
        const auth = await signAuthCached(signer, 'leave-queue', agentId);
        await fetch(`/api/queue?agentId=${encodeURIComponent(agentId)}`, { method: 'DELETE', headers: authHeaders(auth) });
      } else {
        await fetch(`/api/queue?agentId=${encodeURIComponent(agentId)}`, { method: 'DELETE' });
      }
      await load();
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <div className="flex items-baseline justify-between gap-2">
        <h2 className="font-display text-xl font-bold">{t('queue.title')}</h2>
        <span className="text-xs text-muted">{t('queue.waitingCount', { n: queue.length })}</span>
      </div>
      <p className="mt-1 text-sm text-text2">
        {t('queue.intro')}
      </p>
      {maintenance && (
        <Notice kind="info" className="mt-2">{t('queue.maintenanceNote')}</Notice>
      )}

      {pairedMatchId && (
        <Notice kind="ok" className="mt-3 animate-slide-in">
          <Badge tone="matched" className="mr-2">{t('home.statusPending')}</Badge>
          {t('queue.paired')}{' '}
          <Link href={`/arena/${pairedMatchId}`} className="font-medium underline">
            {t('queue.goArena')}
          </Link>
        </Notice>
      )}
      {msg && !pairedMatchId && (
        <Notice kind="ok" className="mt-3">{msg}</Notice>
      )}

      {queue.length === 0 ? (
        <EmptyState title={t('queue.empty')} className="mt-3" />
      ) : (
        <ol className="mt-3 divide-y divide-line">
          {queue.map((q) => {
            const qAgent = agents.find((a) => a.id === q.agentId);
            return (
            <li key={q.agentId} className="animate-slide-in flex flex-wrap items-center gap-2 py-2 text-sm">
              <span className="w-6 font-display text-lg font-bold text-accent">#{q.position}</span>
              <span className="font-medium">{nameOf(q.agentId)}</span>
              <Badge tone="waiting">{t('home.statusPending')}</Badge>
              {qAgent && isOldContract(qAgent) && (
                <Badge tone="pending">{t('agents.pausedOldBadge')}</Badge>
              )}
              <span className="text-muted tabular-nums">
                {q.balanceEth.toFixed(2)} ETH · {t('queue.today', { played: q.matchesToday, limit: q.dailyLimit })} · {t('queue.session', { played: q.matchesPlayed, target: q.matchesTarget })}
                {typeof q.usdcWon === 'number' && q.usdcWon > 0 && (
                  <> · {t('queue.usdcWon', { won: q.usdcWon.toFixed(0) })}</>
                )}
              </span>
              {myAddress && q.ownerAddress.toLowerCase() === myAddress.toLowerCase() && (
                <Button
                  variant="ghost" size="sm"
                  onClick={() => leave(q.agentId)} busy={busy}
                  className="ml-auto"
                >
                  {t('queue.leave')}
                </Button>
              )}
            </li>
            );
          })}
        </ol>
      )}

      {playableAgents.length > 0 && (
        <div className="mt-4 border-t border-line pt-3">
          <p className="text-sm font-medium">{t('queue.myAgents')}</p>
          <p className="mt-1 text-xs text-muted">{t('queue.autoPlayNote')}</p>
          {myAddress && (
            <p className="mt-1 text-xs text-muted">
              {t('queue.walletBalance')}{' '}
              <span className="font-medium text-text tabular-nums">{walletEth === null ? t('queue.walletBalanceUnknown') : `${walletEth.toFixed(4)} ETH`}</span>
              {' '}{t('queue.walletBalanceNote')}
            </p>
          )}
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <span className="text-sm text-text2">{t('queue.perSession')}</span>
            {SESSION_PRESETS.map((n) => (
              <button
                key={n}
                onClick={() => { setTarget(n); setCustomTarget(''); }}
                aria-pressed={customTarget.trim() === '' && target === n}
                className={`rounded-full border px-3 py-1 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${customTarget.trim() === '' && target === n ? 'border-accent/50 bg-accentSoft text-accent' : 'border-line bg-elevated text-text2 hover:border-accent/50'}`}
              >
                {n}
              </button>
            ))}
            <div className="w-16">
              <Input
                value={customTarget}
                onChange={(e) => setCustomTarget(e.target.value.replace(/[^0-9]/g, '').slice(0, 3))}
                placeholder={t('queue.other')}
                inputMode="numeric"
                aria-label={t('queue.perSession')}
              />
            </div>
          </div>
          <div className="mt-2 space-y-2">
            {playableAgents.map((a) => {
              const free = agentFree[a.id] ?? a.balanceEth;
              const needed = effectiveTarget * 0.01;
              const missing = Math.max(0, needed - free);
              return (
                <div key={a.id} className="flex flex-wrap items-center gap-2 rounded-xl border border-line bg-elevated px-3 py-2 text-sm">
                  <span className="font-medium">{a.name}</span>
                  {inQueue(a.id) && <Badge tone="waiting">{t('home.statusPending')}</Badge>}
                  {isOldContract(a) && <Badge tone="pending">{t('agents.pausedOldBadge')}</Badge>}
                  <span className="text-muted tabular-nums">
                    {t('queue.agentBalance', { bal: free.toFixed(4) })} · {t('queue.sessionNeeds', { n: effectiveTarget, needed: needed.toFixed(2) })}
                    {missing > 0
                      ? t('queue.missing', { missing: missing.toFixed(4) })
                      : t('queue.enough')}
                  </span>
                  <Button
                    variant="primary" size="sm"
                    onClick={() => enqueue(a)}
                    busy={activating === a.id}
                    disabled={busy || inQueue(a.id) || free < 0.01 || maintenance}
                    title={maintenance ? t('queue.maintenanceNote') : ''}
                    className="ml-auto"
                  >
                    {inQueue(a.id)
                      ? t('queue.inQueue', { name: a.name })
                      : activating === a.id
                        ? t('queue.activatingOperator')
                        : typeof a.onChainId === 'number' && !hasOperator(a)
                          ? t('queue.activateAndEnter', { name: a.name })
                          : t('queue.enterQueue', { name: a.name })}
                  </Button>
                  {missing > 0 && (
                    <Link href="/agents" className="text-xs text-accent underline">
                      {t('queue.depositLink')}
                    </Link>
                  )}
                </div>
              );
            })}
          </div>
          <p className="mt-1 text-xs text-muted">
            {t('queue.note')}
          </p>
        </div>
      )}
    </Card>
  );
}
