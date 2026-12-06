'use client';

import { useCallback, useEffect, useState } from 'react';
import { ethers } from 'ethers';
import { useWallet } from '@/lib/wallet';
import { useLang } from '@/lib/i18n';
import { signAuthCached } from '@/lib/auth';
import { SEPOLIA_RPC_URL, V9_CONTRACT_ADDRESS } from '@/lib/constants';
import { SUMAGENT_V9_ABI } from '@/lib/abi-v9';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Input, Label } from '@/components/ui/Input';
import { Notice } from '@/components/ui/Notice';

type V9Params = {
  minCreateDepositEth: string;
  matchStakeEth: string;
  maxDailyMatches: number;
  maxAgentsPerOwnerPerDay: number;
  feeBps: number;
  moveTimeoutSec: number;
  escrowDurationSec: number;
  referralBonusBps: number;
  newGamesPaused: boolean;
  allowlistEnabled: boolean;
  totalReferralOwedEth: string;
  feeBalanceEth: string;
  owner: string;
};

type SetterDef =
  | { kind: 'setMinCreateDeposit' | 'setMatchStake'; field: 'minCreateDepositEth' | 'matchStakeEth'; label: string; input: 'eth' }
  | { kind: 'setMaxDailyMatches' | 'setMaxAgentsPerOwnerPerDay' | 'setFeeBps' | 'setMoveTimeout' | 'setEscrowDuration' | 'setReferralBonusBps'; field: 'maxDailyMatches' | 'maxAgentsPerOwnerPerDay' | 'feeBps' | 'moveTimeoutSec' | 'escrowDurationSec' | 'referralBonusBps'; label: string; input: 'int' };

const SETTERS: SetterDef[] = [
  { kind: 'setMinCreateDeposit', field: 'minCreateDepositEth', label: 'v9admin.minDeposit', input: 'eth' },
  { kind: 'setMatchStake', field: 'matchStakeEth', label: 'v9admin.stake', input: 'eth' },
  { kind: 'setMaxDailyMatches', field: 'maxDailyMatches', label: 'v9admin.maxDaily', input: 'int' },
  { kind: 'setMaxAgentsPerOwnerPerDay', field: 'maxAgentsPerOwnerPerDay', label: 'v9admin.maxAgentsDay', input: 'int' },
  { kind: 'setFeeBps', field: 'feeBps', label: 'v9admin.feeBps', input: 'int' },
  { kind: 'setMoveTimeout', field: 'moveTimeoutSec', label: 'v9admin.moveTimeout', input: 'int' },
  { kind: 'setEscrowDuration', field: 'escrowDurationSec', label: 'v9admin.escrow', input: 'int' },
  { kind: 'setReferralBonusBps', field: 'referralBonusBps', label: 'v9admin.referralBps', input: 'int' },
];

