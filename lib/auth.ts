// Autenticación de la API de Sumagent (auditoría B-01/B-02, 2026-11-15).
//
// Prueba de propiedad EIP-191: el cliente firma con su wallet un mensaje de
// texto plano y el servidor recupera la dirección con ethers.verifyMessage.
// La dirección recuperada debe coincidir con el `owner_address` del agente
// leído de la base de datos (o con el dueño on-chain en la creación).
// NUNCA se confía en un `ownerAddress`/`owner` que venga en el body.
//
// Este archivo es PURO (sin imports de servidor): lo usan tanto las rutas
// API (servidor) como los componentes cliente. La verificación contra BD y
// contra el contrato vive en `lib/auth-server.ts`.
//
// FORMATO EXACTO DEL MENSAJE FIRMADO (5 líneas, sin espacios al final):
//   Sumagent — firma de propiedad
//   action: <accion>
//   agentId: <id del agente en BD, o draft-… en regeneraciones>
//   scope: <opcional: matchId en acciones de partida>
//   nonce: <uuid aleatorio por firma>
//   expires: <unix segundos>
//
// La línea `scope:` solo aparece cuando hay scope. El mensaje es el mismo
// que firma el cliente y el que verifica el servidor: cualquier cambio de
// formato aquí rompe las firmas ya emitidas dentro de su ventana.
//
// ACCIONES (una por vía de escritura; el servidor exige la acción exacta
// que corresponde a cada ruta):
//   create-agent         POST /api/agents (+ PUT/DELETE /api/agents)
//   enter-queue          POST /api/queue
//   leave-queue          DELETE /api/queue
//   pair-queue           POST /api/queue/pair (agentId = un agente propio en espera)
//   match-write          PATCH /api/matches y POST /api/match-logs (scope = matchId)
//   regenerate-strategy  POST /api/strategy-regenerations
//   mcp-session          MCP: establecimiento de sesión (agentId = 'mcp-session',
//     sin scope). La firma NO autoriza ninguna jugada ni tx: solo prueba
//     que el firmante es dueño de la wallet, y el servidor emite a cambio
//     un token de sesión (24 h) + una clave de operador efímera. Ver
//     lib/mcp.ts y app/api/mcp/route.ts.
//   admin-maintenance    POST /api/admin/maintenance (agentId = 'admin',
//     sin scope). Enciende/apaga el modo actualización programada. El
//     servidor exige ADEMÁS que el firmante sea el dueño on-chain del
//     contrato actual (owner() en cadena); una firma de cualquier otra
//     wallet da 403. Ver lib/maintenance.ts.
//   admin-v9-params      POST /api/admin/v9-params (agentId = 'admin',
//     sin scope). Verifica que el firmante es el dueño on-chain de v9 y
//     valida los valores antes de que la UI envíe la tx del setter en
//     cadena (el servidor no tiene la clave del owner: la tx la firma el
//     dueño en su wallet). Ver app/api/admin/v9-params/route.ts.
//
// TRANSPORTE: el cliente envía el payload `auth` dentro del JSON del body
// (`{ ..., auth: { action, agentId, scope?, nonce, expires, signature } }`)
// o, para DELETE sin body, en las cabeceras `x-sumagent-action`,
// `x-sumagent-agent-id`, `x-sumagent-scope`, `x-sumagent-nonce`,
// `x-sumagent-expires` y `x-sumagent-signature`.
//
// VENTANA: la firma expira a los 5 minutos (AUTH_WINDOW_SECONDS). No hay
// almacén de nonces: una firma puede reutilizarse dentro de su ventana,
// pero solo por su firmante, para su acción y su agente/scope. Las rutas
// que liquidan (PATCH matches finished) se protegen además con la
// verificación en cadena o el secreto del relayer, y con el guard de estado
// ya terminado, así que una repetición dentro de la ventana no duplica nada.

import { ethers } from 'ethers';

/** Ventana de validez de una firma, en segundos (5 min). */
export const AUTH_WINDOW_SECONDS = 300;

/** Acciones que el servidor acepta, una por vía de escritura. */
export const AUTH_ACTIONS = [
  'create-agent',
  'enter-queue',
  'leave-queue',
  'pair-queue',
  'match-write',
  'regenerate-strategy',
  'mcp-session',
  'admin-maintenance',
  'admin-v9-params',
] as const;
export type AuthAction = (typeof AUTH_ACTIONS)[number];

export interface AuthPayload {
  action: string;
  agentId: string;
  scope?: string;
  nonce: string;
  expires: number;
  signature: string;
}

/** Construye el mensaje exacto que se firma (y se verifica). */
export function buildAuthMessage(input: {
  action: string;
  agentId: string;
  scope?: string;
  nonce: string;
  expires: number;
}): string {
  const lines = [
    'Sumagent — firma de propiedad',
    `action: ${input.action}`,
    `agentId: ${input.agentId}`,
  ];
  if (input.scope) lines.push(`scope: ${input.scope}`);
  lines.push(`nonce: ${input.nonce}`, `expires: ${input.expires}`);
  return lines.join('\n');
}

