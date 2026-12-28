// Page « Paiement en cours de vérification » `/abonnement/verification?payment=<id>` (S25) : adresse de retour de SasPay. L'adresse ne prouve
// rien ; l'écran lit l'état du paiement auprès de l'API.
import { notFound } from 'next/navigation';
import type { ReactNode } from 'react';
import { parsePaymentId } from '../../../../../features/billing/payment-model';
import { PaymentCheck } from '../../../../../features/billing/payment-check';
import { loadViewer } from '../../../../../features/shell/viewer';

export default async function PaymentCheckRoute({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<ReactNode> {
  const [viewer, params] = await Promise.all([loadViewer(), searchParams]);
  const workspace = viewer?.workspace ?? null;
  if (workspace === null) notFound();
  const raw = params.payment;
  return (
    <PaymentCheck
      workspaceId={workspace.id}
      role={workspace.role}
      paymentId={parsePaymentId(typeof raw === 'string' ? raw : null)}
    />
  );
}
