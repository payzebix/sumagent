'use client';

import { useState } from 'react';
import { ethers } from 'ethers';
import { useWallet } from '@/lib/wallet';
import { useLang } from '@/lib/i18n';
import { RELAYER_ADDRESS, SEPOLIA_RPC_URL, V9_CONTRACT_ADDRESS } from '@/lib/constants';
import { SUMAGENT_V9_ABI } from '@/lib/abi-v9';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Input, Label } from '@/components/ui/Input';
import { Notice } from '@/components/ui/Notice';

// Torneos v9 (MVP): eliminatoria simple. El dueño del contrato crea el
// torneo con 2–64 agentes (potencia de 2, todos deben ser suyos); las
// partidas se abren con createTournamentMatch (firma el dueño u operador
// del agente X) y se juegan como una partida normal — apuesta, timeout,
// escrow y auditoría —; al liquidarse, el dueño registra el ganador final
// con recordTournamentResult. Un empate NO se puede registrar (el contrato
// lo rechaza): ese emparejamiento se repite con una partida nueva.
type TournamentView = {
  id: number;
  agents: number[];
  round: number;
  winnerAgent: number;
  finished: boolean;
  cancelled: boolean;
  alive: number[];
  winners: number[];
};

function parseIds(text: string): number[] {
  return text.split(',').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n > 0);
}

