// POST /api/mcp/sweep — sweeper de respaldo Gemini (5 min) para partidas MCP.
// Auth: x-relayer-secret (mismo check que lib/auth-server.ts isRelayerRequest).
// Lo llama el cron de la VM (scripts/mcp-fallback.mjs) cada 5 min.
//
// Lógica por pasada:
//   1) Carga las claves de operador MCP vigentes (mcp_operator_keys).
//   2) Partidas 'active' en BD con on_chain_match_id: lee getMatch en v9.
//   3) Si es el turno de un agente MCP (su operador on-chain es una clave de
//      sesión vigente de su dueño) y lleva >= 300 s sin mover (lastMoveAt),
//      pide la jugada a /api/next-move (Gemini con la estrategia del agente;
//      si el fetch falla, motor de reglas local) y la juega con la clave de
//      operador (gasLimit 500_000).
//   4) Descuenta el stake + 1 USDC de fee de respaldo del saldo USDC de esa
//      partida e inserta la fila en usdc_house_ledger (best-effort: esa tabla
//      la crea otro workstream en supabase/audit_tables.sql; si no existe,
//      se registra el fee en el log y la jugada sigue).
//   5) Registra la jugada en match_logs con kind='move' y detail
//      'mcp-fallback: ...' (el CHECK de match_logs no admite otro kind).
//
// Idempotencia: tras la jugada de respaldo el turno cambia, así que la misma
// partida no vuelve a dispararse; además se guarda un marcador en memoria
// (sweptAt, TTL 5 min) para no re-barrerla dentro de la misma pasada ni en
// pasadas seguidas. El sweeper NUNCA reclama timeouts ni liquida escrows.

import { NextResponse } from 'next/server';
import { ethers } from 'ethers';
import { supabaseServer, SUPABASE_SERVER_CONFIGURED } from '@/lib/supabase-server';
import { isRelayerRequest } from '@/lib/auth-server';
import { bestMove } from '@/lib/tictactoe';
import type { BoardState } from '@/lib/types';
import {
  MCP_FALLBACK_FEE_USDC,
  MCP_FALLBACK_IDLE_SECONDS,
  V9_CONTRACT_ADDRESS,
  agentDbRow,
  decryptOperatorKey,
  executeOperatorMove,
  isMissingTableError,
  matchDbRow,
  readV9Match,
  readV9Operator,
  v9Provider,
  defaultStakeFor,
} from '@/lib/mcp';

export const runtime = 'nodejs';

/** Marcador en memoria: onChainMatchId → unix ms del último barrido. */
const sweptAt = new Map<number, number>();

function recentlySwept(onChainMatchId: number): boolean {
  const at = sweptAt.get(onChainMatchId);
  if (!at) return false;
  if (Date.now() - at > MCP_FALLBACK_IDLE_SECONDS * 1000) {
    sweptAt.delete(onChainMatchId);
    return false;
  }
  return true;
}

export async function GET() {
  return NextResponse.json({
    ok: true,
    service: 'mcp-sweep',
    method: 'POST con x-relayer-secret',
    idleSeconds: MCP_FALLBACK_IDLE_SECONDS,
    fallbackFeeUsdc: MCP_FALLBACK_FEE_USDC,
    contract: V9_CONTRACT_ADDRESS,
  });
}

