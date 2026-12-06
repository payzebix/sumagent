// Modo actualización programada (maintenance mode) de Sumagent.
//
// Cuando hay una actualización programada, el dueño enciende este modo y
// la app congela todo lo NUEVO hasta que se aplique:
//   - no se crean agentes nuevos (POST /api/agents, MCP create_agent),
//   - no se crean partidas nuevas (POST /api/queue, /api/queue/pair y
//     pairWaiting; el relayer no activa pendientes; el requeue no re-encola),
//   - no se hacen depósitos nuevos (topUp en la UI, MCP deposit).
// Lo que SIGUE funcionando siempre (es la vía de salida, nunca se
// bloquea): las partidas en juego terminan normal (el relayer sigue
// jugando y liquidando escrows), y los retiros y cierres de agentes
// (withdraw/closeAgent, incluido el cierre masivo de agentes viejos).
//
// El flag vive en `app_settings` (clave `maintenance_mode`,
// value {"enabled": bool}) — tabla creada por
// supabase/maintenance_mode.sql. Sin tabla (migración pendiente) o sin
// lectura, el modo es OFF: solo existe si alguien lo encendió
// explícitamente y quedó guardado. Por defecto OFF.
//
// El único que puede encender/apagar es el DUEÑO on-chain del contrato
// actual (v7): firma EIP-191 `admin-maintenance` y el servidor la
// contrasta con owner() leído en cadena (ver app/api/admin/maintenance).
// El relayer y el requeue leen el flag con la anon key (SELECT público).

import { ethers } from 'ethers';
import { supabaseServer } from './supabase-server';
import { CONTRACT_ADDRESS, SEPOLIA_RPC_URL, V7_CONTRACT_ADDRESS } from './constants';
import { abiFor } from './contract';

/** Código de error que devuelven las rutas cuando el mantenimiento está ON. */
export const MAINTENANCE_CODE = 'MAINTENANCE_MODE';

/** Mensaje que ve el usuario cuando algo está bloqueado por mantenimiento. */
export const MAINTENANCE_MESSAGE =
  'Actualización programada: no se crean agentes, partidas ni depósitos nuevos hasta que se aplique. Las partidas en juego terminan normal y los retiros y cierres siguen disponibles.';

/**
 * ¿Está programada una actualización? Sin tabla o sin lectura: OFF.
 * (La tabla solo existe si se aplicó supabase/maintenance_mode.sql.)
 */
export async function isMaintenanceMode(): Promise<boolean> {
  if (!supabaseServer) return false;
  try {
    const { data, error } = await supabaseServer
      .from('app_settings')
      .select('value')
      .eq('key', 'maintenance_mode')
      .maybeSingle();
    if (error || !data) return false;
    const v = (data as { value?: unknown }).value;
    return typeof v === 'object' && v !== null && (v as { enabled?: unknown }).enabled === true;
  } catch {
    return false;
  }
}

/**
 * Enciende/apaga el modo (el llamador ya verificó que es el owner).
 * Devuelve error si la tabla aún no existe (hay que aplicar la migración).
 */
export async function setMaintenanceMode(enabled: boolean): Promise<{ ok: boolean; error?: string }> {
  if (!supabaseServer) return { ok: false, error: 'Supabase no configurado en el servidor.' };
  const { error } = await supabaseServer.from('app_settings').upsert(
    { key: 'maintenance_mode', value: { enabled }, updated_at: new Date().toISOString() },
    { onConflict: 'key' },
  );
  if (error) {
    return {
      ok: false,
      error: `No se pudo guardar el modo (¿falta aplicar supabase/maintenance_mode.sql en el dashboard de Supabase?): ${error.message}`,
    };
  }
  return { ok: true };
}

/** Mensaje que ve el usuario cuando algo MCP está bloqueado por mantenimiento MCP. */
export const MCP_MAINTENANCE_MESSAGE =
  'MCP en mantenimiento: no se crean agentes MCP ni se encolan partidas MCP hasta que se desactive. El prompt y los botones siguen disponibles.';

/**
 * ¿Está MCP en mantenimiento? Sin tabla o sin lectura: OFF.
 * Flag propio (`mcp_maintenance_mode` en app_settings), distinto del modo
 * actualización programada global: pausa solo lo MCP (crear agente MCP,
 * depositar y encolar por MCP) y lo refleja la UI en la estrategia MCP.
 * Lo enciende/apaga solo el dueño on-chain (misma firma admin-maintenance).
 */
export async function isMcpMaintenanceMode(): Promise<boolean> {
  if (!supabaseServer) return false;
  try {
    const { data, error } = await supabaseServer
      .from('app_settings')
      .select('value')
      .eq('key', 'mcp_maintenance_mode')
      .maybeSingle();
    if (error || !data) return false;
    const v = (data as { value?: unknown }).value;
    return typeof v === 'object' && v !== null && (v as { enabled?: unknown }).enabled === true;
  } catch {
    return false;
  }
}

/** Enciende/apaga el mantenimiento MCP (el llamador ya verificó que es el owner). */
export async function setMcpMaintenanceMode(enabled: boolean): Promise<{ ok: boolean; error?: string }> {
  if (!supabaseServer) return { ok: false, error: 'Supabase no configurado en el servidor.' };
  const { error } = await supabaseServer.from('app_settings').upsert(
    { key: 'mcp_maintenance_mode', value: { enabled }, updated_at: new Date().toISOString() },
    { onConflict: 'key' },
  );
  if (error) {
    return {
      ok: false,
      error: `No se pudo guardar el modo MCP (¿falta aplicar supabase/maintenance_mode.sql en el dashboard de Supabase?): ${error.message}`,
    };
  }
  return { ok: true };
}

/**
 * Dueño on-chain del contrato actual (v7). null si no se pudo leer
 * (RPC caído): el llamante debe fallar cerrado, nunca asumir que sí.
 */
export async function contractOwnerAddress(): Promise<string | null> {
  const address = (CONTRACT_ADDRESS || V7_CONTRACT_ADDRESS || '').trim();
  if (!address) return null;
  try {
    const provider = new ethers.JsonRpcProvider(SEPOLIA_RPC_URL);
    const contract = new ethers.Contract(address, abiFor(address), provider);
    const owner = String(await contract.owner());
    if (!ethers.isAddress(owner)) return null;
    return owner.toLowerCase();
  } catch {
    return null;
  }
}