/** Nonce aleatorio por firma (uuid v4). */
export function newAuthNonce(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  // Fallback sin crypto.randomUUID (navegadores viejos / Node <19).
  const bytes = new Uint8Array(16);
  globalThis.crypto?.getRandomValues?.(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Expiración para una firma nueva: ahora + ventana de 5 min. */
export function newAuthExpiry(nowSeconds = Math.floor(Date.now() / 1000)): number {
  return nowSeconds + AUTH_WINDOW_SECONDS;
}

/**
 * Verifica un payload de firma contra la acción y el agente esperados.
 * Devuelve la dirección recuperada (checksummed) o null si algo no cuadra:
 * acción/agente distintos, nonce vacío, firma expirada, expiración más
 * allá de la ventana (reloj adelantado) o firma inválida.
 */
export function verifyAuthPayload(
  payload: unknown,
  expectedAction: string,
  expectedAgentId: string,
  expectedScope?: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const p = payload as Partial<AuthPayload>;
  if (p.action !== expectedAction) return null;
  if (typeof p.agentId !== 'string' || p.agentId !== expectedAgentId) return null;
  if (typeof p.scope === 'string' && p.scope.length > 0) {
    if (expectedScope === undefined || p.scope !== expectedScope) return null;
  } else if (expectedScope !== undefined) {
    return null;
  }
  if (typeof p.nonce !== 'string' || p.nonce.trim().length < 8) return null;
  if (typeof p.expires !== 'number' || !Number.isInteger(p.expires)) return null;
  // Expirada, o con expiración más allá de la ventana (firma del futuro).
  if (p.expires <= nowSeconds) return null;
  if (p.expires - nowSeconds > AUTH_WINDOW_SECONDS + 60) return null;
  if (typeof p.signature !== 'string' || p.signature.length < 100) return null;
  try {
    const message = buildAuthMessage({
      action: p.action,
      agentId: p.agentId,
      scope: typeof p.scope === 'string' && p.scope.length > 0 ? p.scope : undefined,
      nonce: p.nonce,
      expires: p.expires,
    });
    const recovered = ethers.verifyMessage(message, p.signature);
    return ethers.isAddress(recovered) ? ethers.getAddress(recovered) : null;
  } catch {
    return null;
  }
}

/**
 * Extrae el payload `auth` de una petición: del body JSON (`body.auth`) o
 * de las cabeceras `x-sumagent-*` (para DELETE, que no lleva body).
 * `body` puede ser el JSON ya parseado o null si no se pudo parsear.
 */
export function authPayloadFromRequest(
  req: Request,
  body: Record<string, unknown> | null,
): AuthPayload | null {
  const fromBody = body?.auth;
  if (fromBody && typeof fromBody === 'object') {
    const p = fromBody as Partial<AuthPayload>;
    if (typeof p.signature === 'string') {
      return {
        action: String(p.action ?? ''),
        agentId: String(p.agentId ?? ''),
        scope: typeof p.scope === 'string' ? p.scope : undefined,
        nonce: String(p.nonce ?? ''),
        expires: typeof p.expires === 'number' ? p.expires : Number(p.expires) || 0,
        signature: p.signature,
      };
    }
  }
  const h = (name: string) => req.headers.get(name) ?? '';
  const signature = h('x-sumagent-signature');
  if (!signature) return null;
  return {
    action: h('x-sumagent-action'),
    agentId: h('x-sumagent-agent-id'),
    scope: h('x-sumagent-scope') || undefined,
    nonce: h('x-sumagent-nonce'),
    expires: Number(h('x-sumagent-expires')) || 0,
    signature,
  };
}

/** Cabeceras `x-sumagent-*` para un payload (DELETE sin body). */
export function authHeaders(payload: AuthPayload): Record<string, string> {
  const headers: Record<string, string> = {
    'x-sumagent-action': payload.action,
    'x-sumagent-agent-id': payload.agentId,
    'x-sumagent-nonce': payload.nonce,
    'x-sumagent-expires': String(payload.expires),
    'x-sumagent-signature': payload.signature,
  };
  if (payload.scope) headers['x-sumagent-scope'] = payload.scope;
  return headers;
}

// ---------- Lado cliente ----------

export interface AuthSigner {
  signMessage(message: string): Promise<string>;
  getAddress(): Promise<string>;
}

/** Firma un payload nuevo (una interacción con la wallet). */
export async function signAuthPayload(
  signer: AuthSigner,
  action: string,
  agentId: string,
  scope?: string,
): Promise<AuthPayload> {
  const nonce = newAuthNonce();
  const expires = newAuthExpiry();
  const message = buildAuthMessage({ action, agentId, scope, nonce, expires });
  const signature = await signer.signMessage(message);
  return { action, agentId, scope, nonce, expires, signature };
}

// Caché de firmas por acción+agente+scope (4 min, dentro de la ventana de
// 5 min): la arena registra varios logs por partida y el PATCH de fin más
// los logs comparten la misma acción `match-write`; sin caché, cada log
// pediría una firma nueva en la wallet. La firma cacheada solo la usa su
// firmante, para su acción y su partida, y caduca con la ventana.
const authCache = new Map<string, { payload: AuthPayload; address: string; until: number }>();

/**
 * Firma (o reutiliza, si sigue vigente) el payload para una acción.
 * Una firma por acción: los llamados repetidos dentro de 4 min no vuelven
 * a pedir confirmación en la wallet.
 */
export async function signAuthCached(
  signer: AuthSigner,
  action: string,
  agentId: string,
  scope?: string,
): Promise<AuthPayload> {
  const address = (await signer.getAddress()).toLowerCase();
  const key = `${action}:${agentId}:${scope ?? ''}:${address}`;
  const now = Date.now();
  const cached = authCache.get(key);
  if (cached && cached.until > now) return cached.payload;
  const payload = await signAuthPayload(signer, action, agentId, scope);
  authCache.set(key, { payload, address, until: now + 4 * 60 * 1000 });
  return payload;
}
