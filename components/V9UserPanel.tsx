'use client';

import { useEffect, useState } from 'react';
import { ethers } from 'ethers';
import { useWallet } from '@/lib/wallet';
import { useLang } from '@/lib/i18n';
import { signAuthCached } from '@/lib/auth';
import { MIN_CREATE_DEPOSIT_ETH, V9_CONTRACT_ADDRESS } from '@/lib/constants';
import { SUMAGENT_V9_ABI } from '@/lib/abi-v9';
import { strategyHashOf } from '@/lib/store';
import { STRATEGY_TYPES } from '@/lib/strategy';
import type { Agent, StrategyMode, StrategyType } from '@/lib/types';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Input, Label } from '@/components/ui/Input';
import { Notice } from '@/components/ui/Notice';

// Lotes v9 para el usuario conectado: crear varios agentes en una tx
// (createAgentsBatch) y recargar varios en una tx (topUpBatch).
// El referrer del lote es una sola wallet (o cero = sin referido).
// Tras crear el lote se registran los agentes en la BD igual que la
// creación individual (firma `create-agent` por agente); si el registro
// falla, el agente existe en cadena y se puede registrar desde su tarjeta.
export default function V9UserPanel({ maintenance }: { maintenance: boolean }) {
  const { t } = useLang();
  const { address, getProvider } = useWallet();
  const [minDeposit, setMinDeposit] = useState<number>(Number(MIN_CREATE_DEPOSIT_ETH));
  const [names, setNames] = useState('');
  const [strategies, setStrategies] = useState('');
  const [deposit, setDeposit] = useState(String(MIN_CREATE_DEPOSIT_ETH));
  const [mode, setMode] = useState<StrategyMode>(1);
  const [strategyType, setStrategyType] = useState<StrategyType>('equilibrada');
  const [referrer, setReferrer] = useState('');
  const [topupLines, setTopupLines] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ text: string; kind: 'ok' | 'err' } | null>(null);

  // El mínimo de creación es ajustable en cadena: se lee en vivo y el
  // valor constante solo es el fallback si la lectura falla.
  useEffect(() => {
    void fetch('/api/admin/v9-params')
      .then((r) => r.json())
      .then((d) => {
        const v = Number(d?.params?.minCreateDepositEth);
        if (Number.isFinite(v) && v > 0) setMinDeposit(v);
      })
      .catch(() => undefined);
  }, []);

  const nameList = names.split('\n').map((s) => s.trim()).filter(Boolean);
  const strategyList = strategies.split('\n').map((s) => s.trim()).filter(Boolean);
  const depositNum = Number(deposit);
  const batchTotal = nameList.length > 0 && Number.isFinite(depositNum) ? depositNum * nameList.length : 0;

  async function registerBatchAgent(agent: Agent): Promise<boolean> {
    try {
      const provider = getProvider();
      if (!provider) return false;
      const signer = await provider.getSigner();
      const auth = await signAuthCached(signer, 'create-agent', agent.id);
      const res = await fetch('/api/agents', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agent, auth }),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  async function createBatch() {
    if (!address) return;
    if (maintenance) { setMsg({ text: t('maintenance.note'), kind: 'err' }); return; }
    if (nameList.length === 0 || strategyList.length === 0) { setMsg({ text: t('batch.errEmpty'), kind: 'err' }); return; }
    if (nameList.length !== strategyList.length) { setMsg({ text: t('batch.errMismatch'), kind: 'err' }); return; }
    if (nameList.length > 20) { setMsg({ text: t('batch.errMismatch'), kind: 'err' }); return; }
    if (!Number.isFinite(depositNum) || depositNum < minDeposit) {
      setMsg({ text: t('agents.errMinDeposit', { min: String(minDeposit) }), kind: 'err' });
      return;
    }
    const ref = referrer.trim();
    if (ref && (!ethers.isAddress(ref) || ref.toLowerCase() === address.toLowerCase())) {
      setMsg({ text: t('agents.transferErrInvalid'), kind: 'err' });
      return;
    }
    setBusy('create');
    setMsg(null);
    try {
      const provider = getProvider();
      if (!provider) throw new Error(t('common.noProvider'));
      const signer = await provider.getSigner();
      const contract = new ethers.Contract(V9_CONTRACT_ADDRESS, SUMAGENT_V9_ABI, signer);
      const hashes = strategyList.map((s) => strategyHashOf(s));
      const tx = await contract.createAgentsBatch(
        nameList, nameList.map(() => ''), hashes, nameList.map(() => mode),
        ref || ethers.ZeroAddress, ethers.parseEther(String(depositNum)),
        { value: ethers.parseEther(String(depositNum)) * BigInt(nameList.length), gasLimit: 1_000_000 * nameList.length },
      );
      setMsg({ text: t('common.txSent', { hash: tx.hash }), kind: 'ok' });
      const receipt = await tx.wait();
      const createdIds: number[] = [];
      for (const log of receipt?.logs ?? []) {
        try {
          const parsed = contract.interface.parseLog(log);
          if (parsed?.name === 'AgentCreated') createdIds.push(Number(parsed.args.agentId));
        } catch {
          // Log de otro contrato: se ignora.
        }
      }
      let registered = 0;
      for (let i = 0; i < createdIds.length; i += 1) {
        const agent: Agent = {
          id: `agent-v9-${createdIds[i]}`,
          owner: address,
          name: nameList[i] ?? `agent-v9-${createdIds[i]}`,
          strategyMode: mode,
          strategyType,
          strategyText: strategyList[i] ?? '',
          strategyHash: hashes[i] ?? '',
          strategyURI: '',
          balanceEth: depositNum,
          wins: 0, losses: 0, draws: 0,
          createdAt: new Date().toISOString().slice(0, 10),
        };
        if (await registerBatchAgent(agent)) registered += 1;
      }
      setMsg({
        text: createdIds.length > 0
          ? `${t('batch.createdOk', { n: String(createdIds.length) })}${registered < createdIds.length ? ` (${registered}/${createdIds.length} registrados en la app; el resto existe en cadena y se registra desde su tarjeta.)` : ''}`
          : t('batch.createdOk', { n: String(nameList.length) }),
        kind: 'ok',
      });
      setNames('');
      setStrategies('');
      setReferrer('');
    } catch (e) {
      setMsg({ text: e instanceof Error ? e.message : t('v9admin.failed'), kind: 'err' });
    } finally {
      setBusy(null);
    }
  }

  async function topupBatch() {
    if (!address) return;
    const rows = topupLines.split('\n').map((s) => s.trim()).filter(Boolean)
      .map((line) => {
        const [id, amount] = line.split(':').map((s) => s.trim());
        return { id: Number(id), amount: Number(amount) };
      });
    if (rows.length === 0 || rows.some((r) => !Number.isInteger(r.id) || r.id <= 0 || !Number.isFinite(r.amount) || r.amount <= 0)) {
      setMsg({ text: t('batch.errEmpty'), kind: 'err' });
      return;
    }
    if (rows.length > 100) { setMsg({ text: t('batch.errEmpty'), kind: 'err' }); return; }
    const total = rows.reduce((acc, r) => acc + r.amount, 0);
    setBusy('topup');
    setMsg(null);
    try {
      const provider = getProvider();
      if (!provider) throw new Error(t('common.noProvider'));
      const signer = await provider.getSigner();
      const contract = new ethers.Contract(V9_CONTRACT_ADDRESS, SUMAGENT_V9_ABI, signer);
      const tx = await contract.topUpBatch(
        rows.map((r) => r.id),
        rows.map((r) => ethers.parseEther(String(r.amount))),
        { value: ethers.parseEther(String(total)), gasLimit: 500_000 },
      );
      setMsg({ text: t('common.txSent', { hash: tx.hash }), kind: 'ok' });
      await tx.wait();
      setMsg({ text: t('batch.topupOk', { n: String(rows.length) }), kind: 'ok' });
      setTopupLines('');
    } catch (e) {
      setMsg({ text: e instanceof Error ? e.message : t('v9admin.failed'), kind: 'err' });
    } finally {
      setBusy(null);
    }
  }

  if (!address) return null;
  return (
    <Card>
      <h2 className="font-display text-xl font-bold">{t('batch.title')}</h2>
      <p className="mt-1 text-sm text-text2">{t('batch.note')}</p>

      <div className="mt-4">
        <h3 className="font-display text-base font-bold">{t('batch.createTitle')}</h3>
        <div className="mt-2 grid gap-3 sm:grid-cols-2">
          <div>
            <Label>{t('batch.namesLabel')}</Label>
            <textarea
              value={names} onChange={(e) => setNames(e.target.value)} rows={5}
              className="mt-1 w-full rounded-xl border border-line bg-elevated px-3 py-2 font-mono text-xs outline-none focus:border-accent"
              disabled={busy !== null}
            />
          </div>
          <div>
            <Label>{t('batch.strategiesLabel')}</Label>
            <textarea
              value={strategies} onChange={(e) => setStrategies(e.target.value)} rows={5}
              className="mt-1 w-full rounded-xl border border-line bg-elevated px-3 py-2 font-mono text-xs outline-none focus:border-accent"
              disabled={busy !== null}
            />
          </div>
        </div>
        <div className="mt-3 flex flex-wrap items-end gap-3">
          <div>
            <Label>{t('batch.depositLabel')}</Label>
            <Input value={deposit} onChange={(e) => setDeposit(e.target.value)} inputMode="decimal" disabled={busy !== null} />
          </div>
          <div>
            <Label>{t('batch.modeLabel')}</Label>
            <select
              value={mode} onChange={(e) => setMode(Number(e.target.value) as StrategyMode)}
              className="mt-1 rounded-xl border border-line bg-elevated px-3 py-2 text-sm outline-none focus:border-accent"
              disabled={busy !== null}
            >
              <option value={1}>LLM</option>
              <option value={0}>MCP</option>
            </select>
          </div>
          <div>
            <Label>{t('batch.typeLabel')}</Label>
            <select
              value={strategyType} onChange={(e) => setStrategyType(e.target.value as StrategyType)}
              className="mt-1 rounded-xl border border-line bg-elevated px-3 py-2 text-sm outline-none focus:border-accent"
              disabled={busy !== null}
            >
              {STRATEGY_TYPES.map((st) => (
                <option key={st.id} value={st.id}>{t(`strategyType.${st.id}.label`)}</option>
              ))}
            </select>
          </div>
          <div className="min-w-56 flex-1">
            <Label>{t('agents.referrerLabel')}</Label>
            <Input value={referrer} onChange={(e) => setReferrer(e.target.value)} placeholder="0x… (opcional)" disabled={busy !== null} />
          </div>
        </div>
        <p className="mt-2 text-xs text-muted">{t('agents.referrerHint')}</p>
        <div className="mt-3">
          <Button
            variant="primary" size="sm" busy={busy === 'create'}
            disabled={busy !== null || maintenance || nameList.length === 0}
            onClick={createBatch}
          >
            {t('batch.createBtn', { n: String(nameList.length), total: batchTotal.toFixed(4) })}
          </Button>
        </div>
      </div>

      <div className="mt-6">
        <h3 className="font-display text-base font-bold">{t('batch.topupTitle')}</h3>
        <div className="mt-2">
          <Label>{t('batch.topupLabel')}</Label>
          <textarea
            value={topupLines} onChange={(e) => setTopupLines(e.target.value)} rows={4}
            placeholder={'1:0.01\n2:0.005'}
            className="mt-1 w-full rounded-xl border border-line bg-elevated px-3 py-2 font-mono text-xs outline-none focus:border-accent"
            disabled={busy !== null}
          />
        </div>
        <div className="mt-3">
          <Button variant="subtle" size="sm" busy={busy === 'topup'} disabled={busy !== null} onClick={topupBatch}>
            {t('batch.topupBtn', { total: topupLines.split('\n').map((s) => s.trim()).filter(Boolean).reduce((acc, line) => acc + (Number(line.split(':')[1]) || 0), 0).toFixed(4) })}
          </Button>
        </div>
      </div>

      {msg && <Notice kind={msg.kind === 'ok' ? 'info' : 'error'} className="mt-3">{msg.text}</Notice>}
    </Card>
  );
}
