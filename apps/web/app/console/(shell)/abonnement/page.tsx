// Page « Abonnement » `/abonnement` (S24) : formule, crédits, limites, formules et mouvements de crédits de l'espace actif.
import { notFound } from 'next/navigation';
import type { ReactNode } from 'react';
import { BillingPage } from '../../../../features/billing/billing-page';
import { loadViewer } from '../../../../features/shell/viewer';

export default async function BillingRoute(): Promise<ReactNode> {
  const viewer = await loadViewer();
  const workspace = viewer?.workspace ?? null;
  if (workspace === null) notFound();
  return (
    <BillingPage
      workspaceId={workspace.id}
      role={workspace.role}
      workspaceStatus={workspace.status}
      serverNow={new Date().toISOString()}
    />
  );
}
