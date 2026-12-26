// Attente et résultat `/visuels/attente/{generationId}` (APPFLOW §9.2-9.3) : adressable, un rechargement retrouve l'état.
import { notFound } from 'next/navigation';
import type { ReactNode } from 'react';
import { WaitingScreen } from '../../../../../../features/generation/screens';
import { loadViewer } from '../../../../../../features/shell/viewer';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function WaitingPage({
  params,
  searchParams,
}: {
  params: Promise<{ generationId: string }>;
  searchParams: Promise<{ de?: string }>;
}): Promise<ReactNode> {
  const { generationId } = await params;
  const { de } = await searchParams;
  const workspace = (await loadViewer())?.workspace ?? null;
  if (workspace === null || !UUID.test(generationId)) notFound();
  return (
    <WaitingScreen
      workspace={{ id: workspace.id, role: workspace.role, status: workspace.status }}
      generationId={generationId}
      {...(de !== undefined && UUID.test(de) ? { compareWith: de } : {})}
    />
  );
}