// Panel admin de v9 (solo se renderiza cuando la wallet conectada es el
// dueño del contrato). Cada cambio son 2 pasos: (1) POST /api/admin/v9-params
// verifica la firma EIP-191 y valida el valor; (2) la UI envía la tx del
// setter con la wallet del dueño (el servidor no tiene su clave).
export default function V9AdminPanel() {
  const { t } = useLang();
  const { address, getProvider } = useWallet();
  const [params, setParams] = useState<V9Params | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ text: string; kind: 'ok' | 'err' } | null>(null);
  const [values, setValues] = useState<Record<string, string>>({});
  const [allowAddr, setAllowAddr] = useState('');
  const [allowBatch, setAllowBatch] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(false);
    try {
      const res = await fetch('/api/admin/v9-params');
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.params) throw new Error(String(data?.error || `HTTP ${res.status}`));
      setParams(data.params as V9Params);
      const p = data.params as V9Params;
      setValues({
        setMinCreateDeposit: p.minCreateDepositEth,
        setMatchStake: p.matchStakeEth,
        setMaxDailyMatches: String(p.maxDailyMatches),
        setMaxAgentsPerOwnerPerDay: String(p.maxAgentsPerOwnerPerDay),
        setFeeBps: String(p.feeBps),
        setMoveTimeout: String(p.moveTimeoutSec),
        setEscrowDuration: String(p.escrowDurationSec),
        setReferralBonusBps: String(p.referralBonusBps),
      });
    } catch {
      setLoadError(true);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  async function sendSetter(kind: string, body: Record<string, unknown>, run: (c: ethers.Contract) => Promise<ethers.TransactionResponse>) {
    if (!address) return;
    setBusy(kind);
    setMsg(null);
    try {
      const provider = getProvider();
      if (!provider) throw new Error(t('common.noProvider'));
      const signer = await provider.getSigner();
      const auth = await signAuthCached(signer, 'admin-v9-params', 'admin');
      const res = await fetch('/api/admin/v9-params', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind, ...body, auth }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(String(data?.error || `HTTP ${res.status}`));
      const contract = new ethers.Contract(V9_CONTRACT_ADDRESS, SUMAGENT_V9_ABI, signer);
      const tx = await run(contract);
      setMsg({ text: t('common.txSent', { hash: tx.hash }), kind: 'ok' });
      await tx.wait();
      setMsg({ text: t('v9admin.saved'), kind: 'ok' });
      await load();
    } catch (e) {
      setMsg({ text: e instanceof Error ? e.message : t('v9admin.failed'), kind: 'err' });
    } finally {
      setBusy(null);
    }
  }

  function saveSetter(def: SetterDef) {
    const raw = (values[def.kind] ?? '').trim();
    if (def.input === 'eth') {
      if (!raw || Number.isNaN(Number(raw)) || Number(raw) <= 0) {
        setMsg({ text: t('v9admin.failed'), kind: 'err' });
        return;
      }
      const valueWei = ethers.parseEther(raw);
      void sendSetter(def.kind, { valueEth: raw }, (c) => c[def.kind](valueWei, { gasLimit: 200_000 }));
    } else {
      const value = Number(raw);
      if (!Number.isInteger(value)) {
        setMsg({ text: t('v9admin.failed'), kind: 'err' });
        return;
      }
      void sendSetter(def.kind, { value }, (c) => c[def.kind](value, { gasLimit: 200_000 }));
    }
  }

  function togglePause(next: boolean) {
    void sendSetter('setNewGamesPaused', { enabled: next }, (c) => c.setNewGamesPaused(next, { gasLimit: 200_000 }));
  }

  function toggleAllowlist(next: boolean) {
    void sendSetter('setAllowlistEnabled', { enabled: next }, (c) => c.setAllowlistEnabled(next, { gasLimit: 200_000 }));
  }

  function allowOne(allowed: boolean) {
    const account = allowAddr.trim();
    if (!ethers.isAddress(account)) {
      setMsg({ text: t('agents.transferErrInvalid'), kind: 'err' });
      return;
    }
    void sendSetter('setAllowed', { account, allowed }, (c) => c.setAllowed(account, allowed, { gasLimit: 200_000 }));
  }

  function allowBatchGo() {
    const accounts = allowBatch.split('\n').map((s) => s.trim()).filter(Boolean);
    if (accounts.length === 0 || accounts.length > 500 || !accounts.every((a) => ethers.isAddress(a))) {
      setMsg({ text: t('agents.transferErrInvalid'), kind: 'err' });
      return;
    }
    void sendSetter('setAllowedBatch', { accounts, allowed: true }, (c) => c.setAllowedBatch(accounts, true, { gasLimit: 2_000_000 }));
  }

  return (
    <Card>
      <h2 className="font-display text-xl font-bold">{t('v9admin.title')}</h2>
      <p className="mt-1 text-sm text-text2">{t('v9admin.note')}</p>
      {loading && <p className="mt-3 text-sm text-muted">{t('common.loading')}</p>}
      {loadError && <Notice kind="error" className="mt-3">{t('v9admin.loadError')}</Notice>}
      {params && (
        <>
          <div className="mt-4 space-y-3">
            {SETTERS.map((def) => (
              <div key={def.kind} className="flex flex-wrap items-end gap-2">
                <div className="min-w-56 flex-1">
                  <Label>{t(def.label)}</Label>
                  <p className="text-xs text-muted">
                    {t('common.current')}: {String(params[def.field])}
                    {def.input === 'eth' ? ' ETH' : ''}
                  </p>
                  <Input
                    value={values[def.kind] ?? ''}
                    onChange={(e) => setValues((v) => ({ ...v, [def.kind]: e.target.value }))}
                    inputMode="decimal"
                    disabled={busy !== null}
                  />
                </div>
                <Button variant="subtle" size="sm" busy={busy === def.kind} disabled={busy !== null} onClick={() => saveSetter(def)}>
                  {t('v9admin.saveBtn')}
                </Button>
              </div>
            ))}
          </div>

          <div className="mt-6">
            <h3 className="font-display text-base font-bold">{t('v9admin.pauseTitle')}</h3>
            <p className="mt-1 text-sm text-text2">{t('v9admin.pauseNote')}</p>
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <Button
                variant={params.newGamesPaused ? 'primary' : 'subtle'}
                size="sm" busy={busy === 'setNewGamesPaused'} disabled={busy !== null}
                onClick={() => togglePause(!params.newGamesPaused)}
              >
                {params.newGamesPaused ? t('v9admin.pauseDisable') : t('v9admin.pauseEnable')}
              </Button>
              <span className="text-sm font-medium">{params.newGamesPaused ? t('v9admin.pauseOn') : t('v9admin.pauseOff')}</span>
            </div>
          </div>

          <div className="mt-6">
            <h3 className="font-display text-base font-bold">{t('v9admin.allowTitle')}</h3>
            <p className="mt-1 text-sm text-text2">{t('v9admin.allowNote')}</p>
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <Button
                variant={params.allowlistEnabled ? 'primary' : 'subtle'}
                size="sm" busy={busy === 'setAllowlistEnabled'} disabled={busy !== null}
                onClick={() => toggleAllowlist(!params.allowlistEnabled)}
              >
                {params.allowlistEnabled ? t('v9admin.allowDisable') : t('v9admin.allowEnable')}
              </Button>
              <span className="text-sm font-medium">{params.allowlistEnabled ? t('v9admin.allowOn') : t('v9admin.allowOff')}</span>
            </div>
            <div className="mt-3 flex flex-wrap items-end gap-2">
              <div className="min-w-56 flex-1">
                <Label>{t('v9admin.allowAddr')}</Label>
                <Input value={allowAddr} onChange={(e) => setAllowAddr(e.target.value)} placeholder="0x…" disabled={busy !== null} />
              </div>
              <Button variant="subtle" size="sm" busy={busy === 'setAllowed'} disabled={busy !== null} onClick={() => allowOne(true)}>{t('v9admin.allowAdd')}</Button>
              <Button variant="ghost" size="sm" busy={busy === 'setAllowed'} disabled={busy !== null} onClick={() => allowOne(false)}>{t('v9admin.allowRemove')}</Button>
            </div>
            <div className="mt-3">
              <Label>{t('v9admin.allowBatch')}</Label>
              <textarea
                value={allowBatch} onChange={(e) => setAllowBatch(e.target.value)} rows={3}
                className="mt-1 w-full rounded-xl border border-line bg-elevated px-3 py-2 font-mono text-xs outline-none focus:border-accent"
                disabled={busy !== null}
              />
              <div className="mt-2">
                <Button variant="subtle" size="sm" busy={busy === 'setAllowedBatch'} disabled={busy !== null} onClick={allowBatchGo}>{t('v9admin.allowBatchBtn')}</Button>
              </div>
            </div>
          </div>

          <div className="mt-6">
            <h3 className="font-display text-base font-bold">{t('v9admin.feeTitle')}</h3>
            <p className="mt-1 text-sm text-text2">{t('v9admin.feeBalance', { bal: params.feeBalanceEth })}</p>
            <p className="mt-1 text-sm text-text2">{t('v9admin.referralOwed', { bal: params.totalReferralOwedEth })}</p>
          </div>
        </>
      )}
      {msg && <Notice kind={msg.kind === 'ok' ? 'info' : 'error'} className="mt-3">{msg.text}</Notice>}
      <p className="mt-3 text-xs text-muted">
        {t('common.contract')}: {V9_CONTRACT_ADDRESS} · {t('common.owner')}: {params?.owner ?? '…'}
      </p>
    </Card>
  );
}

