// POST/GET /api/cron/relayer?group=r1|r2|r3|rmcp[&dryRun=1]
// Relayer v9 en Vercel: hace el trabajo del relayer de la VM sin levantar
// un agente por pasada. Lo llama cron-job.org cada 1 min (un job por grupo).
// Auth: x-relayer-secret (RELAYER_API_SECRET o CRON_JOB_SECRET, mismo
// check que lib/auth-server.ts). El secreto recibido se reenvía a las
// rutas internas (/api/audit, /api/matches, /api/match-logs, /api/next-move).
//
// SOLO v9: las partidas v6/v7/v8 no se tocan (están en pausa). Las partidas
// MCP en v9 SÍ se tocan en lo que es del relayer: juega el lado de la flota,
// reclama el timeout si el lado MCP se queda quieto más de 10 min, y r1
// liquida sus escrows como los de la flota. El lado MCP lo juega su propia
// IA (play_move / activate_match); el relayer nunca mueve por ella.
// Un grupo por llamada; el grupo r1 (R1N) es además el AUDITOR y por eso
// es el único que liquida escrows (settleMatch/settleDefault); r2/r3
// saltan la liquidación.
//
// LÍMITE Hobby: la función vive 10 s. Presupuesto de trabajo 8 s y como
// mucho 3 tx por pasada; una tx puede tardar un bloque (~12 s) en
// confirmar, así que la pasada puede morir a mitad de espera: TODO es
// recuperable en la pasada siguiente (aceptar un Pending creado,
// cerrar un Settled sin PATCH, liquidar un Escrowed). Nada se pierde,
// solo se retrasa un minuto. El turno dura 600 s, hay margen de sobra.
//
// Pasos por pasada (en orden): liquidar escrows PRIMERO (r1; la
// liquidacion tiene prioridad desde 2026-12-02 porque antes iba al final
// y el paso de activar se comia el presupuesto), activar pendientes (por
// lados: crea el grupo si X es suyo; acepta solo si O es suyo — el lado
// MCP lo activa su IA), jugar activas (solo el turno del grupo; si el
// turno MCP lleva más de 10 min quieto y el rival es del grupo, reclama
// el timeout), reclamar timeouts usdc_finished, limpiar pendientes viejos
// en cadena. Con mantenimiento ON no se activa nada nuevo (las activas se
// juegan y liquidan igual).
import { NextResponse } from 'next/server';
import { ethers } from 'ethers';
import { supabaseServer } from '@/lib/supabase-server';
import { isRelayerRequest } from '@/lib/auth-server';
import { SUMAGENT_V9_ABI } from '@/lib/abi-v9';
import { V9_CONTRACT_ADDRESS, SEPOLIA_RPC_URL } from '@/lib/constants';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 10; // tope Hobby: 10 s por invocación

const V9 = V9_CONTRACT_ADDRESS.toLowerCase();

// Claves de grupo verificadas en cadena el 2026-11-27. R1N es la clave
// nueva (auditor v9 desde el bloque 12223529); R2/R3 son las de siempre.
// RMCP (2026-11-30) es el relayer DEDICADO solo a los MCP del deployer
// (grupo rmcp): no opera flota LLM ni liquida escrows (eso lo hace r1).
// Las privadas viven en Vercel como vars sensibles; aquí solo direcciones.
// OJO: una dirección con un carácter de más o de menos desactiva el grupo
// ENTERO en silencio (isOperator nunca coincide) — el 2026-11-27 la de R3
// tenía un "39" de menos y ningún par R3 se activó hasta corregirlo.
// Verificar la longitud (40 hex) al tocar esto.
const GROUP_KEYS: Record<string, { address: string; envVar: string }> = {
  r1: { address: '0x6e60ab8bf651f6278cc6ec6b029f5e4fdea605cd', envVar: 'RELAYER_R1N_PRIVATE_KEY' },
  r2: { address: '0x5741f166d1063cd8d9e1f27efc2d8ebb26b6ad76', envVar: 'RELAYER_R2_PRIVATE_KEY' },
  r3: { address: '0x6d273278d2e97590737231dd1b39bdd2eee548b3', envVar: 'RELAYER_R3_PRIVATE_KEY' },
  rmcp: { address: '0x8566112b85a0f82123dfcd04b3ff524df4306efb', envVar: 'RELAYER_RMCP_PRIVATE_KEY' },
};

const CREATE_GAS = 1_500_000;
const PLAY_GAS = 300_000;
const SETTLE_GAS = 500_000;
const BUDGET_MS = 8000;
const MAX_TX_PER_PASS = 3;
const PENDING_TIMEOUT_MIN = 60;
const STAKE_DEFAULTS: Record<string, number> = { agresiva: 30, equilibrada: 15, defensiva: 5 };

/** Una tx enviada cuya confirmación no llegó antes del tope: la pasada
 * termina limpia y la siguiente continúa desde el estado en cadena. */
class TxPending extends Error {}

type AgentRow = {
  id: string;
  on_chain_id: number | null;
  contract_address: string | null;
  owner_address: string | null;
  strategy_text: string | null;
  strategy_type: string | null;
};