export default function TorneosPage() {
  const { t } = useLang();
  const { address, isSepolia, connect, getProvider } = useWallet();
  const [createIds, setCreateIds] = useState('');
  const [viewId, setViewId] = useState('');
  const [view, setView] = useState<TournamentView | null>(null);
  const [pairX, setPairX] = useState('');
  const [pairO, setPairO] = useState('');
  const [recordMatch, setRecordMatch] = useState('');
  const [recordWinner, setRecordWinner] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ text: string; kind: 'ok' | 'err' } | null>(null);

  const isOwnerAdmin = !!address && address.toLowerCase() === RELAYER_ADDRESS.toLowerCase();

  async function withSigner() {
    const provider = getProvider();
    if (!provider) throw new Error(t('common.noProvider'));
    const signer = await provider.getSigner();
    return new ethers.Contract(V9_CONTRACT_ADDRESS, SUMAGENT_V9_ABI, signer);
  }

  async function sendTx(label: string, run: (c: ethers.Contract) => Promise<ethers.TransactionResponse>, after?: (receipt: ethers.TransactionReceipt | null, c: ethers.Contract) => void) {
    setBusy(label);
    setMsg(null);
    try {
      const contract = await withSigner();
      const tx = await run(contract);
      setMsg({ text: t('common.txSent', { hash: tx.hash }), kind: 'ok' });
      const receipt = await tx.wait();
      if (after) after(receipt, contract);
      return receipt;
    } catch (e) {
      setMsg({ text: e instanceof Error ? e.message : t('v9admin.failed'), kind: 'err' });
      return null;
    } finally {
      setBusy(null);
    }
  }

  async function createTournament() {
    const ids = parseIds(createIds);
    const isPow2 = ids.length >= 2 && ids.length <= 64 && (ids.length & (ids.length - 1)) === 0;
    if (!isPow2) { setMsg({ text: t('tourney.agentsLabel'), kind: 'err' }); return; }
    await sendTx('create', (c) => c.createTournament(ids, { gasLimit: 1_000_000 }), (receipt, contract) => {
      let tid: number | undefined;
      for (const log of receipt?.logs ?? []) {
        try {
          const parsed = contract.interface.parseLog(log);
          if (parsed?.name === 'TournamentCreated') { tid = Number(parsed.args.tournamentId); break; }
        } catch {
          // Log de otro contrato: se ignora.
        }
      }
      setMsg({ text: typeof tid === 'number' ? t('tourney.createdOk', { id: String(tid) }) : t('v9admin.saved'), kind: 'ok' });
      if (typeof tid === 'number') { setViewId(String(tid)); void loadTournament(tid); }
    });
  }

  async function loadTournament(tid?: number) {
    const id = tid ?? Number(viewId);
    if (!Number.isInteger(id) || id <= 0) { setMsg({ text: t('tourney.idLabel'), kind: 'err' }); return; }
    setBusy('load');
    setMsg(null);
    try {
      const provider = new ethers.JsonRpcProvider(SEPOLIA_RPC_URL);
      const contract = new ethers.Contract(V9_CONTRACT_ADDRESS, SUMAGENT_V9_ABI, provider);
      const [info, alive, winners] = await Promise.all([
        contract.getTournament(id),
        contract.getTournamentAlive(id),
        contract.getTournamentWinners(id),
      ]);
      const agents = (info.agents_ as bigint[]).map(Number);
      if (agents.length === 0) { setView(null); setMsg({ text: t('tourney.notFound'), kind: 'err' }); return; }
      setView({
        id,
        agents,
        round: Number(info.round),
        winnerAgent: Number(info.winnerAgent),
        finished: Boolean(info.finished),
        cancelled: Boolean(info.cancelled),
        alive: (alive as bigint[]).map(Number),
        winners: (winners as bigint[]).map(Number),
      });
    } catch {
      setView(null);
      setMsg({ text: t('tourney.notFound'), kind: 'err' });
    } finally {
      setBusy(null);
    }
  }

  async function createPair() {
    if (!view) return;
    const x = Number(pairX);
    const o = Number(pairO);
    if (!Number.isInteger(x) || x <= 0 || !Number.isInteger(o) || o <= 0 || x === o) {
      setMsg({ text: t('tourney.pairNote'), kind: 'err' });
      return;
    }
    await sendTx('pair', (c) => c.createTournamentMatch(view.id, x, o, { gasLimit: 1_000_000 }), (receipt, contract) => {
      let mid: number | undefined;
      for (const log of receipt?.logs ?? []) {
        try {
          const parsed = contract.interface.parseLog(log);
          if (parsed?.name === 'MatchCreated') { mid = Number(parsed.args.matchId); break; }
        } catch {
          // Log de otro contrato: se ignora.
        }
      }
      setMsg({ text: typeof mid === 'number' ? t('tourney.pairOk', { id: String(mid) }) : t('v9admin.saved'), kind: 'ok' });
      if (typeof mid === 'number') setRecordMatch(String(mid));
    });
  }

  async function recordResult() {
    if (!view) return;
    const matchId = Number(recordMatch);
    const winner = Number(recordWinner);
    if (!Number.isInteger(matchId) || matchId <= 0 || !Number.isInteger(winner) || winner <= 0) {
      setMsg({ text: t('tourney.recordTitle'), kind: 'err' });
      return;
    }
    await sendTx('record', (c) => c.recordTournamentResult(view.id, matchId, winner, { gasLimit: 300_000 }), () => {
      setMsg({ text: t('tourney.recordOk'), kind: 'ok' });
      void loadTournament(view.id);
    });
  }

  async function cancelTournament() {
    if (!view) return;
    await sendTx('cancel', (c) => c.cancelTournament(view.id, { gasLimit: 200_000 }), () => {
      setMsg({ text: t('tourney.cancelOk'), kind: 'ok' });
      void loadTournament(view.id);
    });
  }

  return (
    <div className="space-y-6 animate-fade-up">
      <section>
        <h1 className="font-display text-3xl font-bold tracking-tight sm:text-4xl">{t('tourney.title')}</h1>
        <p className="mt-2 max-w-2xl text-sm leading-relaxed text-text2">{t('tourney.intro')}</p>
      </section>

      {!address && (
        <Card>
          <Button variant="primary" onClick={() => void connect()}>{t('agents.connectWallet')}</Button>
        </Card>
      )}

      {address && !isSepolia && (
        <Notice kind="error">{t('agents.errNotSepolia')}</Notice>
      )}

      {isOwnerAdmin && (
        <Card>
          <h2 className="font-display text-xl font-bold">{t('tourney.createTitle')}</h2>
          <p className="mt-1 text-sm text-text2">{t('tourney.intro')}</p>
          <div className="mt-3">
            <Label>{t('tourney.agentsLabel')}</Label>
            <Input value={createIds} onChange={(e) => setCreateIds(e.target.value)} placeholder="1, 2, 3, 4" disabled={busy !== null} />
          </div>
          <div className="mt-3">
            <Button variant="primary" size="sm" busy={busy === 'create'} disabled={busy !== null || !isSepolia}
              onClick={createTournament}
            >
              {t('tourney.createBtn', { n: String(parseIds(createIds).length) })}
            </Button>
          </div>
        </Card>
      )}

      <Card>
        <h2 className="font-display text-xl font-bold">{t('tourney.viewTitle')}</h2>
        <div className="mt-3 flex flex-wrap items-end gap-2">
          <div className="min-w-40 flex-1">
            <Label>{t('tourney.idLabel')}</Label>
            <Input value={viewId} onChange={(e) => setViewId(e.target.value)} inputMode="numeric" disabled={busy !== null} />
          </div>
          <Button variant="subtle" size="sm" busy={busy === 'load'} disabled={busy !== null} onClick={() => loadTournament()}>
            {t('tourney.loadBtn')}
          </Button>
        </div>
        {view && (
          <div className="mt-4 space-y-2 text-sm">
            <p><strong>{t('tourney.round', { n: String(view.round) })}</strong>
              {view.finished && ` · ${t('tourney.finished')}`}
              {view.cancelled && ` · ${t('tourney.cancelled')}`}
            </p>
            {view.winnerAgent > 0 && <p>{t('tourney.champion', { id: String(view.winnerAgent) })}</p>}
            <p>{t('tourney.alive')}: {view.alive.join(', ') || '—'}</p>
            <p>{t('tourney.winners')}: {view.winners.join(', ') || '—'}</p>
            <p className="text-xs text-muted">Agentes: {view.agents.join(', ')}</p>
          </div>
        )}
      </Card>

      {view && !view.finished && !view.cancelled && (
        <>
          <Card>
            <h2 className="font-display text-xl font-bold">{t('tourney.pairTitle')}</h2>
            <p className="mt-1 text-sm text-text2">{t('tourney.pairNote')}</p>
            <div className="mt-3 flex flex-wrap items-end gap-2">
              <div>
                <Label>Agente X</Label>
                <Input value={pairX} onChange={(e) => setPairX(e.target.value)} inputMode="numeric" disabled={busy !== null} />
              </div>
              <div>
                <Label>Agente O</Label>
                <Input value={pairO} onChange={(e) => setPairO(e.target.value)} inputMode="numeric" disabled={busy !== null} />
              </div>
              <Button variant="primary" size="sm" busy={busy === 'pair'} disabled={busy !== null || !isSepolia} onClick={createPair}>
                {t('tourney.pairBtn')}
              </Button>
            </div>
          </Card>

          {isOwnerAdmin && (
            <Card>
              <h2 className="font-display text-xl font-bold">{t('tourney.recordTitle')}</h2>
              <div className="mt-3 flex flex-wrap items-end gap-2">
                <div>
                  <Label>{t('tourney.matchLabel')}</Label>
                  <Input value={recordMatch} onChange={(e) => setRecordMatch(e.target.value)} inputMode="numeric" disabled={busy !== null} />
                </div>
                <div>
                  <Label>{t('tourney.winnerLabel')}</Label>
                  <Input value={recordWinner} onChange={(e) => setRecordWinner(e.target.value)} inputMode="numeric" disabled={busy !== null} />
                </div>
                <Button variant="primary" size="sm" busy={busy === 'record'} disabled={busy !== null || !isSepolia} onClick={recordResult}>
                  {t('tourney.recordBtn')}
                </Button>
              </div>
              <div className="mt-4">
                <Button variant="ghost" size="sm" busy={busy === 'cancel'} disabled={busy !== null || !isSepolia} onClick={cancelTournament}>
                  {t('tourney.cancelBtn')}
                </Button>
              </div>
            </Card>
          )}
        </>
      )}

      {msg && <Notice kind={msg.kind === 'ok' ? 'info' : 'error'}>{msg.text}</Notice>}
    </div>
  );
}
