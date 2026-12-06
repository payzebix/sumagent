import { NextResponse } from 'next/server';
import { onChainFreeBalance } from '@/lib/queue-server';

// GET /api/agent-balance?agentId=… → saldo libre ON-CHAIN del agente.
// Lo usa el panel de cola para mostrar el saldo actual del agente (y
// cuánto falta para la sesión elegida) sin confiar en la BD ni en el
// cliente. 404 si el agente no existe en cadena.
export async function GET(req: Request) {
  const agentId = new URL(req.url).searchParams.get('agentId') || '';
  if (!agentId) return NextResponse.json({ error: 'Falta agentId.' }, { status: 400 });
  const chain = await onChainFreeBalance(agentId);
  if (chain.onChainId === null) {
    return NextResponse.json({ error: 'Este agente no existe en cadena.', code: 'NOT_ON_CHAIN' }, { status: 404 });
  }
  if (chain.freeEth === null) {
    return NextResponse.json({ error: 'No se pudo leer el saldo en cadena.', code: 'CHAIN_UNAVAILABLE' }, { status: 503 });
  }
  return NextResponse.json({ agentId, onChainId: chain.onChainId, freeEth: chain.freeEth });
}
