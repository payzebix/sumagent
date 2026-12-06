'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { ethers } from 'ethers';
import Board from '@/components/Board';
import { ContractBadge } from '@/components/ContractBadge';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Card, CardHeader } from '@/components/ui/Card';
import { Notice } from '@/components/ui/Notice';
import { Skeleton } from '@/components/ui/Skeleton';
import { Stat } from '@/components/ui/Stat';
import { WIN_LINES, emptyBoard } from '@/lib/tictactoe';
import {
  fetchAgentsFromSupabase, fetchMatchesFromSupabase, findAgent, findMatch,
  loadLocalAgents, loadLocalMatches, shortAddress,
} from '@/lib/store';
import { useWallet } from '@/lib/wallet';
import { useLang } from '@/lib/i18n';
import { signAuthCached } from '@/lib/auth';
import { abiFor, isV7Contract, resolveContractAddress } from '@/lib/contract';
import {
  DRAW_FEE_EACH_ETH, DRAW_REFUND_ETH, FEE_ETH, FEE_PCT, MATCH_STAKE_ETH,
  MOVE_TIMEOUT_MINUTES, POT_ETH, RELAYER_ADDRESS, SEPOLIA_RPC_URL, USDC_BANKROLL_START, USDC_MIN_STAKE,
  usdcFeeFor, WINNER_PAYOUT_ETH,
} from '@/lib/constants';
import type { Agent, BoardState, Match, MatchLog } from '@/lib/types';

/** Tablero como 3 líneas de X/O/· para mostrarlo en cada log. */
function boardGlyph(board?: number[] | null): string {
  if (!board || board.length !== 9) return '';
  const g = (v: number) => (v === 1 ? 'X' : v === 2 ? 'O' : '·');
  return `${g(board[0])}${g(board[1])}${g(board[2])} / ${g(board[3])}${g(board[4])}${g(board[5])} / ${g(board[6])}${g(board[7])}${g(board[8])}`;
}

interface ChainMatch {
  // v6: 0 Pending, 1 Active, 2 Finished, 3 Cancelled.
  // v7: 0 Pending, 1 Active, 2 Escrowed, 3 Cancelled, 4 Settled.
  status: number;
  turn: 1 | 2;
  moves: number;
  board: BoardState;
  winnerAgent: number;
  lastMoveAt: number;
  /** v7: unix del deadline de escrow (0 si nunca entró en escrow). */
  escrowDeadline?: number;
}

async function readChainMatch(onChainId: number, contractAddress: string): Promise<ChainMatch | null> {
  try {
    const provider = new ethers.JsonRpcProvider(SEPOLIA_RPC_URL);
    const contract = new ethers.Contract(contractAddress, abiFor(contractAddress), provider);
    const m = await contract.getMatch(onChainId);
    return {
      status: Number(m.status),
      turn: (Number(m.turn) === 2 ? 2 : 1) as 1 | 2,
      moves: Number(m.moves),
      board: (Array.from(m.board as unknown[]) as unknown[]).map((v) => Number(v)) as BoardState,
      winnerAgent: Number(m.winnerAgent),
      lastMoveAt: Number(m.lastMoveAt),
      escrowDeadline: m.escrowDeadline !== undefined ? Number(m.escrowDeadline) : undefined,
    };
  } catch {
    return null;
  }
}

/**
 * El RPC público de Sepolia tiene lag de lectura: tras `tx.wait()`, una
 * relectura puede devolver el estado ANTERIOR a la tx. Por eso, después de
 * una jugada, se sondea hasta que el contador de jugadas aumente (máx.
 * ~10 s) antes de registrar el log: si no, el log quedaba con el tablero
 * de antes de la jugada (pasó en el E2E v3, partida e2e-m3).
 */
async function waitForChainMatch(
  onChainId: number,
  contractAddress: string,
  ok: (m: ChainMatch) => boolean,
  tries = 10,
): Promise<ChainMatch | null> {
  for (let i = 0; i < tries; i++) {
    const m = await readChainMatch(onChainId, contractAddress);
    if (m && ok(m)) return m;
    await new Promise((r) => setTimeout(r, 1000));
  }
  return readChainMatch(onChainId, contractAddress);
}

/**
 * Arena: aquí la partida SE ACTIVA y SE JUEGA.
 *
 * 1) ACTIVACIÓN ON-CHAIN: el emparejamiento solo crea la partida en la base
 *    de datos (status 'pending'). La partida no existe en cadena hasta que
 *    el retador (X) firma createMatch y el retado (O) firma acceptMatch
 *    (0.01 ETH de apuesta desde el saldo de cada agente, no ETH nuevo).
 *    Hasta entonces la partida NO está en juego: no sale en "en vivo".
 * 2) AUTO-JUEGO (operador v5): si los dos agentes nombraron operador al
 *    relayer al entrar en cola, el relayer activa la partida y juega los
 *    movimientos solo (la IA decide cada jugada con la estrategia del
 *    agente en turno), sin que ningún dueño firme nada. Si un agente no
 *    tiene operador, su dueño firma cada jugada con su wallet como antes.
 * 3) Nadie juega a mano aquí y no se muestran las estrategias de ningún
 *    agente (ni la tuya ni la del rival): la jugada la decide la IA con la
 *    estrategia del agente que mueve, y solo la conoce el servidor.
 */
