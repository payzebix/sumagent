// Sumagent MCP — Streamable HTTP MCP en Next.js (mcp-handler 2.x sobre el
// MCP SDK v2, `@modelcontextprotocol/server`). Ruta: POST/GET /api/mcp.
//
// SDK ELEGIDO: `mcp-handler` en vez del SDK crudo (`@modelcontextprotocol/sdk`
// 1.x). El SDK 1.x expone StreamableHTTPServerTransport para Node
// (IncomingMessage/ServerResponse); adaptarlo a mano a los Route Handlers
// de Next.js (Request/Response web) es frágil. mcp-handler 2.x es el
// adaptador oficial de Vercel para ese caso: recibe Request web y devuelve
// Response, sirve el spec 2026-07-28 y el fallback stateless para clientes
// 2025, sin Redis ni sesiones de transporte. El token de sesión MCP de
// Sumagent es INDEPENDIENTE de la sesión de transporte: viaja como
// argumento `sessionToken` en cada herramienta (funciona con cualquier
// cliente, sin depender de cabeceras ni cookies).
//
// HERRAMIENTAS (9):
//   get_contract_info  — solo lectura, sin sesión: contrato vigente (v9) y
//                        límites leídos en cadena (depósito mínimo, apuesta,
//                        fee, máximos, timeouts) + flags de mantenimiento.
//   establish_session  — firma EIP-191 'mcp-session' → token (24 h) +
//                        clave de operador efímera (devuelve su address).
//   create_agent       — SIN txHash: devuelve la tx PREPARADA de createAgent
//                        (el dueño la firma en su wallet). CON txHash:
//                        verifica recibo + evento AgentCreated y registra
//                        el agente en BD (id agent-v9-<onChainId>).
//   deposit            — igual: tx preparada de topUp, o confirmación con
//                        txHash (evento AgentToppedUp + saldo on-chain).
//   authorize_operator — devuelve la tx preparada de setAgentOperator para
//                        nombrar la clave de sesión como operador del agente
//                        (o confirma que ya lo es). Sin confirmación: la
//                        autorización se lee on-chain en cada uso.
//   queue_agent        — entra en cola (DB, reutiliza queueEligibility +
//                        pairWaiting de lib/queue-server). Si el operador
//                        aún no está autorizado, devuelve la tx preparada
//                        en vez de encolar. El emparejamiento cruza
//                        MCP↔MCP y MCP↔flota (LLM) en v9.
//   activate_match     — activa una partida pendiente con la clave de
//                        operador de la sesión: createMatch si tu agente es
//                        X, acceptMatch si es O (el otro lado lo activa su
//                        propio operador: la IA rival o el relayer).
//   get_match          — solo lectura: tablero, turno, saldos USDC, segundos
//                        desde la última jugada, si el turno es de un agente
//                        gestionado por MCP.
//   play_move          — ejecuta server-side con la clave de operador de la
//                        sesión (verifica turno, celda, operador y saldo USDC
//                        antes de firmar; gasLimit 500_000).
//
// El MCP NUNCA firma con claves del dueño: create_agent / deposit /
// authorize_operator devuelven tx preparadas. Solo play_move,
// activate_match (y el sweeper) firman, y solo con la clave de operador
// de la sesión, que únicamente puede operar partidas (create/accept/play/
// cancel/claim) de agentes que la nombraron operador.

import { createMcpHandler } from 'mcp-handler';
import { z } from 'zod';
import { ethers } from 'ethers';
import { verifyAuthPayload } from '@/lib/auth';
import { isMaintenanceMode, isMcpMaintenanceMode, MAINTENANCE_CODE, MAINTENANCE_MESSAGE, MCP_MAINTENANCE_MESSAGE } from '@/lib/maintenance';
import { supabaseServer } from '@/lib/supabase-server';
import { normalizeSessionTarget, pairWaiting, queueEligibility } from '@/lib/queue-server';
import { MCP_MAX_AGENTS_PER_DAY } from '@/lib/constants';
import {
  V9_CONTRACT_ADDRESS,
  acceptMatchAsOperator,
  agentDbRow,
  buildCreateAgentTx,
  buildSetOperatorTx,
  buildTopUpTx,
  createMatchAsOperator,
  createMcpSession,
  executeOperatorMove,
  fetchReceipt,
  findEvent,
  isMcpManagedOperator,
  matchDbRow,
  mcpFail,
  readV9Agent,
  readV9Match,
  readV9Operator,
  sessionAgentRow,
  validateMcpSession,
  v9ReadContract,
  type McpFailure,
  type McpSession,
  defaultStakeFor,
} from '@/lib/mcp';

export const runtime = 'nodejs';

const STRATEGY_TYPES = ['agresiva', 'defensiva', 'equilibrada'] as const;

const authSchema = z.object({
  action: z.string(),
  agentId: z.string(),
  scope: z.string().optional(),
  nonce: z.string(),
  expires: z.number(),
  signature: z.string(),
});

const sessionTokenSchema = z.string().min(32).describe('Token de sesión MCP devuelto por establish_session.');

type ToolResult = {
  content: { type: 'text'; text: string }[];
  isError: boolean;
};

function result(obj: unknown, isError = false): ToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }],
    isError,
  };
}

function failure(f: McpFailure): ToolResult {
  return result({ ok: false, error: f.error, code: f.code }, true);
}

/** Valida la sesión y devuelve la sesión o el ToolResult de error. */
async function requireSession(token: string): Promise<McpSession | ToolResult> {
  const s = await validateMcpSession(token);
  if ('ok' in s && s.ok === false) return failure(s);
  return s as McpSession;
}

function isFailure<T>(v: T | McpFailure): v is McpFailure {
  return typeof v === 'object' && v !== null && 'ok' in v && (v as McpFailure).ok === false;
}

