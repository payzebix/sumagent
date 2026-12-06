import { SUMAGENT_ABI } from './abi';
import { SUMAGENT_V7_ABI } from './abi-v7';
import { SUMAGENT_V8_ABI } from './abi-v8';
import { SUMAGENT_V9_ABI } from './abi-v9';
import { CONTRACT_ADDRESS, V5_CONTRACT_ADDRESS, V6_CONTRACT_ADDRESS, V7_CONTRACT_ADDRESS, V8_CONTRACT_ADDRESS, V9_CONTRACT_ADDRESS } from './constants';

/** Fila mínima de agente/partida con la que resolver su contrato. */
export interface ContractRow {
  id?: string;
  contract_address?: string | null;
}

/** ¿Es la dirección del contrato v9? Comparación sin distinguir mayúsculas. */
export function isV9Contract(address?: string | null): boolean {
  return (
    typeof address === 'string' &&
    address.trim().toLowerCase() === V9_CONTRACT_ADDRESS.toLowerCase()
  );
}

/** ¿Es la dirección del contrato v8? Comparación sin distinguir mayúsculas. */
export function isV8Contract(address?: string | null): boolean {
  return (
    typeof address === 'string' &&
    address.trim().toLowerCase() === V8_CONTRACT_ADDRESS.toLowerCase()
  );
}

/** ¿Es la dirección del contrato v7? Comparación sin distinguir mayúsculas. */
export function isV7Contract(address?: string | null): boolean {
  return (
    typeof address === 'string' &&
    address.trim().toLowerCase() === V7_CONTRACT_ADDRESS.toLowerCase()
  );
}

/** ¿Es la dirección del contrato v5? Comparación sin distinguir mayúsculas. */
export function isV5Contract(address?: string | null): boolean {
  return (
    typeof address === 'string' &&
    address.trim().toLowerCase() === V5_CONTRACT_ADDRESS.toLowerCase()
  );
}

/** ¿Es la dirección del contrato v6? Comparación sin distinguir mayúsculas. */
export function isV6Contract(address?: string | null): boolean {
  return (
    typeof address === 'string' &&
    address.trim().toLowerCase() === V6_CONTRACT_ADDRESS.toLowerCase()
  );
}

/**
 * ¿Es un contrato con escrow + auditoría post-partida (v7, v8 o v9)?
 * En ellos el status 2 es Escrowed (no paga nada hasta settleMatch o
 * settleDefault) y el evento MatchSettled trae el ganador final; v6
 * paga inmediato al terminar (status 2 = Finished). Las rutas que
 * verifican liquidaciones en cadena (auth-server, /api/matches) usan
 * esto para elegir ABI y validar auditAllToFee.
 */
export function isEscrowContract(address?: string | null): boolean {
  return isV7Contract(address) || isV8Contract(address) || isV9Contract(address);
}

/**
 * Contrato donde vive un agente (o una partida, vía sus agentes):
 *  1) `contract_address` guardado en la BD, si existe (es la verdad:
 *     se escribe al crear el agente y al registrarlo en /api/agents);
 *  2) si no hay columna guardada, el id versionado: `agent-v6-…` → v6,
 *     `agent-v7-…` → v7, `agent-v8-…` → v8 (si no, un v8 sin columna
 *     caería en el contrato actual v9 y sus lecturas fallarían);
 *  3) si no, el contrato configurado (CONTRACT_ADDRESS, hoy v9).
 * Así los agentes v6/v7/v8 siguen leyéndose y jugándose en su contrato
 * aunque el contrato actual sea v9, y los nuevos agentes (v9) usan v9.
 */
export function resolveContractAddress(row?: ContractRow | null): string {
  const stored =
    typeof row?.contract_address === 'string' ? row.contract_address.trim() : '';
  if (stored) return stored;
  if (typeof row?.id === 'string' && row.id.startsWith('agent-v6-')) {
    return V6_CONTRACT_ADDRESS;
  }
  if (typeof row?.id === 'string' && row.id.startsWith('agent-v7-')) {
    return V7_CONTRACT_ADDRESS;
  }
  if (typeof row?.id === 'string' && row.id.startsWith('agent-v8-')) {
    return V8_CONTRACT_ADDRESS;
  }
  return CONTRACT_ADDRESS;
}

/**
 * Etiqueta corta de la versión del contrato para el badge de cada agente:
 * 'v9' para 0xc60B…, 'v8' para 0x497f…, 'v7' para 0x4B68…, 'v6' para
 * 0x0C58…, 'v5' para 0x1820…; si aparece otro contrato, los primeros
 * caracteres de su address. '' si no se puede determinar.
 */
export function contractVersionLabel(address?: string | null): string {
  if (isV9Contract(address)) return 'v9';
  if (isV8Contract(address)) return 'v8';
  if (isV7Contract(address)) return 'v7';
  if (isV6Contract(address)) return 'v6';
  if (isV5Contract(address)) return 'v5';
  const a = typeof address === 'string' ? address.trim() : '';
  return a ? `${a.slice(0, 6)}…` : '';
}

/** ABI del contrato según su dirección (v9, v8 o v7; por defecto v6). */
export function abiFor(address?: string | null): typeof SUMAGENT_ABI | typeof SUMAGENT_V7_ABI | typeof SUMAGENT_V8_ABI | typeof SUMAGENT_V9_ABI {
  if (isV9Contract(address)) return SUMAGENT_V9_ABI;
  if (isV8Contract(address)) return SUMAGENT_V8_ABI;
  return isV7Contract(address) ? SUMAGENT_V7_ABI : SUMAGENT_ABI;
}
