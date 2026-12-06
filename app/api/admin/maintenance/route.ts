import { NextResponse } from 'next/server';
import { authPayloadFromRequest, verifyAuthPayload } from '@/lib/auth';
import { contractOwnerAddress, isMaintenanceMode, isMcpMaintenanceMode, MAINTENANCE_MESSAGE, MCP_MAINTENANCE_MESSAGE, setMaintenanceMode, setMcpMaintenanceMode } from '@/lib/maintenance';

// GET /api/admin/maintenance → { maintenance: boolean, mcpMaintenance: boolean }.
// Lectura pública: el banner de la UI, la página de agentes y la arena
// la consultan para desactivar la creación de agentes/partidas/depósitos.
// Sin tabla (migración pendiente) o sin lectura: false (por defecto OFF).
export async function GET() {
  return NextResponse.json({
    maintenance: await isMaintenanceMode(),
    mcpMaintenance: await isMcpMaintenanceMode(),
  });
}

// POST /api/admin/maintenance { enabled, auth } — enciende/apaga el modo
// actualización programada. Con { scope: 'mcp', enabled, auth } enciende/
// apaga solo el mantenimiento MCP (pausa crear agente MCP, depositar y
// encolar por MCP; el prompt y los botones siguen disponibles). SOLO el
// dueño on-chain del contrato actual (v7): firma EIP-191
// `admin-maintenance` con agentId 'admin', y el servidor la contrasta con
// owner() leído en cadena (fail-closed si el RPC no responde). Sin la tabla
// app_settings (migración pendiente), 503 con el mensaje para aplicarla.
// El interruptor también se puede accionar desde la VM con
// scripts/toggle-maintenance.mjs (global) o scripts/toggle-mcp-maintenance.mjs (MCP).
export async function POST(req: Request) {
  let body: Record<string, unknown> = {};
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Cuerpo JSON inválido.' }, { status: 400 });
  }
  const enabled = body.enabled === true;
  const scope = body.scope === 'mcp' ? 'mcp' : 'app';
  const payload = authPayloadFromRequest(req, body);
  if (!payload) {
    return NextResponse.json(
      { error: 'Falta la firma del dueño (auth). Solo el dueño del contrato puede cambiar el modo.', code: 'AUTH_REQUIRED' },
      { status: 401 },
    );
  }
  const recovered = verifyAuthPayload(payload, 'admin-maintenance', 'admin');
  if (!recovered) {
    return NextResponse.json(
      { error: 'Firma inválida o expirada. Vuelve a firmar con la wallet del dueño.', code: 'AUTH_REQUIRED' },
      { status: 401 },
    );
  }
  const owner = await contractOwnerAddress();
  if (owner === null) {
    return NextResponse.json(
      { error: 'No se pudo verificar el dueño en cadena (la red Sepolia no respondió). Inténtalo de nuevo.', code: 'CHAIN_UNVERIFIED' },
      { status: 503 },
    );
  }
  if (owner !== recovered.toLowerCase()) {
    return NextResponse.json(
      { error: 'Solo el dueño del contrato puede cambiar el modo de actualización.', code: 'AUTH_FORBIDDEN' },
      { status: 403 },
    );
  }
  const saved = scope === 'mcp' ? await setMcpMaintenanceMode(enabled) : await setMaintenanceMode(enabled);
  if (!saved.ok) {
    return NextResponse.json({ error: saved.error }, { status: 503 });
  }
  if (scope === 'mcp') {
    return NextResponse.json({ ok: true, mcpMaintenance: enabled, message: enabled ? MCP_MAINTENANCE_MESSAGE : undefined });
  }
  return NextResponse.json({ ok: true, maintenance: enabled, message: enabled ? MAINTENANCE_MESSAGE : undefined });
}