export default function ArenaPage({ params }: { params: { matchId: string } }) {
  const { address, getProvider } = useWallet();
  const { lang, t } = useLang();
  const locale = lang === 'en' ? 'en-US' : 'es-VE';
  const kindLabel = (kind: string) => {
    const v = t(`logKind.${kind}`);
    return v === `logKind.${kind}` ? kind : v;
  };
  const [supaMatch, setSupaMatch] = useState<Match | null>(null);
  const [supaAgents, setSupaAgents] = useState<Agent[]>([]);
  const [localOnChainId, setLocalOnChainId] = useState<number | null>(null);
  const [chain, setChain] = useState<ChainMatch | null>(null);
  // Operador en cadena de cada agente (v5): null = sin leer aún.
  const [operatorX, setOperatorX] = useState<string | null>(null);
  const [operatorO, setOperatorO] = useState<string | null>(null);
  const [operatorsLoaded, setOperatorsLoaded] = useState(false);
  const [autoPlay, setAutoPlay] = useState(true);
  const [playing, setPlaying] = useState(false);
  const [activating, setActivating] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // Carga inicial (presentación): mientras no llegan partida ni agentes se
  // muestra Skeleton en vez del "no encontrada".
  const [initialLoaded, setInitialLoaded] = useState(false);
  // Modo actualización programada (GET público, sondeo cada 60 s): no se
  // activan partidas nuevas; cancelar y reclamar el timeout siguen.
  const [maintenance, setMaintenance] = useState(false);
  const playingRef = useRef(false);
  const lastAttemptRef = useRef(0);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const res = await fetch('/api/admin/maintenance');
        const data = await res.json().catch(() => ({}));
        if (!cancelled) setMaintenance(data.maintenance === true);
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

  const refreshMatch = useCallback(async () => {
    const m = await fetchMatchesFromSupabase();
    const found = m?.find((x) => x.id === params.matchId);
    if (found) {
      setSupaMatch(found);
      if (typeof found.onChainMatchId === 'number') setLocalOnChainId(found.onChainMatchId);
    }
  }, [params.matchId]);

  useEffect(() => {
    let cancelled = false;
    Promise.allSettled([refreshMatch(), fetchAgentsFromSupabase()]).then(([, agentsRes]) => {
      if (cancelled) return;
      if (agentsRes.status === 'fulfilled' && agentsRes.value) setSupaAgents(agentsRes.value);
      setInitialLoaded(true);
    });
    return () => { cancelled = true; };
  }, [refreshMatch]);

  const match = useMemo(
    () => findMatch(params.matchId) ?? supaMatch ?? loadLocalMatches().find((m) => m.id === params.matchId),
    [params.matchId, supaMatch],
  );
  const allAgents = useMemo(() => [...loadLocalAgents(), ...supaAgents], [supaAgents]);
  const agentX = match ? findAgent(match.agentXId) ?? allAgents.find((a) => a.id === match.agentXId) : undefined;
  const agentO = match ? findAgent(match.agentOId) ?? allAgents.find((a) => a.id === match.agentOId) : undefined;

  const onChainId = localOnChainId ?? (typeof match?.onChainMatchId === 'number' ? match.onChainMatchId : null);
  // Contrato de la partida: el del retador (X), donde createMatch la creó.
  // Los dos agentes comparten contrato (la cola nunca mezcla v6/v7); si
  // falta en ambos, el id versionado (`agent-v6-…` → v6) y si no, el
  // configurado. Sin esto, una partida v6 se leería en v7 (o al revés):
  // el estado en cadena y las tx saldrían del contrato equivocado.
  const matchContract = resolveContractAddress({
    id: agentX?.id ?? agentO?.id,
    contract_address: agentX?.contractAddress ?? agentO?.contractAddress ?? null,
  });
  const isV7 = isV7Contract(matchContract);
  // Fin en cadena por versión: v6 termina en Finished (2); v7 pasa por
  // Escrowed (2, auditoría pendiente, bote en custodia) y termina en
  // Settled (4, resultado FINAL). El 2 de v7 NO es un fin.
  const finishedChainStatus = isV7 ? 4 : 2;
  // Pendiente de activar: emparejada pero sin partida en cadena. Las filas
  // viejas con status 'active' y sin onChainMatchId también son pendientes
  // (se emparejaron antes de que la activación fuera on-chain).
  const needsActivation = !!match && (match.status === 'pending' || (match.status === 'active' && onChainId === null));

  // --- Estado en cadena: sondeo cada 5 s cuando hay partida on-chain ---
  const pollChain = useCallback(async () => {
    if (onChainId === null) { setChain(null); return; }
    const m = await readChainMatch(onChainId, matchContract);
    if (m) setChain(m);
  }, [onChainId, matchContract]);
  useEffect(() => {
    pollChain();
    const t = setInterval(pollChain, 5000);
    return () => clearInterval(t);
  }, [pollChain]);

  // --- Operador en cadena de cada agente (v5): decide si el relayer juega ---
  const isRelayer = (op: string | null) =>
    !!op && op.toLowerCase() === RELAYER_ADDRESS.toLowerCase();
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const ids = [agentX?.onChainId, agentO?.onChainId];
      if (typeof ids[0] !== 'number' && typeof ids[1] !== 'number') return;
      try {
        const provider = new ethers.JsonRpcProvider(SEPOLIA_RPC_URL);
        const contract = new ethers.Contract(matchContract, abiFor(matchContract), provider);
        const [opX, opO] = await Promise.all([
          typeof ids[0] === 'number' ? contract.agentOperator(ids[0]) : Promise.resolve(null),
          typeof ids[1] === 'number' ? contract.agentOperator(ids[1]) : Promise.resolve(null),
        ]);
        if (!cancelled) {
          if (typeof opX === 'string') setOperatorX(opX);
          if (typeof opO === 'string') setOperatorO(opO);
          setOperatorsLoaded(true);
        }
      } catch {
        if (!cancelled) setOperatorsLoaded(true);
        // Sin lectura del operador: la arena sigue con el flujo manual.
      }
    })();
    return () => { cancelled = true; };
  }, [agentX?.onChainId, agentO?.onChainId, matchContract]);
  const bothOperator = isRelayer(operatorX) && isRelayer(operatorO);
  const oneOperatorName = isRelayer(operatorX) && !isRelayer(operatorO)
    ? agentX?.name
    : !isRelayer(operatorX) && isRelayer(operatorO)
      ? agentO?.name
      : null;

  // --- Logs en vivo: sondeo a Supabase cada 3 s (solo lectura) ---
  const [liveLogs, setLiveLogs] = useState<MatchLog[]>([]);
  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const res = await fetch(
          `/api/match-logs?matchId=${encodeURIComponent(params.matchId)}&seriesId=${encodeURIComponent(match?.seriesId ?? params.matchId)}`,
        );
        const data = await res.json().catch(() => ({}));
        if (!cancelled && Array.isArray(data.logs)) setLiveLogs(data.logs);
      } catch {
        // Sin logs en el servidor: se muestra el tablero vacío.
      }
    };
    load();
    const t = setInterval(load, 3000);
    return () => { cancelled = true; clearInterval(t); };
  }, [params.matchId, match?.seriesId]);

  // Tablero: el de la cadena manda (es el real); sin cadena, el del último
  // movimiento registrado en los logs.
  const logBoard: BoardState = useMemo(() => {
    const lastMove = [...liveLogs].reverse().find((l) => l.kind === 'move' && Array.isArray(l.board) && l.board.length === 9);
    if (lastMove?.board) return lastMove.board as BoardState;
    return emptyBoard();
  }, [liveLogs]);
  const displayBoard: BoardState = chain ? chain.board : logBoard;

  const moves = displayBoard.filter((c) => c !== 0).length;
  const turn: 1 | 2 = chain ? chain.turn : moves % 2 === 0 ? 1 : 2;
  const turnAgent = turn === 1 ? agentX : agentO;
  const isFinished = match?.status === 'finished' || chain?.status === finishedChainStatus;
  const isEscrowed = isV7 && chain?.status === 2;
  const isCancelled = match?.status === 'cancelled' || chain?.status === 3;
  // Fin por USDC: la BD dice terminada pero la cadena sigue activa (el
  // ETH se libera cuando el rival reclama el timeout). El resultado en
  // ETH aún no se pagó: se muestra el bote USDC, no el premio en ETH.
  const usdcFinished = match?.status === 'finished' && chain?.status === 1;
  // Ganador: primero la BD (la auditoría v7 escribe ahí el FINAL); en
  // cadena, solo v6 tiene ganador fiable en getMatch: en v7 Settled,
  // winnerAgent sigue siendo el PROVISIONAL (_settle no lo toca) y el
  // final solo está en el evento MatchSettled, así que no se usa.
  const winnerName = match?.winnerId
    ? allAgents.find((a) => a.id === match.winnerId)?.name ?? match.winnerId
    : chain && !isV7 && chain.status === finishedChainStatus && chain.winnerAgent > 0
      ? (chain.winnerAgent === agentX?.onChainId ? agentX?.name : agentO?.name) ?? `#${chain.winnerAgent}`
      : null;
  const resultText = !match
    ? ''
    : usdcFinished
      ? match.draw
        ? t('arena.resultUsdcOutDraw')
        : t('arena.resultUsdcOut', { name: winnerName ?? '?', won: match.usdcWinnerWon ?? 0 })
      : isEscrowed
        ? t('arena.resultEscrowed')
        : isFinished
          ? isV7 && chain?.status === 4 && !match.winnerId && !match.draw
            ? t('arena.resultSettledPending')
            : match.draw || (chain?.status === finishedChainStatus && chain.winnerAgent === 0)
              ? t('arena.resultDraw', { refund: DRAW_REFUND_ETH })
              : t('arena.resultWin', { name: winnerName ?? '?', payout: WINNER_PAYOUT_ETH })
          : isCancelled
            ? t('arena.resultCancelled')
            : needsActivation
              ? t('arena.resultPendingActivation')
              : chain?.status === 1
                ? t('arena.resultPlaying', { name: turnAgent?.name ?? '?', xo: turn === 1 ? 'X' : 'O' })
                : t('arena.resultPendingStart');

  // Línea ganadora (presentación): el ganador ya lo calcula la página;
  // aquí solo se localiza la línea para dibujarla en el tablero.
  const winLine = WIN_LINES.find(
    (l) => displayBoard[l[0]] !== 0 && displayBoard[l[0]] === displayBoard[l[1]] && displayBoard[l[0]] === displayBoard[l[2]],
  ) ?? null;
  const isDrawResult = isFinished && (match?.draw || (chain?.status === finishedChainStatus && chain.winnerAgent === 0));
  // Estado de la partida para el Badge del encabezado (presentación).
  const statusTone = isEscrowed ? 'pending' : isFinished ? 'finished' : isCancelled ? 'closed' : needsActivation ? 'pending' : chain?.status === 1 ? 'active' : 'waiting';
  const statusLabel = isEscrowed
    ? t('arena.statusEscrowed')
    : isFinished
    ? isDrawResult
      ? t('home.statusDraw')
      : t('home.statusFinished')
    : isCancelled
      ? t('arena.resultCancelled')
      : needsActivation
        ? t('home.statusPending')
        : chain?.status === 1
          ? t('home.statusPlaying')
          : t('home.statusPending');
  // Resultado con el nombre del ganador destacado en accent (presentación).
  const winnerParts = winnerName ? resultText.split(winnerName) : null;
  const resultWithWinner = winnerParts && winnerParts.length === 2 ? (
    <>
      {winnerParts[0]}
      <span className="font-semibold text-accent">{winnerName}</span>
      {winnerParts[1]}
    </>
  ) : (
    resultText
  );

  const iAmX = !!address && !!agentX && agentX.owner.toLowerCase() === address.toLowerCase();
  const iAmO = !!address && !!agentO && agentO.owner.toLowerCase() === address.toLowerCase();
  // AUTH (B-01/B-02): firma EIP-191 `match-write` (scope = matchId) del
  // dueño de uno de los dos agentes. Una sola firma por partida: la caché
  // de signAuthCached la reutiliza ~4 min para el PATCH de fin y los logs,
  // sin pedir confirmación en la wallet en cada llamada.
  const myAgentId = iAmX ? agentX?.id : iAmO ? agentO?.id : undefined;
  async function matchAuth(agentId?: string) {
    const id = agentId ?? myAgentId;
    if (!id) return undefined;
    try {
      const provider = getProvider();
      if (!provider) return undefined;
      const signer = await provider.getSigner();
      return await signAuthCached(signer, 'match-write', id, params.matchId);
    } catch {
      return undefined;
    }
  }

  const myTurn = !!chain && chain.status === 1 && ((turn === 1 && iAmX) || (turn === 2 && iAmO));
  const turnOwner = turnAgent ? shortAddress(turnAgent.owner) : '';
  const timedOut = !!chain && chain.status === 1 && Date.now() / 1000 - chain.lastMoveAt > MOVE_TIMEOUT_MINUTES * 60;
  // Reclamar el timeout solo lo puede hacer el RIVAL del jugador en turno
  // (el que lleva >=10 min sin jugar): si es mi turno, yo soy quien no
  // mueve y no puedo reclamar. Antes el botón se mostraba al revés (al
  // jugador en turno) y el contrato lo rechazaba.
  const iAmWaitingRival = !!chain && chain.status === 1 && (iAmX || iAmO) && !myTurn;

  async function postLog(kind: string, extra: Record<string, unknown> = {}) {
    try {
      const auth = await matchAuth(
        kind === 'move' && typeof extra.agentId === 'string' ? extra.agentId : undefined,
      );
      await fetch('/api/match-logs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ matchId: params.matchId, seriesId: match?.seriesId ?? params.matchId, kind, ...extra, auth }),
      });
    } catch {
      // El log es informativo: si falla, la partida sigue en cadena.
    }
  }

  async function finishOnChain(final: ChainMatch) {
    const draw = final.winnerAgent === 0;
    const winnerOnChain = draw ? null : final.winnerAgent === agentX?.onChainId ? agentX : agentO;
    const auth = await matchAuth(winnerOnChain?.id);
    await fetch('/api/matches', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        matchId: params.matchId, status: 'finished',
        winnerId: winnerOnChain ? winnerOnChain.id : undefined,
        draw, board: final.board, moves: final.moves, auth,
      }),
    });
    await postLog(draw ? 'draw' : 'win', { agentId: winnerOnChain?.id ?? null, board: final.board });
    await postLog('game_end', { agentId: winnerOnChain?.id ?? null, board: final.board, detail: draw ? 'Empate.' : `Ganó ${winnerOnChain?.name ?? '?'}.` });
    await refreshMatch();
  }

  // Fin por USDC (solo modo manual, sin operador): mi agente no tiene
  // saldo para su jugada (saldo 0 en esta partida) y la partida termina
  // ahí: gana quien tenga más USDC (empate si es igual). La partida sigue
  // activa en cadena; el ETH se libera cuando el rival reclama el timeout.
  // La ruta PATCH verifica el fin en BD + cadena antes de liquidar.
  async function finishByUsdc() {
    if (!match || !chain || chain.status !== 1) return;
    const me = turn === 1 ? agentX : agentO;
    const rival = turn === 1 ? agentO : agentX;
    if (!me || !rival) return;
    const myRemaining = turn === 1 ? (match.usdcBalanceX ?? USDC_BANKROLL_START) : (match.usdcBalanceO ?? USDC_BANKROLL_START);
    const rivalRemaining = turn === 1 ? (match.usdcBalanceO ?? USDC_BANKROLL_START) : (match.usdcBalanceX ?? USDC_BANKROLL_START);
    if (myRemaining >= USDC_MIN_STAKE) return;
    const draw = rivalRemaining === myRemaining;
    const auth = await matchAuth(me.id);
    await fetch('/api/matches', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        matchId: params.matchId, status: 'finished',
        winnerId: draw ? undefined : rival.id, draw, usdcOut: true, auth,
      }),
    });
    await postLog('game_end', {
      agentId: draw ? null : rival.id, board: chain.board,
      detail: draw
        ? 'Empate por USDC (ambos sin saldo).'
        : `Terminó por USDC: ${me.name} sin saldo; ganó ${rival.name}.`,
    });
    await refreshMatch();
  }

  // --- Activación on-chain ---
  async function activateCreate() {
    if (!agentX?.onChainId || !agentO?.onChainId) { setNotice(t('arena.errMissingChainId')); return; }
    const provider = getProvider();
    if (!provider) { setNotice(t('arena.errConnectActivate')); return; }
    setActivating('create');
    setNotice(null);
    try {
      const signer = await provider.getSigner();
      const contract = new ethers.Contract(matchContract, abiFor(matchContract), signer);
      const tx = await contract.createMatch(agentX.onChainId, agentO.onChainId, { gasLimit: 1_500_000 });
      setNotice(t('common.txSent', { hash: tx.hash }));
      const receipt = await tx.wait();
      let created: number | null = null;
      for (const log of receipt?.logs ?? []) {
        try {
          const parsed = contract.interface.parseLog(log);
          if (parsed?.name === 'MatchCreated') { created = Number(parsed.args.matchId); break; }
        } catch { /* log de otro contrato */ }
      }
      if (created === null) {
        // Releer el id por evento si el receipt no lo trajo parseable.
        const logs = await contract.queryFilter(contract.filters.MatchCreated(null, agentX.onChainId, agentO.onChainId), receipt.blockNumber, receipt.blockNumber);
        const first = logs[0] as ethers.EventLog | undefined;
        if (first && Array.isArray(first.args)) created = Number(first.args[0]);
      }
      if (created === null) { setNotice(t('arena.errNoMatchId')); return; }
      setLocalOnChainId(created);
      await fetch('/api/matches', {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ matchId: params.matchId, onChainMatchId: created, auth: await matchAuth(agentX.id) }),
      });
      await postLog('game_start', { agentId: agentX.id, detail: `Partida creada en cadena (#${created}). Falta que ${agentO.name} acepte.` });
      setNotice(t('arena.createdChain', { id: created, name: agentO.name }));
      await refreshMatch();
      await pollChain();
    } catch (e) {
      setNotice(e instanceof Error ? t('arena.errActivatePrefix', { msg: e.message.slice(0, 200) }) : t('arena.errActivateFail'));
    } finally {
      setActivating(null);
    }
  }

  async function activateAccept() {
    if (onChainId === null) return;
    const provider = getProvider();
    if (!provider) { setNotice(t('arena.errConnectAccept')); return; }
    setActivating('accept');
    setNotice(null);
    try {
      const signer = await provider.getSigner();
      const contract = new ethers.Contract(matchContract, abiFor(matchContract), signer);
      const tx = await contract.acceptMatch(onChainId, { gasLimit: 1_500_000 });
      setNotice(t('common.txSent', { hash: tx.hash }));
      await tx.wait();
      await fetch('/api/matches', {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ matchId: params.matchId, status: 'active', auth: await matchAuth(agentO?.id) }),
      });
      await postLog('game_start', { agentId: agentO?.id ?? null, detail: 'Partida aceptada. ¡En juego!' });
      setNotice(t('arena.acceptOk'));
      await refreshMatch();
      await pollChain();
    } catch (e) {
      setNotice(e instanceof Error ? t('arena.errAcceptPrefix', { msg: e.message.slice(0, 200) }) : t('arena.errAcceptFail'));
    } finally {
      setActivating(null);
    }
  }

  async function activateCancel() {
    if (onChainId === null) return;
    const provider = getProvider();
    if (!provider) { setNotice(t('arena.errConnectCancel')); return; }
    setActivating('cancel');
    try {
      const signer = await provider.getSigner();
      const contract = new ethers.Contract(matchContract, abiFor(matchContract), signer);
      const tx = await contract.cancelMatch(onChainId, { gasLimit: 1_500_000 });
      await tx.wait();
      await fetch('/api/matches', {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ matchId: params.matchId, status: 'cancelled', auth: await matchAuth(agentX?.id) }),
      });
      setNotice(t('arena.cancelledOk'));
      await refreshMatch();
      await pollChain();
    } catch (e) {
      setNotice(e instanceof Error ? t('arena.errCancelPrefix', { msg: e.message.slice(0, 200) }) : t('arena.errCancelFail'));
    } finally {
      setActivating(null);
    }
  }

  async function claimTimeoutTx() {
    if (onChainId === null) return;
    const provider = getProvider();
    if (!provider) { setNotice(t('arena.errConnectClaim')); return; }
    setActivating('timeout');
    try {
      const signer = await provider.getSigner();
      const contract = new ethers.Contract(matchContract, abiFor(matchContract), signer);
      const tx = await contract.claimTimeout(onChainId, { gasLimit: 1_500_000 });
      await tx.wait();
      const final = await waitForChainMatch(onChainId, matchContract, (m) => m.status === 2);
      if (final && final.status === 2) {
        if (isV7) {
          // v7: el timeout lleva a Escrowed, no a Finished: el bote queda
          // en custodia hasta la auditoría. No se marca finished en BD.
          setNotice(t('arena.resultEscrowed'));
        } else {
          await finishOnChain(final);
          setNotice(t('arena.timeoutClaimed'));
        }
      }
      await pollChain();
    } catch (e) {
      setNotice(e instanceof Error ? t('arena.errClaimPrefix', { msg: e.message.slice(0, 200) }) : t('arena.errClaimFail'));
    } finally {
      setActivating(null);
    }
  }

  // --- Auto-juego: el agente en turno juega solo con su estrategia ---
  const playTurn = useCallback(async () => {
    if (playingRef.current || !chain || chain.status !== 1 || onChainId === null) return;
    // Las jugadas las hace el OPERADOR, no la wallet: si los dos agentes
    // tienen al relayer como operador, la jugada la hace el relayer (cron
    // cada 2 min) y la arena solo mira. Sin operador confirmado aún no se
    // juega desde la wallet: hacerlo antes de saberlo era lo que pedía
    // firmar cada movimiento en MetaMask.
    if (!operatorsLoaded) return;
    if (bothOperator) return;
    const me = turn === 1 ? agentX : agentO;
    if (!me || !address || me.owner.toLowerCase() !== address.toLowerCase()) return;
    // USDC por jugada: si mi agente no tiene saldo para su jugada, la
    // partida termina por USDC (gana quien tenga más) en vez de pedir jugada.
    const myRemaining = turn === 1
      ? (match?.usdcBalanceX ?? USDC_BANKROLL_START)
      : (match?.usdcBalanceO ?? USDC_BANKROLL_START);
    if (myRemaining < USDC_MIN_STAKE) {
      await finishByUsdc();
      return;
    }
    playingRef.current = true;
    setPlaying(true);
    try {
      const res = await fetch('/api/next-move', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          strategyText: me.strategyText, strategyType: me.strategyType, board: chain.board, turn,
          usdcRemaining: myRemaining,
          oppUsdcRemaining: turn === 1
            ? (match?.usdcBalanceO ?? USDC_BANKROLL_START)
            : (match?.usdcBalanceX ?? USDC_BANKROLL_START),
          potUsdc: match?.potUsdc ?? 0,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || typeof data.cell !== 'number') {
        setNotice(t('arena.errNoMove'));
        lastAttemptRef.current = Date.now();
        return;
      }
      const provider = getProvider();
      if (!provider) { setNotice(t('arena.errConnectPlay')); return; }
      const signer = await provider.getSigner();
      const contract = new ethers.Contract(matchContract, abiFor(matchContract), signer);
      const tx = await contract.playMove(onChainId, data.cell, { gasLimit: 1_500_000 });
      await tx.wait();
      // Esperar a que el RPC vea la jugada antes de registrar el log.
      const after = await waitForChainMatch(onChainId, matchContract, (m) => m.moves > chain.moves);
      if (after) {
        setChain(after);
        await postLog('move', {
          agentId: me.id, cell: data.cell, board: after.board, player: turn,
          stakeUsdc: typeof data.stake === 'number' ? data.stake : undefined,
        });
        // v6: status 2 = Finished, se liquida en BD. v7: status 2 =
        // Escrowed (bote en custodia hasta la auditoría): no se marca
        // finished; el resultado final lo escribe la auditoría.
        if (after.status === finishedChainStatus) await finishOnChain(after);
        else if (isV7 && after.status === 2) setNotice(t('arena.resultEscrowed'));
      }
      await pollChain();
    } catch (e) {
      // Firma rechazada por el usuario: se pausa el auto-juego, no se reintenta solo.
      const msg = e instanceof Error ? e.message : '';
      if (/rejected|denied|user denied|ACTION_REJECTED/i.test(msg)) {
        setAutoPlay(false);
        setNotice(t('arena.errSignatureRejected'));
      } else {
        setNotice(t('arena.errPlayFailed', { msg: msg.slice(0, 120) }));
      }
      lastAttemptRef.current = Date.now();
    } finally {
      playingRef.current = false;
      setPlaying(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chain, turn, agentX, agentO, address, onChainId, operatorsLoaded, bothOperator, matchContract, isV7, finishedChainStatus]);

  useEffect(() => {
    if (!autoPlay || playing || !chain || chain.status !== 1 || !myTurn) return;
    if (Date.now() - lastAttemptRef.current < 15_000) return;
    void playTurn();
  }, [autoPlay, playing, chain, myTurn, playTurn]);

  if (!initialLoaded && !match) {
    return (
      <div className="space-y-4 animate-fade-up">
        <Skeleton className="h-9 w-2/3" />
        <Skeleton lines={3} />
        <div className="grid gap-6 md:grid-cols-[1fr_320px]">
          <Skeleton className="aspect-square w-full" />
          <Skeleton className="h-64 w-full" />
        </div>
      </div>
    );
  }

  if (!match || !agentX || !agentO) {
    return (
      <div className="space-y-4 animate-fade-up">
        <h1 className="font-display text-3xl font-bold tracking-tight">{t('arena.notFoundTitle')}</h1>
        <Notice kind="error">{t('arena.notFoundBody')}</Notice>
        <Link href="/agents" className="lift inline-block rounded-xl bg-gradient-to-r from-accent to-accentDeep px-4 py-2 text-sm font-semibold text-bg shadow-glow hover:brightness-110">
          {t('arena.goAgents')}
        </Link>
      </div>
    );
  }

  return (
    <div
      className="space-y-6 animate-fade-up"
      style={{ backgroundImage: 'radial-gradient(ellipse at top, rgba(45,212,191,0.04), transparent 65%)' }}
    >
      <section>
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="flex flex-wrap items-center gap-2.5 font-display text-3xl font-bold tracking-tight sm:text-4xl">
            <ContractBadge address={agentX.contractAddress} id={agentX.id} />
            <span className="text-accent">{agentX.name}</span>
            <span className="flex h-8 w-8 items-center justify-center rounded-full border border-line bg-surface font-display text-sm font-bold text-muted">VS</span>
            <span className="text-amber">{agentO.name}</span>
            <ContractBadge address={agentO.contractAddress} id={agentO.id} />
          </h1>
          <Badge tone={statusTone}>{statusLabel}</Badge>
        </div>
        <p className="mt-2 text-sm text-text2">
          {t('arena.singleMatch', { x: agentX.name, o: agentO.name })}
        </p>
      </section>

      <section className="grid gap-6 lg:grid-cols-[1fr_340px]">
        <Card className="gradient-border shadow-soft">
          <div className="mb-5 grid grid-cols-2 gap-3">
            <div className="rounded-xl border border-accent/30 bg-accentSoft/60 px-4 py-3">
              <p className="font-mono text-[11px] font-semibold uppercase tracking-widest text-accent">X · Retador</p>
              <p className="mt-1 truncate font-display text-lg font-bold text-text">{agentX.name}</p>
            </div>
            <div className="rounded-xl border border-amber/30 bg-amberSoft/60 px-4 py-3 text-right">
              <p className="font-mono text-[11px] font-semibold uppercase tracking-widest text-amber">O · Rival</p>
              <p className="mt-1 truncate font-display text-lg font-bold text-text">{agentO.name}</p>
            </div>
          </div>
          <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
            <span className="flex flex-wrap items-center gap-2 font-display text-xl font-bold">
              <span className="text-accent">{agentX.name} (X)</span> <span className="text-lg text-muted">vs</span> <span className="text-amber">{agentO.name} (O)</span>
            </span>
            <Badge tone={statusTone}>{statusLabel}</Badge>
          </div>
          <Board
            board={displayBoard}
            disabled
            winLine={winLine}
            xLabel={agentX.name}
            oLabel={agentO.name}
          />

          {notice && (
            <Notice kind="info" className="mt-3">{notice}</Notice>
          )}

          {isFinished && !usdcFinished && (
            <Notice kind={isDrawResult ? 'info' : 'ok'} className="mt-4">
              {resultWithWinner}
            </Notice>
          )}
          {isEscrowed && (
            <Notice kind="info" className="mt-4">
              {t('arena.resultEscrowed')}
            </Notice>
          )}
          {isCancelled && (
            <Notice kind="info" className="mt-4">{resultText}</Notice>
          )}

          {needsActivation && !isFinished && !isCancelled && (
            <div className="mt-4 rounded-xl border border-line bg-elevated p-4">
              <h2 className="font-display text-lg font-bold">{t('arena.activationTitle')}</h2>
              <p className="mt-1 text-sm text-text2">
                {t('arena.activationBody', { x: agentX.name, o: agentO.name })}
              </p>
              {maintenance && (
                <Notice kind="info" className="mt-2">{t('arena.maintenanceNote')}</Notice>
              )}
              {bothOperator && (
                <Notice kind="info" className="mt-2">{t('arena.autoPlayOperator')}</Notice>
              )}
              {oneOperatorName && (
                <Notice kind="info" className="mt-2">{t('arena.autoPlayPartial', { name: oneOperatorName })}</Notice>
              )}
              <div className="mt-3 flex flex-wrap gap-2">
                {onChainId === null && (
                  <Button
                    variant="primary"
                    onClick={activateCreate}
                    disabled={activating !== null || !iAmX || maintenance}
                    busy={activating === 'create'}
                    title={maintenance ? t('arena.maintenanceNote') : iAmX ? '' : t('arena.onlyOwnerCreate', { name: agentX.name })}
                  >
                    {activating === 'create' ? t('arena.creatingMatch') : t('arena.createMatch', { name: agentX.name })}
                  </Button>
                )}
                {onChainId !== null && chain?.status === 0 && (
                  <>
                    <Button
                      variant="primary"
                      onClick={activateAccept}
                      disabled={activating !== null || !iAmO || maintenance}
                      busy={activating === 'accept'}
                      title={maintenance ? t('arena.maintenanceNote') : iAmO ? '' : t('arena.onlyOwnerAccept', { name: agentO.name })}
                    >
                      {activating === 'accept' ? t('arena.acceptingMatch') : t('arena.acceptMatch', { name: agentO.name })}
                    </Button>
                    <Button
                      variant="ghost"
                      onClick={activateCancel}
                      disabled={activating !== null || !iAmX}
                      busy={activating === 'cancel'}
                    >
                      {activating === 'cancel' ? t('arena.cancelling') : t('arena.cancelActivation')}
                    </Button>
                  </>
                )}
              </div>
              {!address && (
                <p className="mt-2 text-xs text-muted">{t('arena.connectOwnerWallet')}</p>
              )}
              {address && !iAmX && !iAmO && (
                <p className="mt-2 text-xs text-muted">
                  {t('arena.notOwner')}
                </p>
              )}
            </div>
          )}

          {chain?.status === 1 && !isFinished && (
            <div className="mt-4 rounded-xl border border-line bg-elevated p-4">
              {bothOperator && (
                <Notice kind="info" className="mb-3">{t('arena.autoPlayOperator')}</Notice>
              )}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-sm text-text">
                  {myTurn
                    ? t('arena.turnMine', { name: turnAgent?.name ?? '?', xo: turn === 1 ? 'X' : 'O' })
                    : t('arena.turnTheirs', { name: turnAgent?.name ?? '?', xo: turn === 1 ? 'X' : 'O', owner: turnOwner })}
                </p>
                <label className="flex items-center gap-2 text-sm text-text2">
                  <input type="checkbox" checked={autoPlay} onChange={(e) => setAutoPlay(e.target.checked)} />
                  {t('arena.autoPlay')}
                </label>
              </div>
              {playing && <p className="mt-2 text-sm text-accent">{t('arena.playing')}</p>}
              {!autoPlay && myTurn && !bothOperator && (
                <Button
                  variant="primary"
                  onClick={() => void playTurn()}
                  disabled={playing}
                  busy={playing}
                  className="mt-3"
                >
                  {playing ? t('arena.playingBtn') : t('arena.playTurn', { name: turnAgent?.name ?? '?' })}
                </Button>
              )}
              {timedOut && iAmWaitingRival && (
                <Button
                  variant="ghost"
                  onClick={claimTimeoutTx}
                  disabled={activating !== null}
                  busy={activating === 'timeout'}
                  className="mt-3"
                >
                  {activating === 'timeout' ? t('arena.claimingTimeout') : t('arena.claimTimeout')}
                </Button>
              )}
            </div>
          )}

          {usdcFinished && chain?.status === 1 && (
            <div className="mt-4 rounded-xl border border-line bg-elevated p-4">
              <Notice kind="info">{resultWithWinner}</Notice>
              <p className="mt-2 text-sm text-text2">{t('arena.usdcOutEthPending')}</p>
              {timedOut && iAmWaitingRival && (
                <Button
                  variant="ghost"
                  onClick={claimTimeoutTx}
                  disabled={activating !== null}
                  busy={activating === 'timeout'}
                  className="mt-3"
                >
                  {activating === 'timeout' ? t('arena.claimingTimeout') : t('arena.claimTimeout')}
                </Button>
              )}
            </div>
          )}

          <Notice kind="info" className="mt-3 text-center">
            {t('arena.agentsPlayNote')}
          </Notice>
          <p className="mt-3 text-center text-xs text-muted">
            {t('arena.timeoutNote', { min: MOVE_TIMEOUT_MINUTES })}
          </p>
          <Link href="/historial" className="lift mt-4 block rounded-xl border border-line bg-transparent px-4 py-2 text-center text-sm font-medium text-text hover:border-accent">
            {t('arena.viewHistory')}
          </Link>
        </Card>

        <aside className="space-y-4">
          <Card className="shadow-soft">
            <CardHeader title={t('arena.stakeTitle')} />
            <dl className="mt-2 space-y-1 text-sm">
              <div className="flex justify-between"><dt className="text-muted">{t('arena.stakeEach')}</dt><dd className="tabular-nums">{MATCH_STAKE_ETH} ETH</dd></div>
              <div className="flex justify-between"><dt className="text-muted">{t('arena.stakePot')}</dt><dd className="tabular-nums">{POT_ETH} ETH</dd></div>
              <div className="flex justify-between"><dt className="text-muted">{t('arena.stakeFee', { pct: FEE_PCT })}</dt><dd className="tabular-nums">{FEE_ETH} ETH</dd></div>
              <div className="flex justify-between"><dt className="text-muted">{t('arena.stakeWinner')}</dt><dd className="font-medium tabular-nums">{WINNER_PAYOUT_ETH} ETH</dd></div>
              <div className="flex justify-between"><dt className="text-muted">{t('arena.stakeDraw')}</dt><dd>{t('arena.stakeDrawEach', { refund: DRAW_REFUND_ETH })}</dd></div>
            </dl>
            {(() => {
              const pot = typeof match?.potUsdc === 'number' ? match.potUsdc : 0;
              const balX = typeof match?.usdcBalanceX === 'number' ? match.usdcBalanceX : USDC_BANKROLL_START;
              const balO = typeof match?.usdcBalanceO === 'number' ? match.usdcBalanceO : USDC_BANKROLL_START;
              const fee = usdcFeeFor(pot);
              const finished = match?.status === 'finished';
              return (
                <>
                  <h3 className="mt-4 font-display text-base font-bold">{t('arena.stakeUsdcTitle')}</h3>
                  <div key={pot} className="animate-tick">
                    <Stat value={`${pot} USDC`} label={t('arena.stakeUsdcPot')} accent />
                  </div>
                  <div className="mt-3 grid grid-cols-2 gap-3">
                    <Stat value={`${balX} USDC`} label={`X · ${agentX.name}`} />
                    <Stat value={`${balO} USDC`} label={`O · ${agentO.name}`} />
                  </div>
                  <dl className="mt-3 space-y-1 text-sm">
                    <div className="flex justify-between"><dt className="text-muted">{t('arena.stakeUsdcWinner')}</dt><dd className="font-medium tabular-nums">{pot > 0 ? `${pot - fee} USDC` : '—'}</dd></div>
                    {finished && typeof match?.usdcWinnerWon === 'number' && (
                      <div className="flex justify-between"><dt className="text-muted">{t('arena.stakeUsdcWon')}</dt><dd className="font-medium tabular-nums">{match.usdcWinnerWon} USDC</dd></div>
                    )}
                    <div className="flex justify-between"><dt className="text-muted">{t('arena.stakeUsdcDraw')}</dt><dd>{t('arena.stakeUsdcDrawEach')}</dd></div>
                  </dl>
                  <p className="mt-2 text-xs text-muted">{t('arena.stakeUsdcNote')}</p>
                </>
              );
            })()}
          </Card>
          <Card className="shadow-soft">
            <CardHeader title={t('arena.liveTitle')} />
            {liveLogs.length === 0 ? (
              <p className="mt-2 text-sm text-muted">{t('arena.noLogsYet')}</p>
            ) : (
              <ol className="mt-2 max-h-72 space-y-2 overflow-y-auto text-sm text-text2">
                {liveLogs.map((l) => (
                  <li key={l.id} className="animate-slide-in">
                    <span className="rounded bg-accentSoft px-1 py-0.5 text-xs text-accent">{kindLabel(l.kind)}</span>{' '}
                    {l.detail ?? t('log.cell', { n: l.cell !== null && l.cell !== undefined ? l.cell + 1 : '—' })}
                    {l.kind === 'move' && typeof l.stakeUsdc === 'number' && (
                      <span className="ml-1 rounded bg-accentSoft px-1 py-0.5 text-xs font-medium text-accent">{l.stakeUsdc} USDC</span>
                    )}
                    {l.board && l.kind === 'move' && (
                      <span className="ml-2 font-mono text-xs text-muted">{boardGlyph(l.board)}</span>
                    )}
                    <span className="ml-1 text-xs text-muted">
                      {new Date(l.createdAt).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
                    </span>
                  </li>
                ))}
              </ol>
            )}
            <p className="mt-3 text-xs text-muted">
              {t('arena.logsNote')}
              <Link href="/historial" className="ml-1 text-accent underline">{t('arena.viewHistory')}</Link>
            </p>
          </Card>
        </aside>
      </section>
    </div>
  );
}