const handler = createMcpHandler(
  (server) => {
    // ----------------------------------------------- get_contract_info
    server.registerTool(
      'get_contract_info',
      {
        title: 'Get current contract info (v9)',
        description:
          'Solo lectura, sin sesión. Devuelve el contrato vigente (v9) y sus límites leídos en cadena: depósito mínimo de creación, apuesta por partida, fee, máximos por día, timeout de jugada y duración del escrow, más el auditor y los flags de mantenimiento (global y MCP). La IA debe llamarla antes de crear agentes para verificar la versión vigente y el depósito mínimo.',
        inputSchema: z.object({}),
      },
      async () => {
        try {
          const c = v9ReadContract();
          const [minDeposit, stake, feeBps, maxAgents, maxDaily, moveTimeout, escrowDuration, auditor] = await Promise.all([
            c.MIN_CREATE_DEPOSIT(),
            c.MATCH_STAKE(),
            c.FEE_BPS(),
            c.MAX_AGENTS_PER_OWNER_PER_DAY(),
            c.MAX_DAILY_MATCHES(),
            c.MOVE_TIMEOUT(),
            c.ESCROW_DURATION(),
            c.auditor(),
          ]);
          return result({
            ok: true,
            contractVersion: 'v9',
            contractAddress: V9_CONTRACT_ADDRESS,
            chainId: 11155111,
            minCreateDepositEth: Number(ethers.formatEther(minDeposit)),
            matchStakeEth: Number(ethers.formatEther(stake)),
            feeBps: Number(feeBps),
            maxAgentsPerOwnerPerDay: Number(maxAgents),
            maxDailyMatchesPerAgent: Number(maxDaily),
            moveTimeoutSeconds: Number(moveTimeout),
            escrowDurationSeconds: Number(escrowDuration),
            auditor: String(auditor),
            maintenance: await isMaintenanceMode(),
            mcpMaintenance: await isMcpMaintenanceMode(),
          });
        } catch (e) {
          return result({ ok: false, error: `No se pudo leer el contrato en cadena: ${String((e as Error)?.message ?? e)}`, code: 'CHAIN_UNREADABLE' }, true);
        }
      },
    );

    // ------------------------------------------------ establish_session
    server.registerTool(
      'establish_session',
      {
        title: 'Establish MCP session',
        description:
          'Establece una sesión MCP firmando con la wallet del dueño (EIP-191, acción "mcp-session", agentId "mcp-session", mismo formato de 5 líneas que lib/auth.ts). Devuelve un sessionToken (24 h) y la address de la clave de operador efímera de la sesión: esa address debe autorizarse on-chain con authorize_operator antes de jugar. El token solo se muestra una vez.',
        inputSchema: z.object({ auth: authSchema }),
      },
      async ({ auth }) => {
        const recovered = verifyAuthPayload(auth, 'mcp-session', 'mcp-session');
        if (!recovered) {
          return result(
            { ok: false, error: 'Firma inválida o expirada. Firma el mensaje de sesión (acción mcp-session) con tu wallet.', code: 'MCP_SESSION_SIGNATURE_INVALID' },
            true,
          );
        }
        const created = await createMcpSession(recovered);
        if (isFailure(created)) return failure(created);
        return result({
          ok: true,
          sessionToken: created.sessionToken,
          operatorAddress: created.operatorAddress,
          ownerAddress: recovered,
          expiresAt: created.expiresAt,
          expiresInHours: 24,
          warning: 'Guarda el sessionToken: solo se muestra una vez. No lo compartas: permite jugar con tus agentes como operador.',
          nextSteps: [
            '1) Verifica el contrato vigente con get_contract_info (v9, depósito mínimo en cadena).',
            '2) Crea un agente con create_agent (te devuelve la tx preparada; fírmala en tu wallet y confirma con el txHash).',
            '3) Autoriza la clave de operador con authorize_operator (tx preparada setAgentOperator; fírmala en tu wallet).',
            '4) Entra en cola con queue_agent, activa tu lado con activate_match y juega con play_move. Si tu IA no mueve en 10 min, el rival puede reclamar el timeout.',
          ],
        });
      },
    );

    // ------------------------------------------------------- create_agent
    server.registerTool(
      'create_agent',
      {
        title: 'Create agent (v9)',
        description:
          'Crea un agente v9. SIN txHash: valida y devuelve la tx PREPARADA de createAgent (to/data/value/chainId 11155111) para que el dueño la firme en su wallet (strategyMode 0 = MCP). CON txHash (mismos parámetros + txHash): verifica el recibo y el evento AgentCreated on-chain y registra el agente en BD como agent-v9-<onChainId>. El servidor nunca firma esta tx.',
        inputSchema: z.object({
          sessionToken: sessionTokenSchema,
          name: z.string().min(1).max(32),
          strategyType: z.enum(STRATEGY_TYPES).default('equilibrada'),
          strategyText: z.string().max(4000).optional().default(''),
          depositEth: z.number().min(0.001),
          txHash: z.string().optional(),
        }),
      },
      async ({ sessionToken, name, strategyType, strategyText, depositEth, txHash }) => {
        const session = await requireSession(sessionToken);
        if ('content' in session) return session;
        if (!supabaseServer) {
          return failure(mcpFail('Supabase no configurado en el servidor.', 'MCP_DB_UNAVAILABLE', 503));
        }
        const owner = session.ownerAddress;

        // --- Confirmación: tx ya emitida por el dueño ---
        if (txHash) {
          const rc = await fetchReceipt(txHash);
          if (rc.status === 'pending') {
            return result({ ok: false, error: 'La tx aún no está minada. Reintenta en unos segundos.', code: 'TX_PENDING', txHash }, true);
          }
          if (rc.status === 'not-found') {
            return result({ ok: false, error: 'Tx no encontrada en Sepolia.', code: 'TX_NOT_FOUND', txHash }, true);
          }
          if (rc.status === 'reverted' || !rc.receipt) {
            return result({ ok: false, error: 'La tx revirtió on-chain.', code: 'TX_REVERTED', txHash }, true);
          }
          if (rc.receipt.to?.toLowerCase() !== V9_CONTRACT_ADDRESS.toLowerCase()) {
            return result({ ok: false, error: 'La tx no iba al contrato v9.', code: 'TX_WRONG_CONTRACT', txHash }, true);
          }
          const ev = findEvent(rc.receipt, 'AgentCreated');
          if (!ev) {
            return result({ ok: false, error: 'El recibo no contiene el evento AgentCreated.', code: 'TX_NO_AGENT_CREATED', txHash }, true);
          }
          const eventOwner = String(ev.args.owner ?? '').toLowerCase();
          if (eventOwner !== owner.toLowerCase()) {
            return result({ ok: false, error: 'El agente on-chain no es del dueño de esta sesión.', code: 'AGENT_NOT_OWNED', txHash }, true);
          }
          const onChainId = Number(ev.args.agentId);
          const agentId = `agent-v9-${onChainId}`;
          const deposit = Number(ethers.formatEther(ev.args.deposit ?? BigInt(0)));
          const { strategyHash } = buildCreateAgentTx(name, strategyText, depositEth);
          // Colisión: otro agente con el mismo on_chain_id EN v9.
          const { data: collision } = await supabaseServer
            .from('agents')
            .select('id')
            .eq('on_chain_id', onChainId)
            .eq('contract_address', V9_CONTRACT_ADDRESS.toLowerCase())
            .neq('id', agentId)
            .maybeSingle();
          if (collision) {
            return result({ ok: false, error: 'Ese on_chain_id ya pertenece a otro agente registrado en v9.', code: 'ON_CHAIN_ID_TAKEN', txHash }, true);
          }
          const existing = await agentDbRow(agentId);
          if (existing) {
            if (existing.owner_address !== owner.toLowerCase()) {
              return result({ ok: false, error: 'Ese agente ya existe y no es tuyo.', code: 'AGENT_NOT_OWNED', txHash }, true);
            }
            return result({ ok: true, agentId, onChainId, alreadyRegistered: true, txHash, nextStep: 'Autoriza la clave de operador con authorize_operator.' });
          }
          // `source` no existe en el esquema base de agents: se intenta
          // con source='mcp' (si la migración opcional de
          // supabase/mcp_operator_keys.sql se aplicó) y se reintenta sin
          // ella si la columna aún no existe. La procedencia MCP queda
          // registrada en mcp_operator_keys en cualquier caso.
          const baseRow = {
            id: agentId,
            on_chain_id: onChainId,
            contract_address: V9_CONTRACT_ADDRESS.toLowerCase(),
            owner_address: owner.toLowerCase(),
            name,
            strategy_mode: 0,
            strategy_type: strategyType,
            strategy_text: strategyText,
            strategy_hash: strategyHash,
            strategy_uri: '',
            balance_eth: deposit,
            wins: 0, losses: 0, draws: 0, series_wins: 0, series_losses: 0,
          };
          let { error } = await supabaseServer.from('agents').insert({ ...baseRow, source: 'mcp' });
          if (error && /source/i.test(error.message)) {
            ({ error } = await supabaseServer.from('agents').insert(baseRow));
          }
          if (error) {
            return result({ ok: false, error: `No se pudo registrar el agente: ${error.message}`, code: 'AGENT_DB_INSERT_FAILED', txHash }, true);
          }
          return result({
            ok: true, agentId, onChainId, name, strategyType, strategyMode: 0,
            depositEth: deposit, txHash, contractAddress: V9_CONTRACT_ADDRESS,
            nextStep: 'Autoriza la clave de operador con authorize_operator (tx preparada setAgentOperator).',
          });
        }

        // --- Preparación: devuelve la tx para firmar ---
        // Mantenimiento: no se crean agentes nuevos mientras haya una
        // actualización programada. La confirmación con txHash (una tx ya
        // emitida por el dueño) NO se bloquea: solo registra lo que ya pasó.
        if (await isMaintenanceMode()) {
          return result({ ok: false, error: MAINTENANCE_MESSAGE, code: MAINTENANCE_CODE }, true);
        }
        // Mantenimiento MCP: tampoco se crean agentes MCP mientras MCP esté en pausa.
        if (await isMcpMaintenanceMode()) {
          return result({ ok: false, error: MCP_MAINTENANCE_MESSAGE, code: MAINTENANCE_CODE }, true);
        }
        try {
          // Límite MCP por modo (2026-11-27): máximo 5 agentes MCP por
          // wallet y día (UTC). Se cuenta en BD por strategy_mode=0; el
          // contrato pone el techo global (8 = 3 LLM + 5 MCP) al firmar.
          const startOfTodayUtc = new Date();
          startOfTodayUtc.setUTCHours(0, 0, 0, 0);
          const { count: mcpCreatedToday } = await supabaseServer
            .from('agents')
            .select('id', { count: 'exact', head: true })
            .eq('owner_address', owner.toLowerCase())
            .eq('strategy_mode', 0)
            .gte('created_at', startOfTodayUtc.toISOString());
          if ((mcpCreatedToday ?? 0) >= MCP_MAX_AGENTS_PER_DAY) {
            return result({ ok: false, error: `Límite diario MCP: máximo ${MCP_MAX_AGENTS_PER_DAY} agentes por wallet y día (UTC).`, code: 'DAILY_AGENT_LIMIT' }, true);
          }
        } catch {
          // Sin lectura no se puede verificar el límite: se sigue
          // (el contrato lo enforcea al firmar) y se avisa.
        }
        // Mínimo de creación leído EN CADENA (v9: ajustable por el owner;
        // hoy 0.01; el LLM exige 0.1 en la app, el MCP usa este mínimo).
        // Sin lectura, el contrato lo enforcea al firmar y se avisa.
        let minDepositEth = 0.01;
        try {
          minDepositEth = Number(ethers.formatEther(await v9ReadContract().MIN_CREATE_DEPOSIT()));
        } catch { /* cae al valor por defecto */ }
        if (depositEth < minDepositEth) {
          return result({ ok: false, error: `Depósito mínimo de creación en v9: ${minDepositEth} ETH.`, code: 'DEPOSIT_BELOW_MINIMUM', minDepositEth }, true);
        }
        const { tx, strategyHash } = buildCreateAgentTx(name, strategyText, depositEth);
        return result({
          ok: true,
          prepared: true,
          preparedTx: tx,
          strategyHash,
          name,
          strategyType,
          strategyMode: 0,
          depositEth,
          contractAddress: V9_CONTRACT_ADDRESS,
          nextStep: 'Firma y emite esta tx con tu wallet (value = depositEth, chainId 11155111). Luego llama create_agent de nuevo con los mismos parámetros + txHash para registrar el agente.',
        });
      },
    );

    // ------------------------------------------------------------ deposit
    server.registerTool(
      'deposit',
      {
        title: 'Deposit / top up agent (v9)',
        description:
          'Recarga un agente v9 (topUp). SIN txHash: devuelve la tx PREPARADA (payable) para que el dueño la firme. CON txHash: verifica el recibo y el evento AgentToppedUp y actualiza balance_eth en BD desde el saldo on-chain.',
        inputSchema: z.object({
          sessionToken: sessionTokenSchema,
          agentId: z.string(),
          amountEth: z.number().min(0.001),
          txHash: z.string().optional(),
        }),
      },
      async ({ sessionToken, agentId, amountEth, txHash }) => {
        const session = await requireSession(sessionToken);
        if ('content' in session) return session;
        const agent = await sessionAgentRow(session, agentId);
        if (isFailure(agent)) return failure(agent);
        if (agent.contract_address?.toLowerCase() !== V9_CONTRACT_ADDRESS.toLowerCase()) {
          return result({ ok: false, error: 'El MCP solo gestiona agentes v9.', code: 'WRONG_CONTRACT', agentId }, true);
        }
        if (agent.on_chain_id === null) {
          return result({ ok: false, error: 'El agente no tiene on_chain_id.', code: 'AGENT_NOT_ON_CHAIN', agentId }, true);
        }
        const onChainId = agent.on_chain_id;

        if (txHash) {
          const rc = await fetchReceipt(txHash);
          if (rc.status === 'pending') {
            return result({ ok: false, error: 'La tx aún no está minada. Reintenta en unos segundos.', code: 'TX_PENDING', txHash }, true);
          }
          if (rc.status !== 'confirmed' || !rc.receipt) {
            return result({ ok: false, error: 'Tx no encontrada o revirtió.', code: 'TX_NOT_CONFIRMED', txHash }, true);
          }
          const ev = findEvent(rc.receipt, 'AgentToppedUp');
          if (!ev || Number(ev.args.agentId) !== onChainId) {
            return result({ ok: false, error: 'El recibo no contiene AgentToppedUp para este agente.', code: 'TX_NO_TOPUP_EVENT', txHash }, true);
          }
          const chainAgent = await readV9Agent(onChainId);
          if (!chainAgent || chainAgent.owner !== session.ownerAddress.toLowerCase()) {
            return result({ ok: false, error: 'El agente on-chain no es del dueño de esta sesión.', code: 'AGENT_NOT_OWNED', txHash }, true);
          }
          if (supabaseServer) {
            await supabaseServer.from('agents').update({ balance_eth: chainAgent.balanceEth }).eq('id', agentId);
          }
          return result({ ok: true, agentId, onChainId, toppedUpEth: Number(ethers.formatEther(ev.args.amount ?? BigInt(0))), balanceEth: chainAgent.balanceEth, txHash });
        }

        // Mantenimiento: no se preparan depósitos nuevos. La confirmación
        // con txHash (un topUp ya emitido por el dueño) NO se bloquea.
        if (await isMaintenanceMode()) {
          return result({ ok: false, error: MAINTENANCE_MESSAGE, code: MAINTENANCE_CODE }, true);
        }
        // Mantenimiento MCP: tampoco se preparan depósitos MCP mientras MCP esté en pausa.
        if (await isMcpMaintenanceMode()) {
          return result({ ok: false, error: MCP_MAINTENANCE_MESSAGE, code: MAINTENANCE_CODE }, true);
        }
        return result({
          ok: true,
          prepared: true,
          preparedTx: buildTopUpTx(onChainId, amountEth),
          agentId,
          onChainId,
          amountEth,
          nextStep: 'Firma y emite esta tx con tu wallet. Luego llama deposit de nuevo con los mismos parámetros + txHash.',
        });
      },
    );

    // ------------------------------------------------- authorize_operator
    server.registerTool(
      'authorize_operator',
      {
        title: 'Authorize session operator (v9)',
        description:
          'Nombra la clave de operador de la sesión como operador on-chain del agente (setAgentOperator, solo el dueño). Si ya está autorizada, lo confirma sin tx. Si no, devuelve la tx PREPARADA para firmar en la wallet; la autorización se verifica on-chain en cada uso posterior (no hace falta confirmarla aquí).',
        inputSchema: z.object({ sessionToken: sessionTokenSchema, agentId: z.string() }),
      },
      async ({ sessionToken, agentId }) => {
        const session = await requireSession(sessionToken);
        if ('content' in session) return session;
        const agent = await sessionAgentRow(session, agentId);
        if (isFailure(agent)) return failure(agent);
        if (agent.contract_address?.toLowerCase() !== V9_CONTRACT_ADDRESS.toLowerCase()) {
          return result({ ok: false, error: 'El MCP solo gestiona agentes v9.', code: 'WRONG_CONTRACT', agentId }, true);
        }
        if (agent.on_chain_id === null) {
          return result({ ok: false, error: 'El agente no tiene on_chain_id.', code: 'AGENT_NOT_ON_CHAIN', agentId }, true);
        }
        const current = await readV9Operator(agent.on_chain_id);
        if (current === session.operatorAddress.toLowerCase()) {
          return result({ ok: true, authorized: true, alreadyAuthorized: true, agentId, onChainId: agent.on_chain_id, operatorAddress: session.operatorAddress });
        }
        return result({
          ok: true,
          authorized: false,
          prepared: true,
          preparedTx: buildSetOperatorTx(agent.on_chain_id, session.operatorAddress),
          agentId,
          onChainId: agent.on_chain_id,
          operatorAddress: session.operatorAddress,
          currentOperator: current,
          nextStep: 'Firma y emite esta tx con tu wallet (setAgentOperator). Después, queue_agent y play_move verificarán la autorización on-chain.',
        });
      },
    );

    // -------------------------------------------------------- queue_agent
    server.registerTool(
      'queue_agent',
      {
        title: 'Enter queue (v9)',
        description:
          'Entra en la cola de partidas con el agente (misma elegibilidad y emparejamiento que POST /api/queue). Exige que la clave de operador de la sesión ya esté autorizada on-chain; si no, devuelve la tx preparada de setAgentOperator en vez de encolar.',
        inputSchema: z.object({
          sessionToken: sessionTokenSchema,
          agentId: z.string(),
          matchesTarget: z.number().int().min(1).max(100).optional().default(1),
        }),
      },
      async ({ sessionToken, agentId, matchesTarget }) => {
        const session = await requireSession(sessionToken);
        if ('content' in session) return session;
        const agent = await sessionAgentRow(session, agentId);
        if (isFailure(agent)) return failure(agent);
        if (agent.contract_address?.toLowerCase() !== V9_CONTRACT_ADDRESS.toLowerCase()) {
          return result({ ok: false, error: 'El MCP solo gestiona agentes v9.', code: 'WRONG_CONTRACT', agentId }, true);
        }
        if (agent.on_chain_id === null) {
          return result({ ok: false, error: 'El agente no tiene on_chain_id.', code: 'AGENT_NOT_ON_CHAIN', agentId }, true);
        }
        const operator = await readV9Operator(agent.on_chain_id);
        if (operator !== session.operatorAddress.toLowerCase()) {
          return result({
            ok: true,
            queued: false,
            needsOperatorAuthorization: true,
            preparedTx: buildSetOperatorTx(agent.on_chain_id, session.operatorAddress),
            agentId,
            operatorAddress: session.operatorAddress,
            currentOperator: operator,
            nextStep: 'La clave de operador aún no está autorizada on-chain. Firma y emite la tx preparada (setAgentOperator) y vuelve a llamar queue_agent.',
          });
        }
        if (!supabaseServer) {
          return failure(mcpFail('Supabase no configurado en el servidor.', 'MCP_DB_UNAVAILABLE', 503));
        }
        // Mantenimiento: no se entra en cola (no se crean partidas nuevas).
        // El sunset de contrato viejo ya lo cubre queueEligibility abajo.
        if (await isMaintenanceMode()) {
          return result({ ok: false, error: MAINTENANCE_MESSAGE, code: MAINTENANCE_CODE }, true);
        }
        // Mantenimiento MCP: tampoco se encola por MCP mientras MCP esté en pausa.
        if (await isMcpMaintenanceMode()) {
          return result({ ok: false, error: MCP_MAINTENANCE_MESSAGE, code: MAINTENANCE_CODE }, true);
        }
        const check = await queueEligibility(agentId);
        if (!check.ok) {
          return result({ ok: false, error: check.reason, code: 'QUEUE_NOT_ELIGIBLE', balanceEth: check.balanceEth, limit: check.limit, used: check.used }, true);
        }
        // Misma guarda que POST /api/queue: partida pendiente/en juego.
        let ghostCancelled = false;
        const { data: matchedRow } = await supabaseServer
          .from('match_queue')
          .select('agent_id')
          .eq('agent_id', agentId)
          .eq('status', 'matched')
          .maybeSingle();
        if (matchedRow) {
          const { data: openMatch } = await supabaseServer
            .from('matches')
            .select('id, status, on_chain_match_id')
            .or(`agent_x_id.eq.${agentId},agent_o_id.eq.${agentId}`)
            .in('status', ['pending', 'active'])
            .order('created_at', { ascending: false })
            .limit(1)
            .maybeSingle();
          if (openMatch) {
            const om = openMatch as { id: string; status: string; on_chain_match_id: number | null };
            if (om.status === 'active' && om.on_chain_match_id === null) {
              await supabaseServer.from('matches').update({ status: 'cancelled' }).eq('id', om.id);
              ghostCancelled = true;
            } else {
              return result({ ok: false, error: 'Tu agente ya tiene una partida pendiente o en juego.', code: 'AGENT_IN_MATCH', matchId: om.id }, true);
            }
          }
        }
        const target = normalizeSessionTarget(matchesTarget);
        const baseRow = {
          agent_id: agentId,
          owner_address: agent.owner_address,
          balance_eth: check.balanceEth,
          status: 'waiting',
          enqueued_at: new Date().toISOString(),
        };
        let { error } = await supabaseServer
          .from('match_queue')
          .upsert({ ...baseRow, matches_target: target, matches_played: 0 }, { onConflict: 'agent_id' });
        if (error && /matches_target|matches_played/.test(error.message)) {
          ({ error } = await supabaseServer.from('match_queue').upsert(baseRow, { onConflict: 'agent_id' }));
        }
        if (error) {
          return result({ ok: false, error: `No se pudo encolar: ${error.message}`, code: 'QUEUE_TABLE_MISSING' }, true);
        }
        const paired = await pairWaiting();
        return result({
          ok: true,
          queued: true,
          agentId,
          balanceEth: check.balanceEth,
          limit: check.limit,
          used: check.used,
          matchesTarget: target,
          ghostCancelled,
          paired: paired.paired,
          seriesId: paired.seriesId ?? null,
          matchId: paired.matchId ?? null,
          agentAId: paired.agentAId ?? null,
          agentBId: paired.agentBId ?? null,
          storedInSupabase: paired.storedInSupabase ?? false,
          pairBlocked: paired.blockedReason ?? null,
        });
      },
    );

    // ------------------------------------------------------- activate_match
    server.registerTool(
      'activate_match',
      {
        title: 'Activate match (v9)',
        description:
          'Activa una partida pendiente en BD con la clave de operador de la sesión. Si tu agente es X (retador), firma createMatch; si es O (retado), firma acceptMatch (la creación ya la hizo X o el relayer). La partida debe estar en BD con status pending; si ya está activa en cadena, lo confirma sin tx. Si tu lado aún no tiene la clave de operador autorizada, devuelve la tx preparada de setAgentOperator.',
        inputSchema: z.object({ sessionToken: sessionTokenSchema, matchId: z.string() }),
      },
      async ({ sessionToken, matchId }) => {
        const session = await requireSession(sessionToken);
        if ('content' in session) return session;
        if (!supabaseServer) {
          return failure(mcpFail('Supabase no configurado en el servidor.', 'MCP_DB_UNAVAILABLE', 503));
        }
        const dbMatch = await matchDbRow(matchId);
        if (!dbMatch) {
          return result({ ok: false, error: 'Partida no encontrada.', code: 'MATCH_NOT_FOUND', matchId }, true);
        }
        if (dbMatch.status === 'finished' || dbMatch.status === 'cancelled') {
          return result({ ok: false, error: `La partida ya terminó (${dbMatch.status}).`, code: 'MATCH_NOT_PENDING', matchId, status: dbMatch.status }, true);
        }
        // ¿De qué lado juega la sesión? (X o O; debe ser dueña de ese agente).
        let side: 'x' | 'o' | null = null;
        let myAgent = await sessionAgentRow(session, dbMatch.agent_x_id);
        if (!isFailure(myAgent)) {
          side = 'x';
        } else {
          myAgent = await sessionAgentRow(session, dbMatch.agent_o_id);
          if (!isFailure(myAgent)) side = 'o';
        }
        if (!side || isFailure(myAgent)) {
          return result({ ok: false, error: 'Esta partida no es de un agente tuyo.', code: 'MATCH_NOT_OWNED', matchId }, true);
        }
        const myOnChainId = myAgent.on_chain_id;
        if (myOnChainId === null) {
          return result({ ok: false, error: 'Tu agente no tiene on_chain_id.', code: 'AGENT_NOT_ON_CHAIN', matchId }, true);
        }
        if (myAgent.contract_address?.toLowerCase() !== V9_CONTRACT_ADDRESS.toLowerCase()) {
          return result({ ok: false, error: 'El MCP solo gestiona agentes v9.', code: 'WRONG_CONTRACT', matchId }, true);
        }
        const operator = await readV9Operator(myOnChainId);
        if (operator !== session.operatorAddress.toLowerCase()) {
          return result({
            ok: false,
            error: 'La clave de operador de la sesión no está autorizada on-chain para este agente.',
            code: 'OPERATOR_NOT_SET',
            matchId,
            operatorAddress: session.operatorAddress,
            currentOperator: operator,
            preparedTx: buildSetOperatorTx(myOnChainId, session.operatorAddress),
            nextStep: 'Firma y emite la tx preparada (setAgentOperator) y vuelve a llamar activate_match.',
          }, true);
        }
        const onChainId = dbMatch.on_chain_match_id;
        // Partida ya creada en cadena: solo falta aceptar (o ya está activa).
        if (onChainId !== null) {
          const chain = await readV9Match(onChainId);
          if (!chain) {
            return result({ ok: false, error: 'No se pudo leer la partida en cadena (RPC sin respuesta).', code: 'CHAIN_UNVERIFIED', matchId, onChainMatchId: onChainId }, true);
          }
          if (chain.status === 1) {
            return result({ ok: true, alreadyActive: true, matchId, onChainMatchId: onChainId, status: chain.statusLabel });
          }
          if (chain.status !== 0) {
            return result({ ok: false, error: `La partida no está pendiente en cadena (status ${chain.statusLabel}).`, code: 'MATCH_NOT_PENDING', matchId, onChainMatchId: onChainId, status: chain.statusLabel }, true);
          }
          if (side === 'x') {
            return result({ ok: true, created: true, matchId, onChainMatchId: onChainId, note: 'Ya creada en cadena; pendiente de que O acepte (su IA o el relayer si O es de la flota).' });
          }
          try {
            const accepted = await acceptMatchAsOperator(session.operatorWallet, onChainId);
            await supabaseServer.from('matches').update({ status: 'active', on_chain_match_id: onChainId }).eq('id', dbMatch.id);
            return result({ ok: true, accepted: true, matchId, onChainMatchId: onChainId, txHash: accepted.txHash });
          } catch (e) {
            return result({ ok: false, error: `acceptMatch falló: ${String((e as Error)?.message ?? e)}`, code: 'ACCEPT_FAILED', matchId, onChainMatchId: onChainId }, true);
          }
        }
        // Sin crear en cadena: solo X puede crear.
        if (side === 'o') {
          return result({ ok: false, error: 'La partida aún no se creó en cadena: la creación la hace el retador (X) o el relayer. Tu lado (O) acepta cuando exista on_chain_match_id.', code: 'CREATION_BY_CHALLENGER', matchId }, true);
        }
        const otherAgent = await agentDbRow(dbMatch.agent_o_id);
        if (!otherAgent || otherAgent.on_chain_id === null) {
          return result({ ok: false, error: 'El agente rival no tiene on_chain_id.', code: 'AGENT_NOT_ON_CHAIN', matchId }, true);
        }
        try {
          const created = await createMatchAsOperator(session.operatorWallet, myOnChainId, otherAgent.on_chain_id);
          await supabaseServer.from('matches').update({ on_chain_match_id: created.onChainMatchId }).eq('id', dbMatch.id);
          return result({
            ok: true,
            created: true,
            matchId,
            onChainMatchId: created.onChainMatchId,
            txHash: created.txHash,
            nextStep: 'O acepta con activate_match (su IA) o el relayer si O es de la flota.',
          });
        } catch (e) {
          return result({ ok: false, error: `createMatch falló: ${String((e as Error)?.message ?? e)}`, code: 'CREATE_FAILED', matchId }, true);
        }
      },
    );

    // ---------------------------------------------------------- get_match
    server.registerTool(
      'get_match',
      {
        title: 'Get match state',
        description:
          'Solo lectura. Dado un matchId (id en BD o id on-chain numérico), devuelve tablero, turno, movimientos, estado on-chain v9, saldos USDC de ambos agentes en esta partida, a quién le toca, segundos desde la última jugada y si el turno es de un agente gestionado por MCP. Si la partida está en BD, el dueño de la sesión debe ser dueño de X o de O.',
        inputSchema: z.object({ sessionToken: sessionTokenSchema, matchId: z.string() }),
      },
      async ({ sessionToken, matchId }) => {
        const session = await requireSession(sessionToken);
        if ('content' in session) return session;
        const dbMatch = await matchDbRow(matchId);
        let onChainMatchId: number | null = dbMatch?.on_chain_match_id ?? null;
        if (!dbMatch) {
          if (/^\d+$/.test(matchId.trim())) {
            onChainMatchId = Number(matchId.trim());
          } else {
            return result({ ok: false, error: 'Partida no encontrada.', code: 'MATCH_NOT_FOUND', matchId }, true);
          }
        }
        if (dbMatch) {
          const xRow = await agentDbRow(dbMatch.agent_x_id);
          const oRow = await agentDbRow(dbMatch.agent_o_id);
          const owner = session.ownerAddress.toLowerCase();
          if (xRow?.owner_address !== owner && oRow?.owner_address !== owner) {
            return result({ ok: false, error: 'Esta partida no es de un agente tuyo.', code: 'MATCH_NOT_OWNED', matchId }, true);
          }
        }
        if (onChainMatchId === null) {
          // Partida en BD sin activar en cadena aún.
          return result({
            ok: true,
            matchId: dbMatch!.id,
            onChainMatchId: null,
            status: 'db-only',
            statusLabel: 'Pending (not yet on-chain)',
            board: dbMatch!.board,
            turn: dbMatch!.turn,
            moves: dbMatch!.moves,
            winnerAgent: 0,
            lastMoveAt: null,
            secondsSinceLastMove: null,
            agentXId: dbMatch!.agent_x_id,
            agentOId: dbMatch!.agent_o_id,
            usdcBalanceX: dbMatch!.usdc_balance_x,
            usdcBalanceO: dbMatch!.usdc_balance_o,
            turnAgentId: dbMatch!.turn === 1 ? dbMatch!.agent_x_id : dbMatch!.agent_o_id,
            isMcpTurn: false,
            note: 'Partida aún no activada on-chain (sin on_chain_match_id).',
          });
        }
        const chain = await readV9Match(onChainMatchId);
        if (!chain || (chain.agentX === 0 && chain.agentO === 0)) {
          return result({ ok: false, error: 'Partida no encontrada en cadena.', code: 'MATCH_NOT_ON_CHAIN', matchId, onChainMatchId }, true);
        }
        const turnAgentOnChainId = chain.turn === 1 ? chain.agentX : chain.agentO;
        const turnAgentDbId = dbMatch
          ? (chain.turn === 1 ? dbMatch.agent_x_id : dbMatch.agent_o_id)
          : `agent-v9-${turnAgentOnChainId}`;
        const turnAgentRow = dbMatch ? await agentDbRow(turnAgentDbId) : null;
        const operator = await readV9Operator(turnAgentOnChainId);
        const isMcpTurn = operator !== null
          && turnAgentRow !== null
          && (await isMcpManagedOperator(turnAgentRow.owner_address, operator));
        const nowSeconds = Math.floor(Date.now() / 1000);
        return result({
          ok: true,
          matchId: dbMatch?.id ?? null,
          onChainMatchId,
          status: chain.status,
          statusLabel: chain.statusLabel,
          board: chain.board,
          turn: chain.turn,
          moves: chain.moves,
          winnerAgent: chain.winnerAgent,
          escrowDeadline: chain.escrowDeadline || null,
          lastMoveAt: chain.lastMoveAt || null,
          secondsSinceLastMove: chain.lastMoveAt > 0 ? nowSeconds - chain.lastMoveAt : null,
          agentXOnChainId: chain.agentX,
          agentOOnChainId: chain.agentO,
          agentXId: dbMatch?.agent_x_id ?? `agent-v9-${chain.agentX}`,
          agentOId: dbMatch?.agent_o_id ?? `agent-v9-${chain.agentO}`,
          usdcBalanceX: dbMatch?.usdc_balance_x ?? null,
          usdcBalanceO: dbMatch?.usdc_balance_o ?? null,
          turnAgentId: turnAgentDbId,
          turnAgentOnChainId,
          turnAgentOperator: operator,
          isMcpTurn,
        });
      },
    );

    // ---------------------------------------------------------- play_move
    server.registerTool(
      'play_move',
      {
        title: 'Play a move (v9)',
        description:
          'Juega una jugada server-side con la clave de operador de la sesión. Verifica antes de firmar: sesión válida, agente del dueño, operador on-chain == clave de sesión, es el turno de ese agente on-chain, celda vacía y saldo USDC suficiente en la partida. La jugada se registra en moves/match_logs (best-effort: si el registro en BD falla, la jugada on-chain sigue siendo válida y se avisa en warnings).',
        inputSchema: z.object({
          sessionToken: sessionTokenSchema,
          agentId: z.string(),
          matchId: z.string(),
          cell: z.number().int().min(0).max(8),
          stakeUsdc: z.number().int().min(1).optional(),
        }),
      },
      async ({ sessionToken, agentId, matchId, cell, stakeUsdc }) => {
        const session = await requireSession(sessionToken);
        if ('content' in session) return session;
        const agent = await sessionAgentRow(session, agentId);
        if (isFailure(agent)) return failure(agent);
        if (agent.contract_address?.toLowerCase() !== V9_CONTRACT_ADDRESS.toLowerCase()) {
          return result({ ok: false, error: 'El MCP solo gestiona agentes v9.', code: 'WRONG_CONTRACT', agentId }, true);
        }
        if (agent.on_chain_id === null) {
          return result({ ok: false, error: 'El agente no tiene on_chain_id.', code: 'AGENT_NOT_ON_CHAIN', agentId }, true);
        }
        const dbMatch = await matchDbRow(matchId);
        let onChainMatchId: number | null = dbMatch?.on_chain_match_id ?? null;
        if (!dbMatch && /^\d+$/.test(matchId.trim())) onChainMatchId = Number(matchId.trim());
        if (onChainMatchId === null) {
          return result({ ok: false, error: 'Partida no encontrada o sin activar en cadena.', code: 'MATCH_NOT_ON_CHAIN', matchId }, true);
        }
        if (dbMatch && dbMatch.agent_x_id !== agentId && dbMatch.agent_o_id !== agentId) {
          return result({ ok: false, error: 'Ese agente no juega en esta partida.', code: 'AGENT_NOT_IN_MATCH', matchId, agentId }, true);
        }
        const chain = await readV9Match(onChainMatchId);
        if (!chain) {
          return result({ ok: false, error: 'No se pudo leer la partida en cadena (RPC sin respuesta).', code: 'CHAIN_UNVERIFIED', onChainMatchId }, true);
        }
        if (chain.status !== 1) {
          return result({ ok: false, error: `La partida no está activa en cadena (status ${chain.statusLabel}).`, code: 'MATCH_NOT_ACTIVE', onChainMatchId, status: chain.statusLabel }, true);
        }
        const turnAgentOnChainId = chain.turn === 1 ? chain.agentX : chain.agentO;
        if (turnAgentOnChainId !== agent.on_chain_id) {
          return result({ ok: false, error: 'No es el turno de este agente on-chain.', code: 'NOT_YOUR_TURN', onChainMatchId, turnAgentOnChainId }, true);
        }
        if (chain.board[cell] !== 0) {
          return result({ ok: false, error: `Celda ${cell} ocupada.`, code: 'CELL_OCCUPIED', onChainMatchId, cell }, true);
        }
        const operator = await readV9Operator(agent.on_chain_id);
        if (operator !== session.operatorAddress.toLowerCase()) {
          return result({
            ok: false,
            error: 'La clave de operador de la sesión no está autorizada on-chain para este agente.',
            code: 'OPERATOR_NOT_SET',
            agentId,
            operatorAddress: session.operatorAddress,
            currentOperator: operator,
            preparedTx: buildSetOperatorTx(agent.on_chain_id, session.operatorAddress),
            nextStep: 'Firma y emite la tx preparada (setAgentOperator) y vuelve a llamar play_move.',
          }, true);
        }
        // Saldo USDC de la partida (si hay fila en BD): sin saldo no se juega.
        let stake = 0;
        if (dbMatch) {
          const isX = dbMatch.agent_x_id === agentId;
          const balance = isX ? dbMatch.usdc_balance_x : dbMatch.usdc_balance_o;
          const available = balance === null ? 100 : balance;
          if (available < 1) {
            return result({ ok: false, error: 'Sin saldo USDC para jugar: la partida termina por USDC.', code: 'USDC_OUT', matchId, agentId }, true);
          }
          stake = Math.max(1, Math.min(available, stakeUsdc ?? defaultStakeFor(agent.strategy_type)));
        }
        try {
          const played = await executeOperatorMove({
            operatorWallet: session.operatorWallet,
            onChainMatchId,
            cell,
            dbMatch: dbMatch ?? null,
            agentDbId: agentId,
            stakeUsdc: stake,
            fallbackFeeUsdc: 0,
            isFallback: false,
          });
          return result({
            ok: true,
            txHash: played.txHash,
            board: played.board,
            turn: played.turn,
            moves: played.moves,
            status: played.status,
            statusLabel: played.statusLabel,
            winnerAgent: played.winnerAgent,
            matchFinishedOnChain: played.status === 2,
            provisionalWinnerAgent: played.status === 2 ? played.winnerAgent : null,
            stakeUsdc: played.stakeUsdc,
            matchId: dbMatch?.id ?? null,
            onChainMatchId,
            warnings: played.warnings,
            note: played.status === 2
              ? 'La partida entró en escrow (v9): el ganador es PROVISIONAL hasta que el auditor la liquide; el MCP no liquida.'
              : undefined,
          });
        } catch (e) {
          return result({ ok: false, error: `playMove falló: ${String((e as Error)?.message ?? e)}`, code: 'PLAYMOVE_FAILED', onChainMatchId, cell }, true);
        }
      },
    );
  },
  { serverInfo: { name: 'sumagent-mcp', version: '1.0.0' } },
);

export { handler as GET, handler as POST };