type MatchRow = {
  id: string;
  series_id: string | null;
  agent_x_id: string;
  agent_o_id: string;
  status: string;
  on_chain_match_id: number | null;
  moves?: number | null;
  pot_usdc?: number | null;
  usdc_balance_x?: number | null;
  usdc_balance_o?: number | null;
  created_at?: string;
};

export async function GET(req: Request) {
  return handle(req);
}

export async function POST(req: Request) {
  return handle(req);
}

async function handle(req: Request) {
  const started = Date.now();
  if (!isRelayerRequest(req)) {
    return NextResponse.json({ ok: false, error: 'No autorizado.', code: 'AUTH_FORBIDDEN' }, { status: 401 });
  }
  if (!supabaseServer) {
    return NextResponse.json({ ok: false, error: 'Supabase no configurado.', code: 'NOT_CONFIGURED' }, { status: 503 });
  }
  const url = new URL(req.url);
  const group = (url.searchParams.get('group') || '').toLowerCase();
  const dryRun = url.searchParams.get('dryRun') === '1';
  const g = GROUP_KEYS[group];
  if (!g) {
    return NextResponse.json({ ok: false, error: 'Falta ?group=r1|r2|r3|rmcp.' }, { status: 400 });
  }
  const pk = (process.env[g.envVar] || '').trim();
  if (!pk && !dryRun) {
    return NextResponse.json({ ok: false, error: `Falta ${g.envVar} en Vercel.`, code: 'KEY_NOT_CONFIGURED' }, { status: 503 });
  }
  const inboundSecret = (req.headers.get('x-relayer-secret') || '').trim();
  const origin = url.origin;
  const db = supabaseServer;

  const actions: string[] = [];
  let txs = 0;
  const timeLeft = () => Date.now() < started + BUDGET_MS;
  const canTx = () => !dryRun && txs < MAX_TX_PER_PASS && timeLeft();

  const provider = new ethers.JsonRpcProvider(SEPOLIA_RPC_URL);
  const wallet = pk ? new ethers.Wallet(pk, provider) : null;
  const read = new ethers.Contract(V9_CONTRACT_ADDRESS, SUMAGENT_V9_ABI, provider);
  const write = wallet ? new ethers.Contract(V9_CONTRACT_ADDRESS, SUMAGENT_V9_ABI, wallet) : null;

  async function api(path: string, body: unknown, method = 'POST') {
    // Tope adaptativo: nunca dejar que una llamada interna empuje la
    // función más allá de ~9,3 s (el tope de la plataforma es 10 s).
    const remain = Math.max(1000, Math.min(6000, started + 9300 - Date.now()));
    const res = await fetch(`${origin}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', 'x-relayer-secret': inboundSecret },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(remain),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`${path} HTTP ${res.status}: ${JSON.stringify(data).slice(0, 200)}`);
    return data;
  }

  /** Espera una confirmación con tope adaptativo: si no llega, la tx ya
   * está en la red y la próxima pasada continúa; la función responde
   * limpia en vez de morir por el tope de la plataforma. */
  async function waitTx(tx: ethers.ContractTransactionResponse) {
    const remain = Math.max(500, Math.min(4000, started + 9300 - Date.now()));
    const receipt = await Promise.race([
      tx.wait(),
      new Promise<null>((res) => setTimeout(() => res(null), remain)),
    ]);
    if (!receipt) throw new TxPending(`tx ${tx.hash} enviada, confirmación pendiente`);
    return receipt;
  }

  /** Id on-chain de la partida entre X y O (si se creó en los últimos
   * 2.000 bloques, ~7 h), para reconciliar un pendiente de BD cuya creación
   * quedó sin PATCH. Rango 2.000 (antes 10.000): los escaneos de eventos de
   * >2.000 bloques fallan en publicnode ("could not coalesce") y el
   * findMatchId devolvía null aunque la partida existiera. */
  async function findMatchId(x: number, o: number): Promise<number | null> {
    try {
      const latest = await provider.getBlockNumber();
      const events = await read.queryFilter(
        read.filters.MatchCreated(null, x, o),
        Math.max(0, latest - 2_000),
      );
      const last = events[events.length - 1] as ethers.EventLog | undefined;
      return last ? Number((last.args as unknown as { matchId: bigint }).matchId) : null;
    } catch {
      return null;
    }
  }

  const agentCache = new Map<string, AgentRow | null>();
  async function agentRow(dbId: string): Promise<AgentRow | null> {
    if (agentCache.has(dbId)) return agentCache.get(dbId) ?? null;
    const { data } = await db
      .from('agents')
      .select('id, on_chain_id, contract_address, owner_address, strategy_text, strategy_type')
      .eq('id', dbId)
      .maybeSingle();
    const row = (data as AgentRow | null) ?? null;
    agentCache.set(dbId, row);
    return row;
  }
  function isV9Agent(a: AgentRow | null): a is AgentRow & { on_chain_id: number } {
    return !!a && typeof a.on_chain_id === 'number'
      && (!a.contract_address || a.contract_address.trim().toLowerCase() === V9);
  }
  async function isOperator(onChainId: number): Promise<boolean> {
    try {
      const op = String(await read.agentOperator(onChainId)).toLowerCase();
      return op === g.address;
    } catch {
      return false;
    }
  }
  /** ¿Ese operador es una clave de sesión MCP vigente de ese dueño? */
  async function isMcpOperator(ownerAddress: string | null, operatorAddress: string): Promise<boolean> {
    if (!ownerAddress || !operatorAddress || operatorAddress === ethers.ZeroAddress) return false;
    try {
      const { data } = await db
        .from('mcp_operator_keys')
        .select('session_token_hash')
        .eq('owner_address', ownerAddress.toLowerCase())
        .eq('operator_address', operatorAddress.toLowerCase())
        .gt('expires_at', new Date().toISOString())
        .limit(1);
      return (data?.length ?? 0) > 0;
    } catch {
      return false;
    }
  }
  /** ¿Ese operador es uno de los relayers de la flota (R1N/R2/R3)? */
  function isGroupOperator(operatorAddress: string): boolean {
    const lower = (operatorAddress || '').toLowerCase();
    if (!lower || lower === ethers.ZeroAddress) return false;
    return Object.values(GROUP_KEYS).some((k) => k.address.toLowerCase() === lower);
  }
  async function isAuditor(): Promise<boolean> {
    try {
      const a = String(await read.auditor()).toLowerCase();
      return a === g.address;
    } catch {
      return false;
    }
  }
  async function maintenanceOn(): Promise<boolean> {
    try {
      const { data } = await db.from('app_settings').select('value').eq('key', 'maintenance_mode').maybeSingle();
      return (data as { value?: { enabled?: boolean } } | null)?.value?.enabled === true;
    } catch {
      return false;
    }
  }

  // ---- Liquidar una partida en escrow (solo r1: es el auditor) ----
  async function settleEscrowed(m: MatchRow, chain: ethers.Result): Promise<void> {
    if (group !== 'r1') return;
    const onChainId = Number(m.on_chain_match_id);
    const ax = await agentRow(m.agent_x_id);
    const ao = await agentRow(m.agent_o_id);
    if (!ax?.on_chain_id || !ao?.on_chain_id) return;
    const board = Array.from(chain.board as number[]).map((v) => Number(v));
    const moves = Number(chain.moves);
    const provisional = Number(chain.winnerAgent);
    const provisionalDb = provisional === 0 ? null : provisional === ax.on_chain_id ? m.agent_x_id : m.agent_o_id;
    const nowSec = Math.floor(Date.now() / 1000);
    const deadline = Number(chain.escrowDeadline || 0);
    if (deadline > 0 && nowSec >= deadline) {
      if (!canTx() || !write) return;
      try {
        const tx = await write.settleDefault(onChainId, { gasLimit: SETTLE_GAS });
        txs++;
        await waitTx(tx);
        await api('/api/matches', { matchId: m.id, status: 'finished', winnerId: provisionalDb || undefined, draw: provisional === 0, board, moves, settleTxHash: tx.hash }, 'PATCH');
        actions.push(`settleDefault ${m.id} #${onChainId} ${provisional === 0 ? 'empate' : `gana ${provisionalDb}`}`);
      } catch (e) {
        if (e instanceof TxPending) throw e;
        actions.push(`ERROR settleDefault ${m.id}: ${String((e as Error).message || e).slice(0, 120)}`);
      }
      return;
    }
    let audit: { finalWinnerAgentId?: number; allToFee?: boolean; verdict?: unknown };
    try {
      audit = await api('/api/audit', { matchId: m.id });
    } catch {
      actions.push(`skip escrow ${m.id}: auditoría no disponible`);
      return;
    }
    const finalOnChain = Number(audit.finalWinnerAgentId);
    const allToFee = audit.allToFee === true;
    const finalDb = allToFee || finalOnChain === 0
      ? null
      : finalOnChain === ax.on_chain_id ? m.agent_x_id : finalOnChain === ao.on_chain_id ? m.agent_o_id : null;
    if (!allToFee && finalOnChain !== 0 && !finalDb) return;
    if (!canTx() || !write) return;
    try {
      const tx = await write.settleMatch(onChainId, finalOnChain, allToFee, { gasLimit: SETTLE_GAS });
      txs++;
      await waitTx(tx);
      await api('/api/matches', { matchId: m.id, status: 'finished', winnerId: finalDb || undefined, draw: finalOnChain === 0 && !allToFee, auditAllToFee: allToFee, board, moves, settleTxHash: tx.hash }, 'PATCH');
      actions.push(`liquidada ${m.id} #${onChainId} ${allToFee ? 'todo al fee' : finalOnChain === 0 ? 'empate' : `gana ${finalDb}`}`);
    } catch (e) {
      if (e instanceof TxPending) throw e;
      actions.push(`ERROR liquidando ${m.id}: ${String((e as Error).message || e).slice(0, 120)}`);
    }
  }

  // ---- Recuperación: Settled en cadena pero 'active'/'escrowed' en BD ----
  async function finishSettled(m: MatchRow, chain: ethers.Result): Promise<void> {
    const onChainId = Number(m.on_chain_match_id);
    let finalOnChain: number;
    let allToFee = false;
    try {
      const latest = await provider.getBlockNumber();
      const events = await read.queryFilter(
        read.filters.MatchSettled(onChainId),
        Math.max(0, latest - 10_000),
      );
      const last = events[events.length - 1] as ethers.EventLog | undefined;
      if (!last) return;
      const args = last.args as unknown as { finalWinnerAgentId: bigint; allToFee: boolean };
      finalOnChain = Number(args.finalWinnerAgentId);
      allToFee = args.allToFee === true;
    } catch {
      return;
    }
    const ax = await agentRow(m.agent_x_id);
    const ao = await agentRow(m.agent_o_id);
    const finalDb = allToFee || finalOnChain === 0
      ? null
      : finalOnChain === ax?.on_chain_id ? m.agent_x_id : finalOnChain === ao?.on_chain_id ? m.agent_o_id : null;
    if (!allToFee && finalOnChain !== 0 && !finalDb) return;
    try {
      const board = Array.from(chain.board as number[]).map((v) => Number(v));
      await api('/api/matches', { matchId: m.id, status: 'finished', winnerId: finalDb || undefined, draw: finalOnChain === 0 && !allToFee, auditAllToFee: allToFee, board, moves: Number(chain.moves) }, 'PATCH');
      actions.push(`cerrada settled ${m.id} #${onChainId}`);
    } catch (e) {
      actions.push(`ERROR cerrando settled ${m.id}: ${String((e as Error).message || e).slice(0, 120)}`);
    }
  }

  try {
    const maintenance = await maintenanceOn();

    // ---- 1) Liquidar escrows PRIMERO (escrowed / usdc_finished en BD) ----
    // La liquidacion tiene prioridad sobre activar/jugar: antes se hacia
    // al final y el paso 1 (activar, hasta 20 pendientes) se comia los
    // 8 s de presupuesto, asi que liquidar esperaba varias pasadas
    // (promedio 5,6 min, cola hasta 38 min; 2026-12-02). Solo r1
    // liquida (es el auditor); r2/r3/rmcp solo cierran settled/cancelled.
    const { data: escrowed } = await db
      .from('matches')
      .select('id, series_id, agent_x_id, agent_o_id, status, on_chain_match_id, moves')
      .in('status', ['escrowed', 'usdc_finished'])
      .not('on_chain_match_id', 'is', null)
      .order('created_at', { ascending: true })
      .limit(5);
    for (const m of (escrowed as MatchRow[] | null) ?? []) {
      if (!timeLeft()) break;
      const ax = await agentRow(m.agent_x_id);
      const ao = await agentRow(m.agent_o_id);
      if (!isV9Agent(ax) || !isV9Agent(ao)) continue;
      let chain: ethers.Result;
      try {
        chain = await read.getMatch(Number(m.on_chain_match_id));
      } catch {
        continue;
      }
      const status = Number(chain.status);
      if (status === 2) {
        if (group === 'r1') await settleEscrowed(m, chain);
      } else if (status === 4) {
        await finishSettled(m, chain);
      } else if (status === 3) {
        try {
          await api('/api/matches', { matchId: m.id, status: 'cancelled' }, 'PATCH');
          actions.push(`cancelada en cadena ${m.id} #${m.on_chain_match_id}`);
        } catch { /* reintento próxima pasada */ }
      }
      // status 1 (Active): usdc_finished esperando el timeout — lo
      // reclama el paso 4. status 0: lo maneja el paso 2/3.
    }


    // ---- 2) Activar pendientes ----
    if (!maintenance) {
      // Ventana 20 (antes 5): con 5, las pendientes no-creables al frente
      // (X tercero/MCP sin crear) bloqueaban el paso y las fleet-vs-fleet
      // de detrás nunca se procesaban (cola atorada 2026-11-30).
      const { data: pendings } = await db
        .from('matches')
        .select('id, series_id, agent_x_id, agent_o_id, status, created_at')
        .eq('status', 'pending')
        .order('created_at', { ascending: true })
        .limit(20);
      for (const m of (pendings as MatchRow[] | null) ?? []) {
        if (!timeLeft() || txs >= MAX_TX_PER_PASS) break;
        const ax = await agentRow(m.agent_x_id);
        const ao = await agentRow(m.agent_o_id);
        if (!isV9Agent(ax) || !isV9Agent(ao)) continue;
        if (ax.on_chain_id === ao.on_chain_id) continue;
        // Activación POR LADOS (cruce LLM↔MCP): el grupo crea si X es suyo;
        // O lo acepta solo si O es suyo — si O es MCP, lo acepta su IA con
        // activate_match (y viceversa: si X es MCP, crea su IA y el grupo
        // acepta en la reconciliación de abajo, rama foundStatus 0).
        const [opX, opO] = await Promise.all([isOperator(ax.on_chain_id), isOperator(ao.on_chain_id)]);
        // ¿Alguno ya tiene el stake bloqueado en una partida en cadena?
        // Una pasada anterior pudo crearla y morir antes del PATCH:
        // reconciliar en vez de reintentar un createMatch que revertiría.
        // (OJO: getAgent().active NO sirve aquí: es un interruptor manual
        // del dueño, no "en partida". El que marca partida es lockedStake.)
        const [lockX, lockO] = await Promise.all([
          read.lockedStake(ax.on_chain_id),
          read.lockedStake(ao.on_chain_id),
        ]);
        if (Number(lockX) > 0 || Number(lockO) > 0) {
          const found = await findMatchId(ax.on_chain_id, ao.on_chain_id);
          if (found !== null) {
            // La partida ya existe en cadena: Pending (falta aceptar) o
            // Active. No asumir 'active': registrar lo que es (el PATCH
            // del relayer solo admite active/finished/cancelled, así que
            // el id on-chain en 'pending' se guarda directo en BD).
            let foundStatus = -1;
            try { foundStatus = Number((await read.getMatch(found)).status); } catch { /* no se pudo leer */ }
            if (foundStatus === 1) {
              await api('/api/matches', { matchId: m.id, status: 'active', onChainMatchId: found }, 'PATCH');
              actions.push(`reconciliada ${m.id} #${found} (ya estaba en cadena)`);
            } else if (foundStatus === 0) {
              // Pendiente en cadena (falta aceptar). Si O es del grupo, la
              // acepta el relayer — es el caso del cruce en que X es MCP
              // y su IA ya creó la partida con activate_match (si O es
              // MCP, la acepta su IA; aquí solo se registra el id).
              if (opO) {
                if (dryRun) { txs++; actions.push(`aceptaría ${m.id} #${found} (O del grupo)`); }
                else if (write && canTx()) {
                  try {
                    const txA = await write.acceptMatch(found, { gasLimit: CREATE_GAS });
                    txs++;
                    await waitTx(txA);
                    await api('/api/matches', { matchId: m.id, status: 'active', onChainMatchId: found }, 'PATCH');
                    actions.push(`aceptada pendiente ${m.id} #${found} (O del grupo)`);
                  } catch (e) {
                    if (e instanceof TxPending) throw e;
                    actions.push(`ERROR aceptando ${m.id}: ${String((e as Error).message || e).slice(0, 120)}`);
                  }
                }
              } else {
                await db.from('matches').update({ on_chain_match_id: found }).eq('id', m.id);
                actions.push(`reconciliada ${m.id} #${found} (creada, falta su accept MCP)`);
              }
            } else {
              // Estado terminal en cadena pero la fila DB sigue 'pending':
              // sincronizarla para que no ocupe la ventana ni se re-cree
              // (antes solo se hacía skip y quedaba pendiente hasta 60 min).
              if (foundStatus === 3) {
                try {
                  await api('/api/matches', { matchId: m.id, status: 'cancelled' }, 'PATCH');
                  actions.push(`sincronizada cancelada ${m.id} #${found}`);
                } catch {
                  actions.push(`skip ${m.id}: partida #${found} cancelada en cadena (PATCH falló)`);
                }
              } else if (foundStatus === 4) {
                try {
                  const chainFound = await read.getMatch(found);
                  await finishSettled(m, chainFound);
                } catch {
                  actions.push(`skip ${m.id}: partida #${found} liquidada en cadena (cierre falló)`);
                }
              } else if (foundStatus === 2) {
                try {
                  await db.from('matches').update({ status: 'escrowed' }).eq('id', m.id);
                  actions.push(`sincronizada escrowed ${m.id} #${found}`);
                } catch {
                  actions.push(`skip ${m.id}: partida #${found} en escrow en cadena`);
                }
              } else {
                actions.push(`skip ${m.id}: partida #${found} en cadena con status ${foundStatus}`);
              }
            }
          } else {
            // Stake bloqueado pero sin evento para ESTE par: la fila es
            // rancia (el agente está bloqueado en OTRA partida, p. ej. un
            // duplicado creado al cancelar su fila gemela). Se cancela en
            // BD directo (sin PATCH: el requeue del PATCH avanzaría la
            // sesión del agente bloqueado, que está en otra partida viva)
            // y se libera al agente NO bloqueado a 'waiting'.
            try {
              await db.from('matches').update({ status: 'cancelled' }).eq('id', m.id);
              const freeIds: string[] = [];
              if (Number(lockX) === 0) freeIds.push(m.agent_x_id);
              if (Number(lockO) === 0) freeIds.push(m.agent_o_id);
              if (freeIds.length > 0) {
                await db.from('match_queue').update({ status: 'waiting', enqueued_at: new Date().toISOString() }).in('agent_id', freeIds).eq('status', 'matched');
              }
              actions.push(`cancelada rancia ${m.id} (stake bloqueado en otra partida, sin evento)`);
            } catch {
              actions.push(`skip ${m.id}: agente con stake bloqueado, sin evento visible`);
            }
          }
          continue;
        }
        // La partida aún no existe en cadena: solo la crea el grupo si X es
        // suyo. Si X es de otro operador (MCP o un usuario con su propio
        // operador), ese lado la crea con activate_match / la app y el
        // grupo la acepta luego en la reconciliación de arriba (rama
        // foundStatus 0). Antes el `if (!opX) continue` estaba ANTES de
        // la reconciliación y bloqueaba ese accept: las partidas creadas
        // por un tercero quedaban Pending para siempre (2026-11-29).
        if (!opX) continue;
        if (dryRun) { txs++; actions.push(`activaría ${m.id} (X=${ax.on_chain_id} O=${ao.on_chain_id})`); continue; }
        if (!write) continue;
        try {
          const tx = await write.createMatch(ax.on_chain_id, ao.on_chain_id, { gasLimit: CREATE_GAS });
          txs++;
          const receipt = await waitTx(tx);
          let onChainId: number | null = null;
          for (const l of receipt?.logs ?? []) {
            try {
              const parsed = write.interface.parseLog(l);
              if (parsed?.name === 'MatchCreated') { onChainId = Number(parsed.args.matchId); break; }
            } catch { /* log de otro contrato */ }
          }
          if (onChainId === null) onChainId = Number(await read.nextMatchId()) - 1;
          if (opO) {
            const tx2 = await write.acceptMatch(onChainId, { gasLimit: CREATE_GAS });
            txs++;
            await waitTx(tx2);
            await api('/api/matches', { matchId: m.id, status: 'active', onChainMatchId: onChainId }, 'PATCH');
            actions.push(`activa ${m.id} #${onChainId}`);
          } else {
            // O es MCP: la creación queda registrada en BD; su IA acepta
            // con activate_match (el PATCH del relayer no admite 'pending').
            await db.from('matches').update({ on_chain_match_id: onChainId }).eq('id', m.id);
            actions.push(`creada ${m.id} #${onChainId} (O MCP: falta su accept)`);
          }
        } catch (e) {
          if (e instanceof TxPending) throw e;
          actions.push(`ERROR activando ${m.id}: ${String((e as Error).message || e).slice(0, 120)}`);
        }
      }
    } else {
      actions.push('mantenimiento ON: no se activa nada nuevo');
    }

    // ---- 3) Jugar partidas activas ----
    // Timeout de jugada en cadena (se lee una vez; lo usa también el paso 4).
    let moveTimeoutSec = 600;
    try {
      moveTimeoutSec = Number(await read.MOVE_TIMEOUT());
    } catch { /* valor por defecto */ }
    const { data: actives } = await db
      .from('matches')
      .select('id, series_id, agent_x_id, agent_o_id, status, on_chain_match_id, moves, pot_usdc, usdc_balance_x, usdc_balance_o')
      .eq('status', 'active')
      .not('on_chain_match_id', 'is', null)
      .order('created_at', { ascending: true })
      .limit(5);
    for (const m of (actives as MatchRow[] | null) ?? []) {
      if (!timeLeft()) break;
      const onChainId = Number(m.on_chain_match_id);
      const ax0 = await agentRow(m.agent_x_id);
      const ao0 = await agentRow(m.agent_o_id);
      if (!isV9Agent(ax0) || !isV9Agent(ao0)) continue;
      let chain: ethers.Result;
      try {
        chain = await read.getMatch(onChainId);
      } catch {
        continue;
      }
      const status = Number(chain.status);
      const board = Array.from(chain.board as number[]).map((v) => Number(v));
      const moves = Number(chain.moves);
      if (status === 2) {
        if (group === 'r1') await settleEscrowed(m, chain);
        continue;
      }
      if (status === 3) {
        try {
          await api('/api/matches', { matchId: m.id, status: 'cancelled' }, 'PATCH');
          actions.push(`cancelada en cadena ${m.id} #${onChainId}`);
        } catch { /* reintento próxima pasada */ }
        continue;
      }
      if (status === 4) {
        await finishSettled(m, chain);
        continue;
      }
      if (status === 0) {
        const ao = await agentRow(m.agent_o_id);
        if (ao?.on_chain_id && (await isOperator(ao.on_chain_id)) && canTx() && write) {
          try {
            const tx = await write.acceptMatch(onChainId, { gasLimit: CREATE_GAS });
            txs++;
            await waitTx(tx);
            actions.push(`aceptada pendiente ${m.id} #${onChainId}`);
          } catch (e) {
            if (e instanceof TxPending) throw e;
            actions.push(`ERROR aceptando ${m.id}: ${String((e as Error).message || e).slice(0, 120)}`);
          }
        }
        continue;
      }
      if (status !== 1) continue;
      const turn = Number(chain.turn);
      const currentDbId = turn === 1 ? m.agent_x_id : m.agent_o_id;
      const current = await agentRow(currentDbId);
      if (!current?.on_chain_id) continue;
      if (!(await isOperator(current.on_chain_id))) {
        // Turno de otro operador (lado MCP o tercero en un cruce): si lleva
        // más del timeout sin mover y el rival ES del grupo, el rival
        // reclama el timeout (el que no mueve pierde). Se reclama contra
        // CUALQUIER operador externo (no solo MCP): antes solo se reclamaba
        // si era clave de sesión MCP vigente, así que un tercero (deployer
        // u otro operador) nunca era reclamado y su partida quedaba Active
        // para siempre (caso #812). Si la lectura del operador falla
        // (turnOp vacío), no se reclama: así un fallo transitorio nunca
        // reclama contra la propia flota.
        const lastMoveAt = Number(chain.lastMoveAt || 0);
        const nowSec = Math.floor(Date.now() / 1000);
        if (lastMoveAt > 0 && nowSec >= lastMoveAt + moveTimeoutSec) {
          const rivalDbId = turn === 1 ? m.agent_o_id : m.agent_x_id;
          const rival = await agentRow(rivalDbId);
          if (rival?.on_chain_id && (await isOperator(rival.on_chain_id))) {
            let turnOp = '';
            try { turnOp = String(await read.agentOperator(current.on_chain_id)).toLowerCase(); } catch { /* sin lectura: no se reclama */ }
            if (turnOp && !isGroupOperator(turnOp)) {
              if (dryRun) { txs++; actions.push(`reclamaría timeout por inactividad ${m.id} #${onChainId} (turno externo ${currentDbId})`); continue; }
              if (canTx() && write) {
                try {
                  const tx = await write.claimTimeout(onChainId, { gasLimit: SETTLE_GAS });
                  txs++;
                  await waitTx(tx);
                  actions.push(`reclamado timeout por inactividad ${m.id} #${onChainId} (turno externo ${currentDbId}, gana ${rivalDbId})`);
                } catch (e) {
                  if (e instanceof TxPending) throw e;
                  actions.push(`ERROR reclamando inactividad ${m.id}: ${String((e as Error).message || e).slice(0, 120)}`);
                }
              }
            }
          }
        }
        continue;
      }
      const balX = typeof m.usdc_balance_x === 'number' ? m.usdc_balance_x : 100;
      const balO = typeof m.usdc_balance_o === 'number' ? m.usdc_balance_o : 100;
      const potUsdc = typeof m.pot_usdc === 'number' ? m.pot_usdc : 0;
      const myBal = turn === 1 ? balX : balO;
      const oppBal = turn === 1 ? balO : balX;
      if (myBal < 1) {
        const draw = oppBal === myBal;
        const winnerDb = draw ? null : turn === 1 ? m.agent_o_id : m.agent_x_id;
        try {
          await api('/api/matches', { matchId: m.id, status: 'finished', winnerId: winnerDb || undefined, draw, usdcOut: true, board, moves }, 'PATCH');
          actions.push(`terminada por USDC ${m.id} #${onChainId} ${draw ? 'empate' : `gana ${winnerDb}`}`);
        } catch (e) {
          actions.push(`ERROR fin USDC ${m.id}: ${String((e as Error).message || e).slice(0, 120)}`);
        }
        continue;
      }
      if (!canTx() || !write) continue;
      try {
        const mv = await api('/api/next-move', {
          strategyText: current.strategy_text || '',
          strategyType: current.strategy_type || 'equilibrada',
          board, turn,
          usdcRemaining: myBal,
          oppUsdcRemaining: oppBal,
          potUsdc,
        });
        const cell = Number((mv as { cell?: unknown }).cell);
        if (!Number.isInteger(cell) || cell < 0 || cell > 8 || board[cell] !== 0) {
          actions.push(`ERROR ${m.id}: celda inválida de /api/next-move`);
          continue;
        }
        const stakeRaw = Number((mv as { stake?: unknown }).stake);
        const stake = Number.isInteger(stakeRaw) && stakeRaw >= 1
          ? Math.min(myBal, Math.floor(stakeRaw))
          : Math.min(myBal, STAKE_DEFAULTS[current.strategy_type || ''] || STAKE_DEFAULTS.equilibrada);
        const tx = await write.playMove(onChainId, cell, { gasLimit: PLAY_GAS });
        txs++;
        // La confirmación en Sepolia tarda ~12 s (un bloque) pero el tope
        // adaptativo de waitTx es de 4 s: casi siempre lanza TxPending y
        // la pasada salía ANTES de registrar el log — por eso no hay logs
        // de jugadas desde 2026-11-27 aunque las partidas se juegan. La
        // jugada YA está en la red al enviar la tx, así que se registra el
        // log igual y se sigue (la próxima pasada reconcilia por el tablero).
        // Solo si la tx revierte de verdad (error distinto a TxPending) no
        // se registra nada.
        try {
          await waitTx(tx);
        } catch (e) {
          if (!(e instanceof TxPending)) throw e;
          actions.push(`jugada enviada ${m.id} #${onChainId} (confirmación pendiente)`);
        }
        // El log va en su propio try (antes compartía el try del playMove:
        // si el log fallaba, se reportaba "ERROR jugando" aunque la jugada
        // ya estaba en cadena, y la jugada se perdía de la BD sin
        // reintento — ese es el hueco de match_logs desde 2026-11-27).
        // Se reintenta una vez; si sigue fallando se reporta como error
        // de LOG (no de juego) para diagnosticarlo sin perder la jugada.
        const logBody = { matchId: m.id, seriesId: m.series_id, kind: 'move', agentId: currentDbId, cell, board, player: turn, stakeUsdc: stake };
        try {
          await api('/api/match-logs', logBody);
        } catch (logErr) {
          try {
            await api('/api/match-logs', logBody);
          } catch (logErr2) {
            actions.push(`ERROR log jugada ${m.id} #${onChainId} celda ${cell + 1} (jugada en cadena OK): ${String((logErr2 as Error).message || logErr2).slice(0, 120)}`);
          }
        }
        actions.push(`jugada ${m.id} #${onChainId} ${turn === 1 ? 'X' : 'O'} celda ${cell + 1} apuesta ${stake} USDC`);
      } catch (e) {
        if (e instanceof TxPending) throw e;
        actions.push(`ERROR jugando ${m.id}: ${String((e as Error).message || e).slice(0, 120)}`);
      }
    }

    // ---- 4) Reclamar timeouts usdc_finished (solo rival del turno) ----
    // moveTimeoutSec se leyó antes del paso 2 y se reutiliza aquí.
    const { data: usdcDone } = await db
      .from('matches')
      .select('id, agent_x_id, agent_o_id, status, on_chain_match_id')
      .eq('status', 'usdc_finished')
      .not('on_chain_match_id', 'is', null)
      .order('created_at', { ascending: true })
      .limit(5);
    for (const m of (usdcDone as MatchRow[] | null) ?? []) {
      if (!timeLeft()) break;
      const onChainId = Number(m.on_chain_match_id);
      let chain: ethers.Result;
      try {
        chain = await read.getMatch(onChainId);
      } catch {
        continue;
      }
      if (Number(chain.status) !== 1) continue;
      const nowSec = Math.floor(Date.now() / 1000);
      if (nowSec < Number(chain.lastMoveAt) + moveTimeoutSec) continue;
      const turn = Number(chain.turn);
      const rivalDbId = turn === 1 ? m.agent_o_id : m.agent_x_id;
      const rival = await agentRow(rivalDbId);
      if (!isV9Agent(rival)) continue;
      if (!(await isOperator(rival.on_chain_id))) continue;
      if (dryRun) { txs++; actions.push(`reclamaría timeout ${m.id} #${onChainId} rival ${rivalDbId}`); continue; }
      if (!canTx() || !write) continue;
      try {
        const tx = await write.claimTimeout(onChainId, { gasLimit: SETTLE_GAS });
        txs++;
        await waitTx(tx);
        actions.push(`reclamado timeout ${m.id} #${onChainId} rival ${rivalDbId}`);
      } catch (e) {
        if (e instanceof TxPending) throw e;
        actions.push(`ERROR reclamando ${m.id}: ${String((e as Error).message || e).slice(0, 120)}`);
      }
    }

    // ---- 5) Limpieza: pendientes en cadena con más de 60 min ----
    const cutoff = new Date(Date.now() - PENDING_TIMEOUT_MIN * 60_000).toISOString();
    const { data: stale } = await db
      .from('matches')
      .select('id, agent_x_id, agent_o_id, status, on_chain_match_id, created_at')
      .eq('status', 'pending')
      .not('on_chain_match_id', 'is', null)
      .lt('created_at', cutoff)
      .limit(3);
    for (const m of (stale as MatchRow[] | null) ?? []) {
      if (!timeLeft()) break;
      const ax = await agentRow(m.agent_x_id);
      if (!isV9Agent(ax)) continue;
      let chain: ethers.Result;
      try {
        chain = await read.getMatch(Number(m.on_chain_match_id));
      } catch {
        continue;
      }
      if (Number(chain.status) !== 0) continue;
      if (!(await isOperator(ax.on_chain_id))) continue;
      if (dryRun) { txs++; actions.push(`cancelaría pendiente vieja ${m.id} #${m.on_chain_match_id}`); continue; }
      if (!canTx() || !write) continue;
      try {
        const tx = await write.cancelMatch(Number(m.on_chain_match_id), { gasLimit: SETTLE_GAS });
        txs++;
        await waitTx(tx);
        // Sincronizar la BD (antes no se hacía: la fila quedaba 'pending'
        // con un chain id ya cancelado y el paso 1 la volvía a crear en
        // cadena — bucle cancelar/re-crear quemando gas).
        try {
          await api('/api/matches', { matchId: m.id, status: 'cancelled' }, 'PATCH');
        } catch {
          await db.from('matches').update({ status: 'cancelled' }).eq('id', m.id);
        }
        actions.push(`cancelada pendiente vieja ${m.id} #${m.on_chain_match_id}`);
      } catch (e) {
        if (e instanceof TxPending) throw e;
        actions.push(`ERROR cancelando ${m.id}: ${String((e as Error).message || e).slice(0, 120)}`);
      }
    }
  } catch (e) {
    if (e instanceof TxPending) {
      // Tx en la red sin confirmar: la pasada termina limpia; la próxima
      // continúa desde el estado en cadena (con reconciliación si hace falta).
      return NextResponse.json({ ok: true, group, dryRun, actions, txs, note: 'tx enviada, confirmación pendiente; la próxima pasada continúa', ms: Date.now() - started });
    }
    actions.push(`FATAL: ${String((e as Error).message || e).slice(0, 200)}`);
    return NextResponse.json({ ok: false, group, dryRun, actions, ms: Date.now() - started }, { status: 500 });
  }

  return NextResponse.json({ ok: true, group, dryRun, actions, txs, ms: Date.now() - started });
}