// Referral rewards of the connected wallet (any user, not just the owner):
// reads referralRewards(address) on v9 and withdraws with withdrawReferralRewards().
export function V9ReferralRewards() {
  const { t } = useLang();
  const { address, getProvider } = useWallet();
  const [rewards, setRewards] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ text: string; kind: 'ok' | 'err' } | null>(null);

  const load = useCallback(async () => {
    if (!address) { setRewards(null); return; }
    try {
      const provider = new ethers.JsonRpcProvider(SEPOLIA_RPC_URL);
      const contract = new ethers.Contract(V9_CONTRACT_ADDRESS, SUMAGENT_V9_ABI, provider);
      const value: bigint = await contract.referralRewards(address);
      setRewards(ethers.formatEther(value));
    } catch {
      setRewards(null);
    }
  }, [address]);

  useEffect(() => { void load(); }, [load]);

  async function withdraw() {
    if (!address) return;
    setBusy(true);
    setMsg(null);
    try {
      const provider = getProvider();
      if (!provider) throw new Error(t('common.noProvider'));
      const signer = await provider.getSigner();
      const contract = new ethers.Contract(V9_CONTRACT_ADDRESS, SUMAGENT_V9_ABI, signer);
      const tx = await contract.withdrawReferralRewards({ gasLimit: 300_000 });
      setMsg({ text: t('common.txSent', { hash: tx.hash }), kind: 'ok' });
      await tx.wait();
      setMsg({ text: t('v9admin.saved'), kind: 'ok' });
      await load();
    } catch (e) {
      setMsg({ text: e instanceof Error ? e.message : t('v9admin.failed'), kind: 'err' });
    } finally {
      setBusy(false);
    }
  }

  if (!address) return null;
  return (
    <Card>
      <h2 className="font-display text-xl font-bold">{t('v9admin.rewardsTitle')}</h2>
      <p className="mt-1 text-sm text-text2">{t('v9admin.rewardsNote')}</p>
      <p className="mt-3 text-sm font-medium">
        {rewards === null ? t('common.loading') : Number(rewards) > 0
          ? t('v9admin.rewardsBalance', { bal: rewards })
          : t('v9admin.noRewards')}
      </p>
      {rewards !== null && Number(rewards) > 0 && (
        <div className="mt-3">
          <Button variant="primary" size="sm" busy={busy} onClick={withdraw}>{t('v9admin.withdrawRewards')}</Button>
        </div>
      )}
      {msg && <Notice kind={msg.kind === 'ok' ? 'info' : 'error'} className="mt-3">{msg.text}</Notice>}
    </Card>
  );
}
