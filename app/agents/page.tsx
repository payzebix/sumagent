'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ethers } from 'ethers';
import { useWallet } from '@/lib/wallet';
import { abiFor, isV9Contract, resolveContractAddress } from '@/lib/contract';
import {
  CONTRACT_ADDRESS, CONTRACT_DEPLOYED, CONTRACT_VERSION,
  LLM_MIN_CREATE_DEPOSIT_ETH, MATCH_STAKE_ETH, MAX_REGENERATIONS_PER_DAY, MIN_CREATE_DEPOSIT_ETH,
  llmRelayerForAgent, isLlmRelayer, modeMaxAgentsPerDay, modeMinCreateDepositEth, RELAYER_ADDRESS, SEPOLIA_RPC_URL,
} from '@/lib/constants';
import { startOfTodayCaracasISO, todayCaracas } from '@/lib/dates';
import { randomAgentName, isValidAgentName } from '@/lib/names';
import { promptForStrategyType, STRATEGY_TYPES } from '@/lib/strategy';
import { buildMcpPrompt } from '@/lib/mcp-prompt';
import type { StrategyValidation } from '@/lib/strategy';
import { supabase, SUPABASE_CONFIGURED } from '@/lib/supabase';
import { signAuthCached } from '@/lib/auth';
import {
  allAgents, fetchAgentsFromSupabase, loadLocalAgents, removeLocalAgent,
  saveLocalAgent, shortAddress, strategyHashOf,
} from '@/lib/store';
import type { Agent, StrategyMode, StrategyType } from '@/lib/types';
import ContractBanner from '@/components/ContractBanner';
import { ContractBadge } from '@/components/ContractBadge';
import QueuePanel from '@/components/QueuePanel';
import V9AdminPanel, { V9ReferralRewards } from '@/components/V9AdminPanel';
import V9UserPanel from '@/components/V9UserPanel';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { EmptyState } from '@/components/ui/EmptyState';
import { Input, Label } from '@/components/ui/Input';
import { Modal } from '@/components/ui/Modal';
import { Notice } from '@/components/ui/Notice';
import { Skeleton } from '@/components/ui/Skeleton';
import { Stat } from '@/components/ui/Stat';
import { Tabs } from '@/components/ui/Tabs';
import { useLang } from '@/lib/i18n';

interface ChainState {
  balanceEth: number;
  freeEth: number;
  wins: number;
  losses: number;
  draws: number;
  active: boolean;
  closed: boolean;
  inMatch: boolean;
  /** Operador en cadena (v5): el relayer si el auto-juego está activo. */
  operator: string | null;
  /** Referrer en cadena (v9): quien refirió a este agente (null si ninguno). */
  referrer?: string | null;
}

/** Caja con el prompt MCP copiable (formulario de creación y tarjeta del agente). */
function McpPromptBox({ prompt, compact }: { prompt: string; compact?: boolean }) {
  const { t } = useLang();
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(prompt);
    } catch {
      // Fallback sin Clipboard API: selección + execCommand.
      const ta = document.createElement('textarea');
      ta.value = prompt;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
    }
    setCopied(true);
    window.setTimeout(() => setCopied(false), 2000);
  }
  return (
    <div>
      {!compact && (
        <>
          <span className="text-sm font-medium">{t('agents.mcpPromptTitle')}</span>
          <p className="mt-1 text-xs text-muted">{t('agents.mcpPromptHint')}</p>
        </>
      )}
      <textarea
        value={prompt} readOnly rows={compact ? 8 : 12}
        className="mt-1 w-full rounded-md border border-line bg-elevated px-3 py-2 font-mono text-xs outline-none focus:border-accent"
      />
      <div className="mt-2">
        <Button variant="subtle" size="sm" onClick={copy}>
          {copied ? t('agents.copied') : t('agents.copyPrompt')}
        </Button>
      </div>
    </div>
  );
}

