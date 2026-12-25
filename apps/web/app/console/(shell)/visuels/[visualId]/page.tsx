// Détail d'un visuel `/visuels/{visualId}` (APPFLOW §9.4, §10).
import { notFound } from 'next/navigation';
import type { ReactNode } from 'react';
import { canWriteVisuals } from '../../../../../features/generation/screens';
import { VisualDetail } from '../../../../../features/generation/visual-detail';
import { loadViewer } from '../../../../../features/shell/viewer';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function VisualPage({
  params,
}: {
  params: Promise<{ visualId: string }>;
}): Promise<ReactNode> {
  const { visualId } = await params;
  const workspace = (await loadViewer())?.workspace ?? null;
  if (workspace === null || !UUID.test(visualId)) notFound();
  const w = { id: workspace.id, role: workspace.role, status: workspace.status };
  return <VisualDetail workspaceId={w.id} visualId={visualId} canWrite={canWriteVisuals(w)} />;
}
