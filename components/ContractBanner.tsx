'use client';

import { CONTRACT_ADDRESS, CONTRACT_DEPLOYED } from '@/lib/constants';
import { useLang } from '@/lib/i18n';
import { Notice } from '@/components/ui/Notice';

/** Aviso honesto cuando el contrato aún no está desplegado. */
export default function ContractBanner() {
  const { t } = useLang();
  if (CONTRACT_DEPLOYED) {
    return (
      <Notice kind="info">
        {t('contract.onSepolia')}{' '}
        <code className="break-all font-mono text-xs">{CONTRACT_ADDRESS}</code>
      </Notice>
    );
  }
  return (
    <Notice kind="error">
      {t('contract.notDeployed')}{' '}
      <code className="text-xs">NEXT_PUBLIC_SUMAGENT_CONTRACT</code>.
    </Notice>
  );
}
