'use client';

import { Badge } from '@/components/ui/Badge';
import { contractVersionLabel, resolveContractAddress } from '@/lib/contract';

/**
 * Badge pequeño con la versión del contrato de un agente: 'v6', 'v7', o
 * los primeros caracteres de la address si es otro contrato. Va en primer
 * lugar junto al nombre/id del agente (página de agentes, arena, ranking).
 * Sin contrato determinable no se muestra nada.
 */
export function ContractBadge({
  address,
  id,
  className = '',
}: {
  address?: string | null;
  id?: string;
  className?: string;
}) {
  const label = contractVersionLabel(
    resolveContractAddress({ id, contract_address: address ?? null }),
  );
  if (!label) return null;
  return (
    <Badge tone="waiting" className={className}>
      {label}
    </Badge>
  );
}
