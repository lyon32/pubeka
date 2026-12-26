// Nouveau visuel `/visuels/nouveau` (APPFLOW §9.1, §10) : panneau « Créer un visuel » hors campagne.
import { notFound } from 'next/navigation';
import type { ReactNode } from 'react';
import { NewVisualScreen } from '../../../../../features/generation/screens';
import { loadViewer } from '../../../../../features/shell/viewer';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function NewVisualPage({
  searchParams,
}: {
  searchParams: Promise<{ similaire?: string }>;
}): Promise<ReactNode> {
  const { similaire } = await searchParams;
  const workspace = (await loadViewer())?.workspace ?? null;
  if (workspace === null) notFound();
  return (
    <NewVisualScreen
      workspace={{ id: workspace.id, role: workspace.role, status: workspace.status }}
      {...(similaire !== undefined && UUID.test(similaire) ? { similarToVisualId: similaire } : {})}
    />
  );
}