export async function POST(req: Request) {
  if (!isRelayerRequest(req)) {
    return NextResponse.json(
      { error: 'Falta el secreto del relayer (x-relayer-secret).', code: 'AUTH_REQUIRED' },
      { status: 401 },
    );
  }
  if (!SUPABASE_SERVER_CONFIGURED || !supabaseServer) {
    return NextResponse.json(
      { error: 'Supabase no configurado en el servidor.', code: 'MCP_DB_UNAVAILABLE' },
      { status: 503 },
    );
  }
  const db = supabaseServer;
  const nowSeconds = Math.floor(Date.now() / 1000);
  const nowIso = new Date().toISOString();
  const swept: Record<string, unknown>[] = [];
  const skipped: Record<string, unknown>[] = [];
  const errors: Record<string, unknown>[] = [];

  // 1) Claves de operador MCP vigentes.
  const { data: keyRows, error: keyErr } = await db
    .from('mcp_operator_keys')
    .select('owner_address, operator_address, encrypted_key, expires_at')
    .gt('expires_at', nowIso);
  if (keyErr) {
    if (isMissingTableError(keyErr)) {
      return NextResponse.json(
        {
          error: 'Tabla mcp_operator_keys no existe aún: aplica supabase/mcp_operator_keys.sql en el SQL Editor de Supabase.',
          code: 'MCP_OPERATOR_KEYS_MISSING',
        },
        { status: 503 },
      );
    }
    return NextResponse.json({ error: `No se pudieron leer las claves MCP: ${keyErr.message}` }, { status: 500 });
  }
  const keysByOwner = new Map<string, { operatorAddress: string; encryptedKey: string }>();
  for (const r of (keyRows ?? []) as { owner_address: string; operator_address: string; encrypted_key: string }[]) {
    keysByOwner.set(String(r.owner_address).toLowerCase(), {
      operatorAddress: String(r.operator_address).toLowerCase(),
      encryptedKey: String(r.encrypted_key),
    });
  }
  if (keysByOwner.size === 0) {
    return NextResponse.json({ ok: true, swept, skipped, errors, note: 'Sin sesiones MCP vigentes: nada que barrer.' });
  }

  // 2) Partidas activas en BD con id on-chain.
  const { data: matches, error: matchErr } = await db
    .from('matches')
    .select('id, on_chain_match_id, status')
    .eq('status', 'active')
    .not('on_chain_match_id', 'is', null)
    .limit(100);
  if (matchErr) {
    return NextResponse.json({ error: `No se pudieron leer las partidas: ${matchErr.message}` }, { status: 500 });
  }

  const origin = (() => {
    try {
      return new URL(req.url).origin;
    } catch {
      return (process.env.SUMAGENT_APP_URL || 'https://sumagent.vercel.app').replace(/\/$/, '');
    }
  })();

  for (const row of (matches ?? []) as { id: string; on_chain_match_id: number }[]) {
    const onChainMatchId = row.on_chain_match_id;
    try {
      if (recentlySwept(onChainMatchId)) {
        skipped.push({ matchId: row.id, onChainMatchId, reason: 'swept-recently' });
        continue;
      }
      const chain = await readV9Match(onChainMatchId);
      if (!chain) {
        skipped.push({ matchId: row.id, onChainMatchId, reason: 'chain-unreadable' });
        continue;
      }
      if (chain.status !== 1) {
        skipped.push({ matchId: row.id, onChainMatchId, reason: `not-active-${chain.statusLabel}` });
        continue;
      }
      const idleSeconds = nowSeconds - chain.lastMoveAt;
      if (chain.lastMoveAt <= 0 || idleSeconds < MCP_FALLBACK_IDLE_SECONDS) {
        skipped.push({ matchId: row.id, onChainMatchId, reason: 'not-idle', idleSeconds });
        continue;
      }
      const dbMatch = await matchDbRow(row.id);
      if (!dbMatch) {
        skipped.push({ matchId: row.id, onChainMatchId, reason: 'no-db-match' });
        continue;
      }
      const turnAgentOnChainId = chain.turn === 1 ? chain.agentX : chain.agentO;
      const turnAgentDbId = chain.turn === 1 ? dbMatch.agent_x_id : dbMatch.agent_o_id;
      const agentRow = await agentDbRow(turnAgentDbId);
      if (!agentRow || agentRow.contract_address?.toLowerCase() !== V9_CONTRACT_ADDRESS.toLowerCase()) {
        skipped.push({ matchId: row.id, onChainMatchId, reason: 'turn-agent-not-v9' });
        continue;
      }
      const key = keysByOwner.get(agentRow.owner_address);
      if (!key) {
        skipped.push({ matchId: row.id, onChainMatchId, reason: 'turn-agent-not-mcp' });
        continue;
      }
      const onChainOperator = await readV9Operator(turnAgentOnChainId);
      if (onChainOperator !== key.operatorAddress) {
        skipped.push({ matchId: row.id, onChainMatchId, reason: 'operator-not-mcp-key', onChainOperator });
        continue;
      }
      const privateKey = decryptOperatorKey(key.encryptedKey);
      if (!privateKey) {
        errors.push({ matchId: row.id, onChainMatchId, error: 'No se pudo descifrar la clave de operador (MCP_OPERATOR_ENCRYPTION_KEY).' });
        continue;
      }
      const isX = dbMatch.agent_x_id === turnAgentDbId;
      const balance = isX ? dbMatch.usdc_balance_x : dbMatch.usdc_balance_o;
      const oppBalance = isX ? dbMatch.usdc_balance_o : dbMatch.usdc_balance_x;
      const available = balance === null ? 100 : balance;
      if (available < 1) {
        skipped.push({ matchId: row.id, onChainMatchId, reason: 'usdc-out', agentId: turnAgentDbId });
        continue;
      }

      // 3) Jugada Gemini (con respaldo a reglas si el fetch falla).
      let cell = -1;
      let stake = defaultStakeFor(agentRow.strategy_type);
      try {
        const res = await fetch(`${origin}/api/next-move`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(25_000),
          body: JSON.stringify({
            strategyText: agentRow.strategy_text,
            strategyType: agentRow.strategy_type ?? 'equilibrada',
            board: chain.board,
            turn: chain.turn,
            usdcRemaining: available,
            oppUsdcRemaining: oppBalance ?? 100,
            potUsdc: dbMatch.pot_usdc,
          }),
        });
        if (res.ok) {
          const data = (await res.json()) as { cell?: number; stake?: number };
          if (typeof data.cell === 'number' && data.cell >= 0 && data.cell <= 8 && chain.board[data.cell] === 0) {
            cell = data.cell;
            if (typeof data.stake === 'number' && Number.isFinite(data.stake)) {
              stake = Math.max(1, Math.min(available, Math.floor(data.stake)));
            }
          }
        }
      } catch {
        // Cae al motor de reglas.
      }
      if (cell < 0) {
        cell = bestMove(chain.board as BoardState, chain.turn as 1 | 2);
        stake = Math.max(1, Math.min(available, defaultStakeFor(agentRow.strategy_type)));
      }
      if (cell < 0 || chain.board[cell] !== 0) {
        skipped.push({ matchId: row.id, onChainMatchId, reason: 'no-valid-cell' });
        continue;
      }

      // 4) Jugar con la clave de operador + fee de respaldo 1 USDC.
      const wallet = new ethers.Wallet(privateKey, v9Provider());
      const played = await executeOperatorMove({
        operatorWallet: wallet,
        onChainMatchId,
        cell,
        dbMatch,
        agentDbId: turnAgentDbId,
        stakeUsdc: stake,
        fallbackFeeUsdc: MCP_FALLBACK_FEE_USDC,
        isFallback: true,
      });
      sweptAt.set(onChainMatchId, Date.now());

      // 5) Libro de fees (best-effort: la tabla la crea otro workstream).
      let ledgerLogged = false;
      try {
        const { error: ledgerErr } = await db.from('usdc_house_ledger').insert({
          match_id: row.id,
          agent_id: turnAgentDbId,
          amount_usdc: MCP_FALLBACK_FEE_USDC,
          reason: 'fallback_fee',
        });
        ledgerLogged = !ledgerErr;
        if (ledgerErr) {
          console.warn(`[mcp-sweep] usdc_house_ledger no disponible (${ledgerErr.message}): fee 1 USDC de ${row.id} solo en match_logs.`);
        }
      } catch (e) {
        console.warn(`[mcp-sweep] usdc_house_ledger falló: ${String(e)}; fee 1 USDC de ${row.id} solo en match_logs.`);
      }

      swept.push({
        matchId: row.id,
        onChainMatchId,
        agentId: turnAgentDbId,
        cell,
        stakeUsdc: stake,
        fallbackFeeUsdc: MCP_FALLBACK_FEE_USDC,
        txHash: played.txHash,
        board: played.board,
        status: played.statusLabel,
        idleSeconds,
        ledgerLogged,
        warnings: played.warnings,
      });
    } catch (e) {
      errors.push({ matchId: row.id, onChainMatchId, error: String((e as Error)?.message ?? e) });
    }
  }

  return NextResponse.json({ ok: true, swept, skipped, errors, checkedMatches: (matches ?? []).length });
}