export default function AgentsPage() {
  const { address, isSepolia, connect, getProvider } = useWallet();
  const { t, lang } = useLang();
  const [agents, setAgents] = useState<Agent[]>(() => allAgents());
  const [name, setName] = useState('');
  const [mode, setMode] = useState<StrategyMode>(1);
  const [strategyType, setStrategyType] = useState<StrategyType>('equilibrada');
  const [strategy, setStrategy] = useState('');
  const [deposit, setDeposit] = useState(MIN_CREATE_DEPOSIT_ETH);
  // Referrer opcional (v9): wallet que refirió al creador; cobra el bono
  // del depósito. Vacío = sin referido.
  const [referrer, setReferrer] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Id estable del borrador: la regeneración se cuenta por agente y por día.
  const [draftId] = useState(() => `draft-${Date.now()}`);
  const [regen, setRegen] = useState({ used: 0, remaining: MAX_REGENERATIONS_PER_DAY, server: true });
  const [agentsToday, setAgentsToday] = useState(0);
  const [walletEth, setWalletEth] = useState<number | null>(null);
  const [validation, setValidation] = useState<StrategyValidation | null>(null);
  const [validating, setValidating] = useState(false);
  // Estado en cadena por agente (saldo real, eficacia real, activo/cerrado).
  const [chain, setChain] = useState<Record<string, ChainState>>({});
  const [chainLoading, setChainLoading] = useState(false);
  const [topUpAmount, setTopUpAmount] = useState<Record<string, string>>({});
  const [cardBusy, setCardBusy] = useState<string | null>(null);
  const [cardMsg, setCardMsg] = useState<{ id: string; text: string; kind: 'ok' | 'err' } | null>(null);
  const [confirmClose, setConfirmClose] = useState<string | null>(null);
  // Transferencia (v9): destino por agente + confirmación por modal.
  const [transferTo, setTransferTo] = useState<Record<string, string>>({});
  const [confirmTransfer, setConfirmTransfer] = useState<string | null>(null);
  // Modo actualización programada (GET público, sondeo cada 60 s).
  const [maintenance, setMaintenance] = useState(false);
  // Mantenimiento propio de MCP (GET público, mismo sondeo): pausa solo lo MCP.
  const [mcpMaintenance, setMcpMaintenance] = useState(false);
  // Admin (solo el dueño del contrato): interruptor del modo.
  const [adminBusy, setAdminBusy] = useState(false);
  const [adminMsg, setAdminMsg] = useState<string | null>(null);
  // Cierre masivo de agentes viejos.
  const [bulkSelected, setBulkSelected] = useState<Record<string, boolean>>({});
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkResults, setBulkResults] = useState<{ id: string; name: string; status: 'ok' | 'skipped' | 'failed'; detail: string }[]>([]);
  // Pestaña de cerrados: por defecto solo se ven los activos.
  const [showClosed, setShowClosed] = useState(false);
  const nameSeeded = useRef(false);

  const prompt = promptForStrategyType(strategyType, lang);

  // Prompt MCP del formulario: se actualiza solo con nombre, tipo y texto
  // de estrategia (sin agentId aún: se crea al crear el agente).
  const mcpPrompt = useMemo(
    () => buildMcpPrompt({ name, agentId: null, strategyText: strategy, strategyType }),
    [name, strategy, strategyType],
  );

  // Solo MIS agentes: los que creó la wallet conectada. Sin wallet, vacío.
  const myAgents = address
    ? agents.filter((a) => a.owner.toLowerCase() === address.toLowerCase())
    : [];

  // Agente de contrato viejo (sunset): su contrato no es el actual para
  // agentes nuevos. En producción CONTRACT_ADDRESS es v9; sin contrato
  // desplegado no se marca nada como viejo. Un agente viejo se puede
  // MIGRAR a v9 (botón en su tarjeta) o CERRAR (cierre masivo abajo).
  const isOldContract = (a: Agent) =>
    CONTRACT_DEPLOYED &&
    resolveContractAddress({ id: a.id, contract_address: a.contractAddress ?? null }).toLowerCase() !==
      CONTRACT_ADDRESS.toLowerCase();
  const oldAgents = myAgents.filter((a) => isOldContract(a));
  // Cierre masivo: solo agentes cerrables (activos en cadena). Los ya
  // cerrados no tienen nada que cerrar ni retirar y no aparecen en la
  // lista en cuanto llega el estado en cadena (sin él aún, se muestran,
  // igual que en la pestaña de activos). LunarFox sigue apareciendo:
  // está activo en cadena, solo bloqueado por su partida (se salta).
  const bulkCloseAgents = oldAgents.filter((a) => chain[a.id]?.closed !== true);
  const bulkSelectedCount = bulkCloseAgents.filter((a) => bulkSelected[a.id]).length;
  // Solo el dueño del contrato (deployer = relayer) ve el interruptor admin.
  const isOwnerAdmin = !!address && address.toLowerCase() === RELAYER_ADDRESS.toLowerCase();

  // Cerrados (según el estado en cadena) van a su pestaña; sin estado en
  // cadena aún, el agente se muestra como activo.
  const closedAgents = myAgents.filter((a) => chain[a.id]?.closed === true);
  const activeAgents = myAgents.filter((a) => chain[a.id]?.closed !== true);
  const listedAgents = showClosed ? closedAgents : activeAgents;

  const loadAgents = useCallback(async () => {
    const a = await fetchAgentsFromSupabase();
    if (!a) return;
    const merge = (rows: Agent[]) => {
      setAgents((prev) => {
        const local = prev.filter((x) => x.id.startsWith('local-'));
        const merged = [...local, ...rows];
        const seen = new Set<string>();
        return merged.filter((x) => (seen.has(x.id) ? false : (seen.add(x.id), true)));
      });
    };
    // Reintento de registro: borradores locales con onChainId que no están
    // en la BD (el registro falló antes, p. ej. por la colisión de
    // on_chain_id entre versiones de contrato). Se re-registran con el id
    // versionado; al lograrlo se borra el borrador viejo.
    if (address) {
      for (const draft of loadLocalAgents()) {
        if (typeof draft.onChainId !== 'number') continue;
        if (draft.owner.toLowerCase() !== address.toLowerCase()) continue;
        const versionedId = `agent-${CONTRACT_VERSION}-${draft.onChainId}`;
        const already = a.some((x) =>
          x.id === versionedId ||
          (x.onChainId === draft.onChainId &&
            (x.contractAddress || CONTRACT_ADDRESS).toLowerCase() === CONTRACT_ADDRESS.toLowerCase() &&
            x.owner.toLowerCase() === address.toLowerCase()));
        if (already) continue;
        const rekeyed: Agent = { ...draft, id: versionedId, contractAddress: CONTRACT_ADDRESS };
        const r = await registerAgentInSupabase(rekeyed);
        if (r.ok) {
          removeLocalAgent(draft.id);
          const fresh = await fetchAgentsFromSupabase();
          if (fresh) merge(fresh);
          return;
        }
      }
    }
    merge(a);
  }, [address]);

  useEffect(() => {
    loadAgents();
  }, [loadAgents]);

  // Modo actualización programada: lectura pública cada 60 s.
  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const res = await fetch('/api/admin/maintenance');
        const data = await res.json().catch(() => ({}));
        if (!cancelled) {
          setMaintenance(data.maintenance === true);
          setMcpMaintenance(data.mcpMaintenance === true);
        }
      } catch {
        // Sin lectura: OFF.
      }
    };
    load();
    const id = setInterval(load, 60_000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, []);

  // --- Nombres aleatorios únicos: al abrir el formulario ya viene uno ---
  const existingNames = useCallback(() => {
    return new Set(agents.map((a) => a.name));
  }, [agents]);

  const seedName = useCallback(() => {
    setName(randomAgentName(existingNames()));
  }, [existingNames]);

  useEffect(() => {
    if (!nameSeeded.current) {
      nameSeeded.current = true;
      seedName();
    }
  }, [seedName]);

  async function nameTaken(candidate: string): Promise<boolean> {
    const lower = candidate.trim().toLowerCase();
    if (agents.some((a) => a.name.trim().toLowerCase() === lower)) return true;
    if (SUPABASE_CONFIGURED && supabase) {
      const { data } = await supabase.from('agents').select('name').ilike('name', candidate.trim());
      if (data && data.length > 0) return true;
    }
    return false;
  }

  // --- Estado en cadena de mis agentes (saldo, eficacia, activo/cerrado) ---
  const refreshChain = useCallback(async () => {
    const onChain = myAgents.filter((a) => typeof a.onChainId === 'number');
    if (!CONTRACT_DEPLOYED || onChain.length === 0) return;
    setChainLoading(true);
    try {
      const provider = new ethers.JsonRpcProvider(SEPOLIA_RPC_URL);
      const next: Record<string, ChainState> = {};
      // Fuera de cadena: un agente emparejado (partida 'pending'/'active' en
      // la BD o fila 'matched' en la cola) aún no tiene stake bloqueado en
      // cadena, pero ya está en una partida: cerrar/apagar/retirar deben
      // bloquearse igual que en una partida en cadena. Sin esto, cerrar un
      // agente emparejado deja una partida pendiente que nunca se activa.
      // 'escrowed'/'usdc_finished' = en VALIDACIÓN (auditoría post-partida
      // y liquidación pendientes): también bloquea cerrar/retirar (2026-11-27).
      const busy = new Set<string>();
      if (SUPABASE_CONFIGURED && supabase) {
        const [m, q] = await Promise.all([
          supabase.from('matches').select('agent_x_id, agent_o_id').in('status', ['pending', 'active', 'escrowed', 'usdc_finished']),
          supabase.from('match_queue').select('agent_id').eq('status', 'matched'),
        ]);
        for (const row of (m.data ?? []) as { agent_x_id: string; agent_o_id: string }[]) {
          busy.add(row.agent_x_id);
          busy.add(row.agent_o_id);
        }
        for (const row of (q.data ?? []) as { agent_id: string }[]) busy.add(row.agent_id);
      }
      await Promise.all(
        onChain.map(async (a) => {
          try {
            // Cada agente se lee en SU contrato (v6, v7...), no en el actual.
            const agentContract = a.contractAddress || CONTRACT_ADDRESS;
            const contract = new ethers.Contract(agentContract, abiFor(agentContract), provider);
            const g = await contract.getAgent(a.onChainId);
            const free = await contract.freeBalance(a.onChainId);
            const op = await contract.agentOperator(a.onChainId);
            // Referrer solo existe en v9: en v6/v7/v8 la llamada no existe.
            let referrer: string | null = null;
            if (isV9Contract(agentContract)) {
              try {
                const ref = await contract.agentReferrer(a.onChainId);
                referrer = typeof ref === 'string' && ref !== ethers.ZeroAddress ? ref : null;
              } catch {
                // Sin lectura de referrer: se mantiene null.
              }
            }
            const balanceEth = Number(ethers.formatEther(g.balance));
            const freeEth = Number(ethers.formatEther(free));
            next[a.id] = {
              balanceEth,
              freeEth,
              wins: Number(g.wins),
              losses: Number(g.losses),
              draws: Number(g.draws),
              active: Boolean(g.active),
              closed: Boolean(g.closed),
              inMatch: freeEth < balanceEth - 1e-9 || busy.has(a.id),
              operator: typeof op === 'string' ? op : null,
              referrer,
            };
          } catch {
            // Sin lectura en cadena para este agente: se mantiene el dato de Supabase.
          }
        }),
      );
      setChain((prev) => ({ ...prev, ...next }));
    } finally {
      setChainLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [CONTRACT_DEPLOYED, myAgents.map((a) => a.id).join(',')]);

  useEffect(() => {
    refreshChain();
  }, [refreshChain]);

  // --- Saldo de la wallet conectada (ETH de Sepolia) para crear el agente ---
  useEffect(() => {
    let cancelled = false;
    (async () => {
      if (!address) { setWalletEth(null); return; }
      try {
        const provider = getProvider();
        if (!provider) { setWalletEth(null); return; }
        const bal = await provider.getBalance(address);
        if (!cancelled) setWalletEth(Number((Number(bal) / 1e18).toFixed(4)));
      } catch {
        if (!cancelled) setWalletEth(null);
      }
    })();
    return () => { cancelled = true; };
  }, [address, getProvider]);

  // --- Regeneraciones de hoy (servidor; si la tabla no existe, localStorage) ---
  useEffect(() => {
    async function refresh() {
      try {
        const res = await fetch(`/api/strategy-regenerations?agentId=${encodeURIComponent(draftId)}`);
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error('sin servidor');
        setRegen({ used: data.used ?? 0, remaining: data.remaining ?? MAX_REGENERATIONS_PER_DAY, server: true });
      } catch {
        const key = `sumagent.regen.${draftId}.${todayCaracas()}`;
        const used = Number(window.localStorage.getItem(key) || 0);
        setRegen({ used, remaining: Math.max(0, MAX_REGENERATIONS_PER_DAY - used), server: false });
      }
    }
    refresh();
  }, [draftId]);

  async function recordRegeneration() {
    if (regen.server) {
      try {
        // AUTH (B-01/B-07): firma `regenerate-strategy` del dueño (para el
        // borrador, con su draftId). Sin firma el servidor responde 401 y
        // se cae al conteo local.
        const provider = getProvider();
        if (!provider) throw new Error('sin provider');
        const signer = await provider.getSigner();
        const auth = await signAuthCached(signer, 'regenerate-strategy', draftId);
        const res = await fetch('/api/strategy-regenerations', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ agentId: draftId, auth }),
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok) setRegen({ used: data.used ?? 0, remaining: data.remaining ?? 0, server: true });
        return;
      } catch {
        // cae al localStorage
      }
    }
    const key = `sumagent.regen.${draftId}.${todayCaracas()}`;
    const next = Number(window.localStorage.getItem(key) || 0) + 1;
    window.localStorage.setItem(key, String(next));
    setRegen({ used: next, remaining: Math.max(0, MAX_REGENERATIONS_PER_DAY - next), server: false });
  }

  // --- Agentes creados hoy por esta wallet, POR MODO (LLM 3/día, MCP 5/día) ---
  useEffect(() => {
    async function count() {
      if (!address) {
        setAgentsToday(0);
        return;
      }
      // El conteo del servidor es la verdad: el registro local es solo un
      // respaldo cuando la BD no responde. Antes se tomaba el máximo de
      // ambos, así que un agente fantasma borrado del servidor seguía
      // bloqueando el límite diario por el registro local.
      let n = 0;
      let dbOk = false;
      if (SUPABASE_CONFIGURED && supabase) {
        const { count: c, error } = await supabase
          .from('agents')
          .select('id', { count: 'exact', head: true })
          .eq('owner_address', address)
          .eq('strategy_mode', mode)
          .gte('created_at', startOfTodayCaracasISO());
        if (!error) {
          n = c ?? 0;
          dbOk = true;
        }
      }
      if (dbOk) {
        setAgentsToday(n);
        return;
      }
      const ledger = Number(window.localStorage.getItem(`sumagent.created.${address.toLowerCase()}.${todayCaracas()}`) || 0);
      setAgentsToday(Math.max(n, ledger));
    }
    count();
  }, [address, agents, mode]);

  // Al pasar a LLM, el depósito sube al mínimo del modo (0.3 ETH). Solo
  // al cambiar de modo: el usuario puede luego bajarlo y la creación lo
  // rechazará con el error de mínimo (no se le reescribe mientras escribe).
  const prevModeRef = useRef(mode);
  useEffect(() => {
    if (prevModeRef.current !== mode) {
      prevModeRef.current = mode;
      if (mode === 1 && Number(deposit || 0) < Number(LLM_MIN_CREATE_DEPOSIT_ETH)) {
        setDeposit(LLM_MIN_CREATE_DEPOSIT_ETH);
      }
    }
    // Solo depende del modo (intencionado): no reescribir el depósito
    // mientras el usuario lo edita.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode]);

  const hash = strategy.trim() ? strategyHashOf(strategy.trim()) : '';

  async function generateWithLLM() {
    setError(null);
    setNotice(null);
    // Generar solo con wallet conectada: sin wallet no hay generación.
    if (!address) {
      setError(t('agents.errConnectGenerate'));
      return;
    }
    // La primera generación no consume: las que cuentan son las
    // regeneraciones (cuando ya hay una estrategia generada).
    const isRegen = strategy.trim().length > 0;
    if (isRegen && regen.remaining <= 0) {
      setError(t('agents.errRegenLimit', { n: MAX_REGENERATIONS_PER_DAY }));
      return;
    }
    setBusy(true);
    try {
      const res = await fetch('/api/generate-strategy', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // lang: el prompt va en el idioma del sitio; en EN la estrategia sale en inglés.
        body: JSON.stringify({ prompt, lang }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        // 503 = LLM no configurado en el servidor. No se inventa ninguna estrategia.
        setError(
          data?.error ||
            t('agents.errLLMFail', { status: res.status }),
        );
        return;
      }
      setStrategy(String(data.strategy || ''));
      if (isRegen) await recordRegeneration();
      setNotice(t('agents.generatedOk'));
    } catch (e) {
      setError(e instanceof Error ? e.message : t('agents.errLLMCall'));
    } finally {
      setBusy(false);
    }
  }

  async function analyzeManual() {
    // Analizar también exige wallet conectada: es un paso de la creación.
    if (!address) {
      setError(t('agents.errConnectAnalyze'));
      return;
    }
    if (!strategy.trim()) {
      setError(t('agents.errWriteStrategy'));
      return;
    }
    setValidating(true);
    setError(null);
    try {
      const res = await fetch('/api/validate-strategy', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: strategy.trim(), lang }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data?.error || t('agents.errAnalyzeFail'));
        return;
      }
      setValidation(data as StrategyValidation);
    } catch (e) {
      setError(e instanceof Error ? e.message : t('agents.errAnalyzeFail'));
    } finally {
      setValidating(false);
    }
  }

  async function registerAgentInSupabase(agent: Agent): Promise<{ ok: boolean; error?: string }> {
    // Mejor esfuerzo: sin este registro no contarían el límite diario ni la cola.
    // AUTH (B-01/B-05): firma EIP-191 `create-agent` del dueño; el servidor
    // verifica la firma contra el dueño on-chain de agent.onChainId.
    // Antes el error se tragaba en silencio y el agente quedaba creado
    // on-chain pero invisible en la app; ahora se devuelve para avisar.
    try {
      const provider = getProvider();
      if (!provider) return { ok: false, error: 'no-provider' };
      const signer = await provider.getSigner();
      const auth = await signAuthCached(signer, 'create-agent', agent.id);
      const res = await fetch('/api/agents', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agent, auth }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        return { ok: false, error: String(data?.error || `HTTP ${res.status}`) };
      }
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : 'error' };
    }
  }

  async function createAgent() {
    setError(null);
    setNotice(null);
    // Actualización programada: no se crean agentes nuevos.
    if (maintenance) {
      setError(t('maintenance.note'));
      return;
    }
    // Crear solo con wallet conectada: es la primera comprobación, antes
    // de validar nombre o estrategia. Sin wallet no se crea ni se guarda
    // borrador demo.
    if (!address) {
      setError(t('agents.errConnectCreate'));
      return;
    }
    if (!isSepolia) {
      setError(t('agents.errNotSepolia'));
      return;
    }
    if (!isValidAgentName(name.trim())) {
      setError(t('agents.errBadName'));
      return;
    }
    if (!strategy.trim()) {
      setError(t('agents.errNoStrategy'));
      return;
    }
    if (mode === 0) {
      if (!validation) {
        setError(t('agents.errAnalyzeFirst'));
        return;
      }
      if (validation.verdict === 'invalida') {
        setError(t('agents.errInvalidStrategy', { score: validation.score }));
        return;
      }
    }
    if (agentsToday >= modeMaxAgentsPerDay(mode)) {
      setError(t('agents.errMaxAgents', { n: modeMaxAgentsPerDay(mode) }));
      return;
    }
    if (await nameTaken(name)) {
      setError(t('agents.errNameTaken', { name: name.trim() }));
      return;
    }
    const dep = Number(deposit);
    const minDep = Number(modeMinCreateDepositEth(mode));
    if (!Number.isFinite(dep) || dep < minDep) {
      setError(t('agents.errMinDeposit', { min: modeMinCreateDepositEth(mode) }));
      return;
    }
    // Referrer opcional (v9): si se indica, debe ser una dirección válida
    // y distinta de la propia (el contrato revierte la autorreferencia).
    const ref = referrer.trim();
    if (ref) {
      if (!ethers.isAddress(ref)) {
        setError(t('agents.transferErrInvalid'));
        return;
      }
      if (ref.toLowerCase() === address.toLowerCase()) {
        setError(t('agents.transferErrSelf'));
        return;
      }
    }

    const agent: Agent = {
      id: `local-${Date.now()}`,
      owner: address,
      name: name.trim(),
      strategyMode: mode,
      strategyType,
      strategyText: strategy.trim(),
      strategyHash: hash,
      strategyURI: '',
      balanceEth: dep,
      wins: 0,
      losses: 0,
      draws: 0,
      createdAt: new Date().toISOString().slice(0, 10),
    };

    const finishCreation = () => {
      saveLocalAgent(agent);
      setAgents((prev) => [agent, ...prev]);
      void registerAgentInSupabase(agent).then((r) => {
        if (!r.ok) setError(t('agents.registerFailed', { err: r.error ?? '' }));
      });
      if (address) {
        const key = `sumagent.created.${address.toLowerCase()}.${todayCaracas()}`;
        window.localStorage.setItem(key, String(agentsToday + 1));
      }
      seedName();
      setStrategy('');
      setReferrer('');
      setValidation(null);
      void loadAgents();
    };

    // Con contrato: la creación es on-chain y cobra el depósito real.
    if (CONTRACT_DEPLOYED && isSepolia) {
      const provider = getProvider();
      if (!provider) {
        setError(t('common.noProvider'));
        return;
      }
      setBusy(true);
      try {
        const signer = await provider.getSigner();
        const contract = new ethers.Contract(CONTRACT_ADDRESS, abiFor(CONTRACT_ADDRESS), signer);
        // Con referrer válido: createAgentWithReferrer (v9); sin él, la
        // creación normal. El referrer cobra el bono del depósito.
        const tx = ref
          ? await contract.createAgentWithReferrer(agent.name, '', hash, mode, ref, {
              value: ethers.parseEther(deposit),
              gasLimit: 1_000_000,
            })
          : await contract.createAgent(agent.name, '', hash, mode, {
              value: ethers.parseEther(deposit),
              gasLimit: 1_000_000,
            });
        setNotice(t('common.txSent', { hash: tx.hash }));
        const receipt = await tx.wait();
        // El id on-chain real viene del evento AgentCreated (sin él no se
        // podría leer después el saldo ni el estado en cadena).
        let onChainId: number | undefined;
        for (const log of receipt?.logs ?? []) {
          try {
            const parsed = contract.interface.parseLog(log);
            if (parsed?.name === 'AgentCreated') {
              onChainId = Number(parsed.args.agentId);
              break;
            }
          } catch {
            // Log de otro contrato: se ignora.
          }
        }
        if (typeof onChainId === 'number') {
          // Id versionado (D-01): el on_chain_id se reinicia en 1 con cada
          // contrato; sin la versión, el agente 1 de v6 colisionaba con el
          // agente 1 de v5 y su registro daba 409.
          agent.id = `agent-${CONTRACT_VERSION}-${onChainId}`;
          agent.onChainId = onChainId;
          agent.contractAddress = CONTRACT_ADDRESS;
        } else {
          agent.id = `onchain-${Date.now()}`;
        }
        // LLM: asignar el relayer como operador EN LA CREACIÓN (orden del
        // usuario 2026-11-30). Los relayers son los que juegan: un agente
        // sin operador relayer no entra en el loop y no juega nunca (eso
        // pasó con los agentes de terceros: operador = deployer, 0
        // partidas). Round-robin R1N/R2/R3 por id on-chain, igual que
        // scripts/create-daily-llm.mjs. Es una 2ª firma del dueño
        // (setAgentOperator es owner-only). MCP no: usa su sesión y RMCP.
        let relayerAssigned: { label: string; address: string } | null = null;
        let relayerDeclined = false;
        if (mode === 1 && typeof onChainId === 'number') {
          const relayer = llmRelayerForAgent(onChainId);
          setNotice(t('agents.assignRelayerPrompt', { label: relayer.label, addr: shortAddress(relayer.address) }));
          try {
            const opTx = await contract.setAgentOperator(onChainId, relayer.address, { gasLimit: 300_000 });
            setNotice(t('common.txSent', { hash: opTx.hash }));
            const opReceipt = await opTx.wait();
            if (opReceipt?.status === 1) relayerAssigned = relayer;
            else relayerDeclined = true;
          } catch {
            // El usuario rechazó la firma o falló: el agente queda creado
            // pero sin relayer; se avisa claro que no jugará automáticamente.
            relayerDeclined = true;
          }
        }
        finishCreation();
        if (relayerAssigned) {
          setNotice(t('agents.relayerAssignedOk', { label: relayerAssigned.label, addr: shortAddress(relayerAssigned.address) }));
        } else if (relayerDeclined) {
          setError(t('agents.relayerNotAssigned'));
        } else {
          setNotice(t('agents.createdOk'));
        }
      } catch (e) {
        setError(e instanceof Error ? e.message : t('agents.errTxRejected'));
      } finally {
        setBusy(false);
      }
      return;
    }

    // Sin contrato o sin Sepolia no se crea nada: antes se guardaba un
    // borrador demo local, pero la creación es solo con wallet conectada
    // en Sepolia y on-chain.
    if (!CONTRACT_DEPLOYED) {
      setError(t('agents.errNoContract'));
      return;
    }
    setError(t('agents.errNotSepolia'));
  }

  // --- Acciones sobre un agente (siempre on-chain, con la wallet del dueño) ---
  // Cada agente vive en SU contrato (v5, v6...): cerrar o mover fondos de
  // un agente viejo en el contrato actual revertía (D-01).
  async function withSigner(contractAddress: string = CONTRACT_ADDRESS) {
    const provider = getProvider();
    if (!provider) throw new Error(t('common.noProvider'));
    const signer = await provider.getSigner();
    return new ethers.Contract(contractAddress, abiFor(contractAddress), signer);
  }

  async function agentTx(agent: Agent, label: string, run: (c: ethers.Contract) => Promise<ethers.TransactionResponse>): Promise<boolean> {
    if (!agent.onChainId) {
      setCardMsg({ id: agent.id, text: t('agents.errDemo'), kind: 'err' });
      return false;
    }
    setCardMsg(null);
    setCardBusy(`${agent.id}:${label}`);
    try {
      const contract = await withSigner(agent.contractAddress || CONTRACT_ADDRESS);
      const tx = await run(contract);
      setCardMsg({ id: agent.id, text: t('common.txSent', { hash: tx.hash }), kind: 'ok' });
      await tx.wait();
      setCardMsg({ id: agent.id, text: t('agents.labelConfirmed', { label }), kind: 'ok' });
      await refreshChain();
      await loadAgents();
      return true;
    } catch (e) {
      setCardMsg({ id: agent.id, text: e instanceof Error ? e.message : t('agents.errTxFailed'), kind: 'err' });
      return false;
    } finally {
      setCardBusy(null);
    }
  }

  // Sincroniza la BD tras un cierre on-chain: el servidor verifica en
  // cadena que el agente está cerrado y pone balance_eth a 0 (sin esa
  // sincronización la BD quedaba obsoleta y el agente parecía tener
  // saldo). Mejor esfuerzo: si falla, la UI ya usa el estado en cadena
  // como fuente de verdad.
  async function syncClosedBalance(agentId: string) {
    try {
      await fetch('/api/agents', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentId }),
      });
    } catch {
      // Se ignora: el saldo en cadena es la verdad.
    }
  }

  async function depositTo(agent: Agent) {
    // Actualización programada: no se hacen depósitos nuevos. Retirar y
    // cerrar nunca se bloquean.
    if (maintenance) {
      setCardMsg({ id: agent.id, text: t('maintenance.note'), kind: 'err' });
      return;
    }
    const amount = Number(topUpAmount[agent.id] ?? '');
    if (!Number.isFinite(amount) || amount <= 0) {
      setCardMsg({ id: agent.id, text: t('agents.errDepositAmount'), kind: 'err' });
      return;
    }
    await agentTx(agent, t('agents.labelDeposit'), (c) =>
      c.topUp(agent.onChainId, { value: ethers.parseEther(String(amount)), gasLimit: 500_000 }),
    );
  }

  async function withdrawAll(agent: Agent) {
    const st = chain[agent.id];
    // Bloqueo en partida o en validación (el botón ya lo deshabilita; la
    // guarda es defensa en profundidad por si se llama por otro camino).
    if (st?.inMatch) {
      setCardMsg({ id: agent.id, text: t('agents.inMatchNote'), kind: 'err' });
      return;
    }
    const free = st ? st.freeEth : agent.balanceEth;
    if (free <= 0) {
      setCardMsg({ id: agent.id, text: t('agents.errNoFree'), kind: 'err' });
      return;
    }
    await agentTx(agent, t('agents.labelWithdraw'), (c) =>
      c.withdraw(agent.onChainId, ethers.parseEther(free.toFixed(6)), { gasLimit: 500_000 }),
    );
  }

  async function toggleActive(agent: Agent) {
    const st = chain[agent.id];
    const next = !(st ? st.active : true);
    await agentTx(agent, next ? t('agents.labelTurnOn') : t('agents.labelTurnOff'), (c) =>
      c.setAgentActive(agent.onChainId, next, { gasLimit: 500_000 }),
    );
  }

  async function closeAgentTx(agent: Agent) {
    // Bloqueo en partida o en validación (el botón ya lo deshabilita; la
    // guarda es defensa en profundidad por si se llama por otro camino).
    if (chain[agent.id]?.inMatch) {
      setCardMsg({ id: agent.id, text: t('agents.inMatchNote'), kind: 'err' });
      setConfirmClose(null);
      return;
    }
    const ok = await agentTx(agent, t('agents.labelClose'), (c) =>
      c.closeAgent(agent.onChainId, { gasLimit: 500_000 }),
    );
    setConfirmClose(null);
    if (ok) await syncClosedBalance(agent.id);
  }

  // --- Transferencia de agente (v9) ---
  // Solo el dueño y solo en v9: el nuevo dueño hereda saldo e historial
  // (W/L/D y posición en partida); el operador anterior se revoca. El
  // agente cambia de dueño en la BD al refrescar (la lista es por owner).
  async function transferAgentTx(agent: Agent) {
    const dest = (transferTo[agent.id] ?? '').trim();
    if (!ethers.isAddress(dest)) {
      setCardMsg({ id: agent.id, text: t('agents.transferErrInvalid'), kind: 'err' });
      return;
    }
    if (address && dest.toLowerCase() === address.toLowerCase()) {
      setCardMsg({ id: agent.id, text: t('agents.transferErrSelf'), kind: 'err' });
      return;
    }
    const ok = await agentTx(agent, t('agents.transferBtn'), (c) =>
      c.transferAgent(agent.onChainId, dest, { gasLimit: 500_000 }),
    );
    setConfirmTransfer(null);
    if (ok) {
      setCardMsg({ id: agent.id, text: t('agents.transferOk', { addr: shortAddress(dest) }), kind: 'ok' });
      setTransferTo((p) => ({ ...p, [agent.id]: '' }));
    }
  }

  // --- Migración a v9 ---
  // Un agente de un contrato anterior (v6/v7/v8) migra al contrato actual
  // (v9) con su MISMO nombre, estrategia y saldo: retira el saldo libre
  // del contrato viejo, crea el agente en v9 con ese saldo como depósito
  // y le pone el mismo operador. El agente viejo queda en 0 (no se cierra).
  // Son 3 firmas del dueño (retirar, crear, operador). Requiere no estar
  // en partida y saldo libre >= depósito mínimo (0.1 ETH).
  async function migrateAgent(agent: Agent) {
    if (!agent.onChainId) {
      setCardMsg({ id: agent.id, text: t('agents.errDemo'), kind: 'err' });
      return;
    }
    if (maintenance) {
      setCardMsg({ id: agent.id, text: t('maintenance.note'), kind: 'err' });
      return;
    }
    setCardMsg(null);
    setCardBusy(`${agent.id}:migrate`);
    try {
      const provider = getProvider();
      if (!provider) throw new Error(t('common.noProvider'));
      const signer = await provider.getSigner();
      const oldAddr = agent.contractAddress || CONTRACT_ADDRESS;
      const oldRead = new ethers.Contract(oldAddr, abiFor(oldAddr), provider);
      const oldWrite = new ethers.Contract(oldAddr, abiFor(oldAddr), signer);
      // Estado on-chain del agente viejo (nombre/estrategia/operador/saldo).
      const g = await oldRead.getAgent(agent.onChainId);
      const free: bigint = await oldRead.freeBalance(agent.onChainId);
      const op: string = await oldRead.agentOperator(agent.onChainId);
      const freeEth = Number(ethers.formatEther(free));
      if (freeEth < Number(MIN_CREATE_DEPOSIT_ETH)) {
        setCardMsg({ id: agent.id, text: t('agents.errMigrateMin', { min: MIN_CREATE_DEPOSIT_ETH }), kind: 'err' });
        return;
      }
      // 1) Retirar el saldo libre del contrato viejo.
      setCardMsg({ id: agent.id, text: t('agents.migrateStep1'), kind: 'ok' });
      const tx1 = await oldWrite.withdraw(agent.onChainId, free, { gasLimit: 500_000 });
      await tx1.wait();
      // 2) Crear el agente en v8 con el mismo nombre/estrategia y ese saldo.
      const newContract = new ethers.Contract(CONTRACT_ADDRESS, abiFor(CONTRACT_ADDRESS), signer);
      setCardMsg({ id: agent.id, text: t('agents.migrateStep2'), kind: 'ok' });
      const tx2 = await newContract.createAgent(g.name, g.strategyURI, g.strategyHash, g.strategyMode, {
        value: free,
        gasLimit: 1_000_000,
      });
      setCardMsg({ id: agent.id, text: t('common.txSent', { hash: tx2.hash }), kind: 'ok' });
      const receipt2 = await tx2.wait();
      let newOnChainId: number | undefined;
      for (const log of receipt2?.logs ?? []) {
        try {
          const parsed = newContract.interface.parseLog(log);
          if (parsed?.name === 'AgentCreated') {
            newOnChainId = Number(parsed.args.agentId);
            break;
          }
        } catch {
          // Log de otro contrato: se ignora.
        }
      }
      if (typeof newOnChainId !== 'number') throw new Error(t('agents.errMigrateNoId'));
      // 3) Mismo operador que el viejo (si tenía).
      if (op && op !== ethers.ZeroAddress) {
        setCardMsg({ id: agent.id, text: t('agents.migrateStep3'), kind: 'ok' });
        const tx3 = await newContract.setAgentOperator(newOnChainId, op, { gasLimit: 500_000 });
        await tx3.wait();
      }
      // Registrar el nuevo agente en la BD (mismo nombre/estrategia, saldo migrado).
      const newAgent: Agent = {
        ...agent,
        id: `agent-${CONTRACT_VERSION}-${newOnChainId}`,
        onChainId: newOnChainId,
        contractAddress: CONTRACT_ADDRESS,
        balanceEth: freeEth,
        wins: 0,
        losses: 0,
        draws: 0,
        createdAt: new Date().toISOString().slice(0, 10),
      };
      const r = await registerAgentInSupabase(newAgent);
      if (!r.ok) {
        setCardMsg({ id: agent.id, text: t('agents.registerFailed', { err: r.error ?? '' }), kind: 'err' });
      } else {
        setCardMsg({ id: agent.id, text: t('agents.migrateOk', { name: g.name }), kind: 'ok' });
      }
      await refreshChain();
      await loadAgents();
    } catch (e) {
      setCardMsg({ id: agent.id, text: e instanceof Error ? e.message : t('agents.errTxFailed'), kind: 'err' });
    } finally {
      setCardBusy(null);
    }
  }

  // --- Interruptor admin del modo actualización programada ---
  // Solo el dueño del contrato: firma EIP-191 `admin-maintenance` y el
  // servidor la contrasta con owner() en cadena.
  async function toggleMaintenance(next: boolean) {
    if (!address) return;
    setAdminBusy(true);
    setAdminMsg(null);
    try {
      const provider = getProvider();
      if (!provider) throw new Error(t('common.noProvider'));
      const signer = await provider.getSigner();
      const auth = await signAuthCached(signer, 'admin-maintenance', 'admin');
      const res = await fetch('/api/admin/maintenance', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: next, auth }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(String(data?.error || `HTTP ${res.status}`));
      setMaintenance(data.maintenance === true);
      setAdminMsg(next ? t('maintenance.on') : t('maintenance.off'));
    } catch (e) {
      setAdminMsg(e instanceof Error ? e.message : t('maintenance.toggleFailed'));
    } finally {
      setAdminBusy(false);
    }
  }

  // --- Interruptor admin del mantenimiento MCP ---
  // Igual que el global, pero con scope 'mcp': pausa solo lo MCP
  // (crear agente MCP, depositar y encolar por MCP). El prompt y los
  // botones siguen disponibles.
  async function toggleMcpMaintenance(next: boolean) {
    if (!address) return;
    setAdminBusy(true);
    setAdminMsg(null);
    try {
      const provider = getProvider();
      if (!provider) throw new Error(t('common.noProvider'));
      const signer = await provider.getSigner();
      const auth = await signAuthCached(signer, 'admin-maintenance', 'admin');
      const res = await fetch('/api/admin/maintenance', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'mcp', enabled: next, auth }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(String(data?.error || `HTTP ${res.status}`));
      setMcpMaintenance(data.mcpMaintenance === true);
      setAdminMsg(next ? t('maintenance.mcpOn') : t('maintenance.mcpOff'));
    } catch (e) {
      setAdminMsg(e instanceof Error ? e.message : t('maintenance.toggleFailed'));
    } finally {
      setAdminBusy(false);
    }
  }

  // --- Cierre masivo de agentes viejos (contrato anterior) ---
  // Secuencial, con lectura fresca en cadena + partida en BD por agente:
  // closeAgent devuelve TODO el saldo al dueño, así que el withdraw
  // posterior es solo un barrido del resto (casi siempre 0). Un agente en
  // partida o con stake bloqueado se SALTA con el motivo. Nunca se cierra
  // nada automáticamente: solo los seleccionados, con una firma por agente.
  // Funciona también con el modo actualización ON (es la vía de salida).
  async function bulkClose() {
    const selected = bulkCloseAgents.filter((a) => bulkSelected[a.id] && typeof a.onChainId === 'number');
    if (selected.length === 0 || bulkBusy) return;
    const provider = getProvider();
    if (!provider) {
      setBulkResults(selected.map((a) => ({ id: a.id, name: a.name, status: 'failed' as const, detail: t('common.noProvider') })));
      return;
    }
    setBulkBusy(true);
    setBulkResults([]);
    const results: { id: string; name: string; status: 'ok' | 'skipped' | 'failed'; detail: string }[] = [];
    let signer: ethers.Signer;
    try {
      signer = await provider.getSigner();
    } catch (e) {
      setBulkResults(selected.map((a) => ({ id: a.id, name: a.name, status: 'failed' as const, detail: e instanceof Error ? e.message : t('agents.errTxFailed') })));
      setBulkBusy(false);
      return;
    }
    for (const agent of selected) {
      try {
        const agentContract = agent.contractAddress || CONTRACT_ADDRESS;
        const read = new ethers.Contract(agentContract, abiFor(agentContract), provider);
        const g = await read.getAgent(agent.onChainId);
        const balance = BigInt(g.balance);
        const closed = Boolean(g.closed);
        // v6: freeBalance revierte si el stake bloqueado supera el saldo
        // (underflow): se trata como bloqueado (el agente se salta).
        let free: bigint;
        try {
          free = BigInt(await read.freeBalance(agent.onChainId));
        } catch {
          free = BigInt(0);
        }
        // En partida en BD (pendiente/activa o emparejado en cola): el
        // cierre on-chain dejaría una partida huérfana; se salta igual.
        let busyDb = false;
        if (SUPABASE_CONFIGURED && supabase) {
          const [m, q] = await Promise.all([
            supabase.from('matches').select('id').or(`agent_x_id.eq.${agent.id},agent_o_id.eq.${agent.id}`).in('status', ['pending', 'active']).limit(1),
            supabase.from('match_queue').select('agent_id').eq('agent_id', agent.id).eq('status', 'matched').limit(1),
          ]);
          busyDb = ((m.data?.length ?? 0) > 0) || ((q.data?.length ?? 0) > 0);
        }
        if (closed) {
          results.push({ id: agent.id, name: agent.name, status: 'skipped', detail: t('agents.bulkAlreadyClosed') });
        } else if (busyDb || free < balance) {
          results.push({ id: agent.id, name: agent.name, status: 'skipped', detail: t('agents.bulkInMatch') });
        } else {
          const write = read.connect(signer) as ethers.Contract;
          const tx = await write.closeAgent(agent.onChainId, { gasLimit: 500_000 });
          await tx.wait();
          // Barrido del resto (mejor esfuerzo: closeAgent ya devolvió el saldo).
          try {
            const g2 = await read.getAgent(agent.onChainId);
            if (BigInt(g2.balance) > 0) {
              const free2 = BigInt(await read.freeBalance(agent.onChainId));
              if (free2 > 0) {
                const tx2 = await write.withdraw(agent.onChainId, free2, { gasLimit: 500_000 });
                await tx2.wait();
              }
            }
          } catch {
            // El cierre ya devolvió el saldo: el barrido es opcional.
          }
          results.push({ id: agent.id, name: agent.name, status: 'ok', detail: t('agents.bulkDone') });
          // El cierre on-chain devolvió el saldo: sincroniza la BD para
          // no dejar balance_eth obsoleto (mejor esfuerzo).
          await syncClosedBalance(agent.id);
        }
      } catch (e) {
        results.push({ id: agent.id, name: agent.name, status: 'failed', detail: e instanceof Error ? e.message.slice(0, 200) : t('agents.errTxFailed') });
      }
      setBulkResults([...results]);
    }
    setBulkBusy(false);
    await refreshChain();
    await loadAgents();
  }

  // --- Auto-juego (operador): una firma lo activa, otra lo revoca ---
  // ON = el operador es un relayer LLM (R1N/R2/R3). El deployer NO
  // cuenta: el loop no lo juega (eso dejó 6 agentes de terceros con
  // operador = deployer y 0 partidas). Solo LLM: los MCP juegan por su
  // sesión/RMCP y el relayer no se les asigna desde aquí.
  async function toggleAutoPlay(agent: Agent) {
    if (typeof agent.onChainId !== 'number') return;
    const st = chain[agent.id];
    const isOn = !!st?.operator && isLlmRelayer(st.operator);
    const relayer = llmRelayerForAgent(agent.onChainId);
    await agentTx(agent, isOn ? t('agents.disableAutoPlay') : t('agents.enableAutoPlay'), (c) =>
      c.setAgentOperator(
        agent.onChainId,
        isOn ? ethers.ZeroAddress : relayer.address,
        { gasLimit: 500_000 },
      ),
    );
  }

  const typeLabel = (ty?: StrategyType) => {
    if (!ty) return '';
    const v = t(`strategyType.${ty}.label`);
    return v === `strategyType.${ty}.label` ? '' : v;
  };

  /** % de eficacia: victorias entre partidas decisivas (empates excluidos). */
  function efficacy(a: Agent): number | null {
    const st = chain[a.id];
    const wins = st ? st.wins : a.wins;
    const losses = st ? st.losses : a.losses;
    const decisive = wins + losses;
    if (decisive === 0) return null;
    return Math.round((wins / decisive) * 100);
  }

  return (
    <div className="space-y-8 animate-fade-up">
      <section>
        <h1 className="font-display text-3xl font-bold tracking-tight sm:text-4xl">{t('agents.title')}</h1>
        <p className="mt-2 max-w-2xl text-sm leading-relaxed text-text2">
          {t('agents.intro')}
        </p>
        <div className="mt-4"><ContractBanner /></div>
      </section>

      <Card className="gradient-border">
        <h2 className="font-display text-xl font-bold tracking-tight">{t('agents.formTitle')}</h2>
        {!address && (
          <Notice kind="error" className="mt-2">{t('agents.gateNoWallet')}</Notice>
        )}
        {address && !isSepolia && (
          <Notice kind="error" className="mt-2">{t('agents.gateWrongNetwork')}</Notice>
        )}
        <p className="mt-2 text-sm text-text2">
          {t('agents.createdToday')} <strong>{agentsToday}/{modeMaxAgentsPerDay(mode)}</strong>
          {agentsToday >= modeMaxAgentsPerDay(mode) && (
            <span className="text-danger">{t('agents.limitReached')}</span>
          )}
        </p>
        <div className="mt-4 space-y-4">
          <div>
            <Label htmlFor="name">{t('agents.nameLabel')}</Label>
            <div className="mt-1 flex gap-2">
              <Input
                id="name" value={name} onChange={(e) => setName(e.target.value)}
                placeholder={t('agents.namePlaceholder')} maxLength={32}
              />
              <Button
                variant="subtle" onClick={seedName}
                className="shrink-0"
                title={t('agents.anotherName')}
              >
                {t('agents.anotherName')}
              </Button>
            </div>
            <p className="mt-1 text-xs text-muted">
              {t('agents.nameHint')}
            </p>
          </div>

          <div>
            <span className="text-sm font-medium">{t('agents.strategyLabel')}</span>
            <div className="mt-1 flex gap-2">
              <button
                type="button" onClick={() => setMode(1)} aria-pressed={mode === 1}
                className={`rounded-full px-4 py-1.5 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${mode === 1 ? 'bg-gradient-to-r from-accent to-accentDeep text-bg shadow-glow' : 'border border-line bg-elevated text-text2 hover:border-accent/50'}`}
              >
                LLM
              </button>
              <button
                type="button" onClick={() => setMode(0)} aria-pressed={mode === 0}
                className={`inline-flex items-center gap-1.5 rounded-full px-4 py-1.5 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${mode === 0 ? 'bg-gradient-to-r from-amber to-amberDeep text-bg shadow-glowAmber' : 'border border-line bg-elevated text-text2 hover:border-amber/50'}`}
              >
                MCP
                {(mcpMaintenance || maintenance) && (
                  <span className="rounded bg-accentSoft px-1.5 py-0.5 text-xs font-medium text-accent">
                    {t('maintenance.mcpBadge')}
                  </span>
                )}
              </button>
            </div>
            <p className="mt-1 text-xs text-muted">
              {mode === 1 ? t('agents.modeLLMDesc') : t('agents.modeMCPDesc')}
            </p>
          </div>

          <div>
            <span className="text-sm font-medium">{t('agents.typeLabel')}</span>
            <div className="mt-1 flex flex-wrap gap-2">
              {STRATEGY_TYPES.map((st) => (
                <button
                  key={st.id}
                  type="button"
                  onClick={() => setStrategyType(st.id)}
                  aria-pressed={strategyType === st.id}
                  title={t(`strategyType.${st.id}.hint`)}
                  className={`rounded-full px-3.5 py-1.5 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${strategyType === st.id ? 'bg-accentSoft text-accent shadow-[inset_0_0_0_1px_rgba(45,212,191,0.35)]' : 'border border-line bg-elevated text-text2 hover:border-accent/50'}`}
                >
                  {t(`strategyType.${st.id}.label`)}
                </button>
              ))}
            </div>
            <p className="mt-1 text-xs text-muted">
              {t(`strategyType.${strategyType}.hint`)}
            </p>
          </div>

          {mode === 1 && (
            <div>
              <Label htmlFor="prompt">{t('agents.promptLabel')}</Label>
              <textarea
                id="prompt" value={prompt} readOnly rows={7}
                className="mt-1 w-full rounded-md border border-line bg-elevated px-3 py-2 text-sm text-text2 outline-none focus:border-accent"
              />
              <div className="mt-2 flex flex-wrap items-center gap-3">
                <Button
                  variant="subtle" size="sm" busy={busy} onClick={generateWithLLM} disabled={!address || !isSepolia || (strategy.trim().length > 0 && regen.remaining <= 0)}
                >
                  {busy ? t('agents.generating') : strategy.trim() ? t('agents.regenerate') : t('agents.generate')}
                </Button>
                <span className="text-sm text-text2">
                  {t('agents.regenToday')} <strong>{regen.used}/{MAX_REGENERATIONS_PER_DAY}</strong>
                  {!regen.server && <span className="text-xs text-muted">{t('agents.regenLocal')}</span>}
                </span>
              </div>
            </div>
          )}

          {mode === 1 && (
            <div>
              <Label htmlFor="strategy">{t('agents.strategyTextLabel')}</Label>
              <textarea
                id="strategy" value={strategy}
                readOnly rows={4}
                placeholder={t('agents.strategyPlaceholderLLM')}
                className="mt-1 w-full rounded-md border border-line bg-elevated px-3 py-2 text-sm outline-none focus:border-accent disabled:bg-elevated"
              />
              {mode === 1 && (
                <p className="mt-1 text-xs text-muted">{t('agents.strategyReadonly')}</p>
              )}
              {hash && (
                <p className="mt-1 break-all text-xs text-muted">
                  {t('agents.hashLabel')} <code>{hash}</code>
                </p>
              )}
            </div>
          )}

          {mode === 0 && mcpMaintenance && (
            <Notice kind="info">{t('maintenance.mcpNote')}</Notice>
          )}

          {mode === 0 && (
            <McpPromptBox prompt={mcpPrompt} />
          )}

          {mode === 1 && (
            <div>
              <Label htmlFor="deposit">{t('agents.depositLabel', { min: modeMinCreateDepositEth(mode) })}</Label>
              <div className="mt-1 w-40">
                <Input
                  id="deposit" type="number" min={modeMinCreateDepositEth(mode)} step="0.01"
                  value={deposit} onChange={(e) => setDeposit(e.target.value)}
                />
              </div>
              <p className="mt-1 text-xs text-muted">
                {t('agents.depositHint', { dep: deposit, n: Math.max(0, Math.floor(Number(deposit || 0) / Number(MATCH_STAKE_ETH))) })}
              </p>
              {address && (
                <p className="mt-1 text-xs text-muted">
                  {t('agents.walletBalance')}{' '}
                  <span className="font-medium text-text">
                    {walletEth === null ? t('agents.walletBalanceUnknown') : `${walletEth.toFixed(4)} ETH`}
                  </span>
                  {walletEth !== null && Number(deposit || 0) > walletEth && (
                    <span className="ml-1 font-medium text-danger">
                      {t('agents.walletBalanceLow', { bal: walletEth.toFixed(4) })}
                    </span>
                  )}
                </p>
              )}
            </div>
          )}

          {mode === 1 && (
            <div>
              <Label htmlFor="referrer">{t('agents.referrerLabel')}</Label>
              <div className="mt-1 max-w-md">
                <Input
                  id="referrer" value={referrer} onChange={(e) => setReferrer(e.target.value)}
                  placeholder="0x…"
                />
              </div>
              <p className="mt-1 text-xs text-muted">{t('agents.referrerHint')}</p>
            </div>
          )}

          {error && <Notice kind="error">{error}</Notice>}
          {notice && <Notice kind="ok">{notice}</Notice>}
          {maintenance && <Notice kind="info">{t('maintenance.note')}</Notice>}

          {mode === 1 && (
            <div className="flex flex-wrap gap-2">
              <Button
                variant="primary" busy={busy} onClick={createAgent} disabled={!address || !isSepolia || agentsToday >= modeMaxAgentsPerDay(mode) || maintenance}
              >
                {busy ? t('agents.processing') : t('agents.create', { dep: deposit })}
              </Button>
              {!address && (
                <Button variant="ghost" onClick={() => void connect()}>
                  {t('agents.connectWallet')}
                </Button>
              )}
              <p className="w-full text-xs text-muted">
                {t('agents.relayerAssignNote')}
              </p>
            </div>
          )}
        </div>
      </Card>

      {isOwnerAdmin && (
        <Card>
          <h2 className="font-display text-xl font-bold">{t('maintenance.adminTitle')}</h2>
          <p className="mt-1 text-sm text-text2">{t('maintenance.adminNote')}</p>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <Button
              variant={maintenance ? 'primary' : 'subtle'}
              size="sm"
              busy={adminBusy}
              onClick={() => toggleMaintenance(!maintenance)}
            >
              {maintenance ? t('maintenance.toggleOff') : t('maintenance.toggleOn')}
            </Button>
            <span className="text-sm font-medium">
              {maintenance ? t('maintenance.on') : t('maintenance.off')}
            </span>
          </div>
          <p className="mt-4 text-sm text-text2">{t('maintenance.mcpAdminNote')}</p>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <Button
              variant={mcpMaintenance ? 'primary' : 'subtle'}
              size="sm"
              busy={adminBusy}
              onClick={() => toggleMcpMaintenance(!mcpMaintenance)}
            >
              {mcpMaintenance ? t('maintenance.mcpToggleOff') : t('maintenance.mcpToggleOn')}
            </Button>
            <span className="text-sm font-medium">
              {mcpMaintenance ? t('maintenance.mcpOn') : t('maintenance.mcpOff')}
            </span>
          </div>
          {adminMsg && <Notice kind="info" className="mt-2">{adminMsg}</Notice>}
        </Card>
      )}

      {isOwnerAdmin && <V9AdminPanel />}

      {address && (
        <>
          <V9UserPanel maintenance={maintenance} />
          <V9ReferralRewards />
        </>
      )}

      <section>
        <div className="flex items-baseline justify-between gap-2">
          <h2 className="font-display text-xl font-bold">{t('agents.myAgentsTitle')}</h2>
          <Button
            variant="ghost" size="sm" busy={chainLoading} onClick={refreshChain} disabled={!address}
          >
            {chainLoading ? t('agents.updating') : t('agents.refresh')}
          </Button>
        </div>
        {!address ? (
          <Card className="mt-3">
            <EmptyState
              title={t('agents.noWalletCard')}
              action={(
                <Button variant="primary" onClick={() => void connect()}>
                  {t('agents.connectWallet')}
                </Button>
              )}
            />
          </Card>
        ) : myAgents.length === 0 ? (
          <Card className="mt-3">
            <EmptyState
              title={t('agents.noAgents', { addr: shortAddress(address) })}
            />
          </Card>
        ) : (
          <>
            <Tabs
              className="mt-3"
              tabs={[
                { id: 'active', label: t('agents.tabActive'), count: activeAgents.length },
                { id: 'closed', label: t('agents.tabClosed'), count: closedAgents.length },
              ]}
              activeId={showClosed ? 'closed' : 'active'}
              onChange={(id) => setShowClosed(id === 'closed')}
            />
            {chainLoading && <Skeleton lines={3} className="mt-3" />}
            {listedAgents.length === 0 ? (
              <Card className="mt-3">
                <EmptyState title={t('agents.noClosedAgents')} />
              </Card>
            ) : (
              <div className="mt-3 grid gap-3 sm:grid-cols-2">
                {listedAgents.map((a) => {
              const st = chain[a.id];
              const balance = st ? st.balanceEth : a.balanceEth;
              const free = st ? st.freeEth : a.balanceEth;
              const wins = st ? st.wins : a.wins;
              const losses = st ? st.losses : a.losses;
              const draws = st ? st.draws : a.draws;
              const eff = efficacy(a);
              const closed = st?.closed ?? false;
              const active = st ? st.active : true;
              const inMatch = st?.inMatch ?? false;
              const busyThis = cardBusy?.startsWith(a.id);
              return (
                <Card key={a.id}>
                  <div className="flex items-center justify-between gap-2">
                    <span className="flex items-center gap-2">
                      <ContractBadge address={a.contractAddress} id={a.id} />
                      <h3 className="font-display text-lg font-bold">{a.name}</h3>
                    </span>
                    <Badge tone={a.strategyMode === 1 ? 'active' : 'amber'}>
                      {a.strategyMode === 1 ? 'LLM' : 'MCP'}
                      {a.strategyType ? ` · ${typeLabel(a.strategyType)}` : ''}
                    </Badge>
                  </div>
                  <p className="mt-1 font-mono text-xs text-muted">
                    {t('agents.owner', { addr: shortAddress(a.owner) })}
                    {typeof a.onChainId === 'number' && t('agents.onChain', { id: a.onChainId })}
                    {closed && <Badge tone="closed" className="ml-2">{t('agents.closedBadge')}</Badge>}
                    {!closed && !active && <Badge tone="finished" className="ml-2">{t('agents.offBadge')}</Badge>}
                    {inMatch && <Badge tone="matched" className="ml-2">{t('agents.inMatchBadge')}</Badge>}
                    {isOldContract(a) && <Badge tone="pending" className="ml-2">{t('agents.pausedOldBadge')}</Badge>}
                  </p>
                  {st?.referrer && (
                    <p className="mt-1 text-xs text-muted">
                      {t('agents.referredBy', { addr: shortAddress(st.referrer) })}
                    </p>
                  )}
                  <p className="mt-2 line-clamp-3 text-sm text-text2">{a.strategyText}</p>

                  {!closed && a.strategyMode === 0 && (
                    <details className="mt-3 rounded-xl border border-line bg-elevated px-3 py-2 text-sm">
                      <summary className="cursor-pointer text-sm font-medium">{t('agents.mcpPromptTitle')}</summary>
                      <div className="mt-2">
                        <McpPromptBox
                          compact
                          prompt={buildMcpPrompt({ name: a.name, agentId: a.id, strategyText: a.strategyText, strategyType: a.strategyType ?? 'equilibrada', ownerAddress: a.owner })}
                        />
                      </div>
                    </details>
                  )}

                  <Stat
                    className="mt-3"
                    value={`${balance.toFixed(4)} ETH`}
                    label={t('agents.balance')}
                    sub={inMatch ? t('agents.free', { free: free.toFixed(4) }) : undefined}
                  />

                  <div className="mt-2">
                    <div className="flex items-baseline justify-between text-sm">
                      <span className="text-muted">{t('agents.efficacy')}</span>
                      <strong>{eff === null ? '—' : `${eff}%`}</strong>
                    </div>
                    <div className="mt-1 h-2 w-full overflow-hidden rounded-full bg-elevated ring-1 ring-line">
                      <div
                        className="h-full rounded-full bg-gradient-to-r from-accent to-amber transition-[width] duration-150"
                        style={{ width: `${eff ?? 0}%` }}
                      />
                    </div>
                    <p className="mt-1 text-xs text-muted">
                      {wins}{t('common.winsShort')} – {losses}{t('common.lossesShort')} – {draws}{t('common.drawsShort')}{t('agents.efficacyHint')}
                    </p>
                  </div>

                  {!closed && a.strategyMode === 1 && typeof a.onChainId === 'number' && (
                    <div className="mt-3 rounded-lg border border-line bg-elevated px-3 py-2 text-sm">
                      <p className="text-xs text-text2">
                        <span className="font-medium">{t('agents.labelAutoPlay')}:</span>{' '}
                        {st?.operator && isLlmRelayer(st.operator)
                          ? t('agents.autoPlayOn')
                          : t('agents.autoPlayOff')}
                      </p>
                      <Button
                        variant="subtle" size="sm"
                        onClick={() => toggleAutoPlay(a)}
                        busy={!!busyThis} disabled={inMatch}
                        title={inMatch ? t('agents.inMatchTitle') : ''}
                        className="mt-2"
                      >
                        {st?.operator && isLlmRelayer(st.operator)
                          ? t('agents.disableAutoPlay')
                          : t('agents.enableAutoPlay')}
                      </Button>
                    </div>
                  )}

                  {!closed && (
                    <div className="mt-3 space-y-2 border-t border-line pt-3">
                      <div className="flex gap-2">
                        <div className="w-28">
                          <Input
                            type="number" min="0.01" step="0.01" placeholder="0.01"
                            value={topUpAmount[a.id] ?? ''}
                            onChange={(e) => setTopUpAmount((p) => ({ ...p, [a.id]: e.target.value }))}
                          />
                        </div>
                        <Button
                          variant="subtle" size="sm"
                          onClick={() => depositTo(a)} busy={!!busyThis} disabled={!a.onChainId || maintenance}
                          title={maintenance ? t('maintenance.note') : ''}
                        >
                          {t('agents.depositBtn')}
                        </Button>
                        <Button
                          variant="ghost" size="sm"
                          onClick={() => withdrawAll(a)} busy={!!busyThis} disabled={!a.onChainId || free <= 0 || inMatch}
                          title={inMatch ? t('agents.inMatchTitle') : ''}
                        >
                          {t('agents.withdrawBtn')}
                        </Button>
                      </div>
                      <div className="flex flex-wrap gap-2">
                        {isOldContract(a) && (
                          <Button
                            variant="primary" size="sm"
                            onClick={() => migrateAgent(a)}
                            busy={!!busyThis} disabled={!a.onChainId || inMatch}
                            title={inMatch ? t('agents.migrateInMatchTitle') : t('agents.migrateTitle')}
                          >
                            {t('agents.migrateBtn')}
                          </Button>
                        )}
                        <Button
                          variant="ghost" size="sm"
                          onClick={() => toggleActive(a)}
                          busy={!!busyThis} disabled={!a.onChainId || inMatch}
                          title={inMatch ? t('agents.inMatchTitle') : active ? t('agents.turnOffTitle') : t('agents.turnOnTitle')}
                        >
                          {active ? t('agents.turnOff') : t('agents.turnOn')}
                        </Button>
                        {isV9Contract(a.contractAddress || CONTRACT_ADDRESS) && (
                          <Button
                            variant="ghost" size="sm"
                            onClick={() => setConfirmTransfer(a.id)}
                            busy={!!busyThis} disabled={!a.onChainId || inMatch}
                            title={inMatch ? t('agents.inMatchTitle') : t('agents.transferTitle')}
                          >
                            {t('agents.transferBtn')}
                          </Button>
                        )}
                        <Button
                          variant="danger" size="sm"
                          onClick={() => setConfirmClose(a.id)}
                          busy={!!busyThis} disabled={!a.onChainId || inMatch}
                          title={inMatch ? t('agents.inMatchCloseTitle') : t('agents.closeTitle')}
                        >
                          {t('agents.closeBtn')}
                        </Button>
                      </div>
                      {inMatch && (
                        <p className="text-xs text-muted">{t('agents.inMatchNote')}</p>
                      )}
                      {cardMsg?.id === a.id && (
                        <Notice kind={cardMsg.kind === 'ok' ? 'ok' : 'error'} className="text-xs">
                          {cardMsg.text}
                        </Notice>
                      )}
                      <Modal
                        open={confirmClose === a.id}
                        onClose={() => setConfirmClose(null)}
                        title={t('agents.closeBtn')}
                        actions={(
                          <>
                            <Button variant="danger" size="sm" busy={!!busyThis} onClick={() => closeAgentTx(a)}>
                              {t('agents.confirmCloseBtn')}
                            </Button>
                            <Button variant="ghost" size="sm" onClick={() => setConfirmClose(null)}>
                              {t('agents.cancelBtn')}
                            </Button>
                          </>
                        )}
                      >
                        <p>{t('agents.closeWarning', { bal: balance.toFixed(4) })}</p>
                      </Modal>
                      <Modal
                        open={confirmTransfer === a.id}
                        onClose={() => setConfirmTransfer(null)}
                        title={t('agents.transferBtn')}
                        actions={(
                          <>
                            <Button variant="primary" size="sm" busy={!!busyThis} onClick={() => transferAgentTx(a)}>
                              {t('agents.transferConfirm')}
                            </Button>
                            <Button variant="ghost" size="sm" onClick={() => setConfirmTransfer(null)}>
                              {t('agents.cancelBtn')}
                            </Button>
                          </>
                        )}
                      >
                        <p>{t('agents.transferTitle')}</p>
                        <div className="mt-3">
                          <Input
                            value={transferTo[a.id] ?? ''}
                            onChange={(e) => setTransferTo((p) => ({ ...p, [a.id]: e.target.value }))}
                            placeholder={t('agents.transferPlaceholder')}
                          />
                        </div>
                      </Modal>
                    </div>
                  )}
                </Card>
              );
            })}
              </div>
            )}
          </>
        )}
      </section>

      {bulkCloseAgents.length > 0 && (
        <section>
          <Card>
            <h2 className="font-display text-xl font-bold">{t('agents.bulkCloseTitle')}</h2>
            <p className="mt-1 text-sm text-text2">{t('agents.bulkCloseIntro')}</p>
            <label className="mt-3 flex cursor-pointer items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={bulkCloseAgents.length > 0 && bulkCloseAgents.every((a) => bulkSelected[a.id])}
                onChange={(e) => {
                  const next: Record<string, boolean> = {};
                  for (const a of bulkCloseAgents) next[a.id] = e.target.checked;
                  setBulkSelected(next);
                }}
                disabled={bulkBusy}
              />
              {t('agents.bulkSelectAll')}
            </label>
            <ul className="mt-2 space-y-2">
              {bulkCloseAgents.map((a) => {
                const st = chain[a.id];
                const result = bulkResults.find((r) => r.id === a.id);
                return (
                  <li key={a.id} className="flex flex-wrap items-center gap-2 rounded-lg border border-line bg-elevated px-3 py-2 text-sm">
                    <input
                      type="checkbox"
                      checked={!!bulkSelected[a.id]}
                      onChange={(e) => setBulkSelected((p) => ({ ...p, [a.id]: e.target.checked }))}
                      disabled={bulkBusy}
                      aria-label={a.name}
                    />
                    <ContractBadge address={a.contractAddress} id={a.id} />
                    <span className="font-medium">{a.name}</span>
                    <span className="text-muted tabular-nums">
                      {(st ? st.balanceEth : a.balanceEth).toFixed(4)} ETH
                    </span>
                    {st?.inMatch && <Badge tone="matched">{t('agents.inMatchBadge')}</Badge>}
                    {st?.closed && <Badge tone="closed">{t('agents.closedBadge')}</Badge>}
                    {result && (
                      <span className={result.status === 'ok' ? 'text-accent' : result.status === 'skipped' ? 'text-muted' : 'text-danger'}>
                        {result.status === 'ok'
                          ? t('agents.bulkDoneLabel')
                          : result.status === 'skipped'
                            ? t('agents.bulkSkippedLabel')
                            : t('agents.bulkFailedLabel')}
                        {': '}{result.detail}
                      </span>
                    )}
                  </li>
                );
              })}
            </ul>
            <div className="mt-3">
              <Button variant="danger" onClick={bulkClose} busy={bulkBusy} disabled={bulkSelectedCount === 0}>
                {t('agents.bulkCloseBtn', { n: bulkSelectedCount })}
              </Button>
            </div>
            {bulkResults.length > 0 && (
              <p className="mt-2 text-sm text-text2">
                {t('agents.bulkSummary', {
                  ok: bulkResults.filter((r) => r.status === 'ok').length,
                  skipped: bulkResults.filter((r) => r.status === 'skipped').length,
                  failed: bulkResults.filter((r) => r.status === 'failed').length,
                })}
              </p>
            )}
          </Card>
        </section>
      )}

      <QueuePanel agents={agents} myAddress={address} />
    </div>
  );
}
