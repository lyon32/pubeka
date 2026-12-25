// Atelier visuels `/visuels` (APPFLOW §10) : grille, filtres, état vide.
import { notFound } from 'next/navigation';
import type { ReactNode } from 'react';
import { canWriteVisuals } from '../../../../features/generation/screens';
import { VisualsWorkshop } from '../../../../features/generation/visuals-workshop';
import { loadViewer } from '../../../../features/shell/viewer';

export default async function VisualsPage(): Promise<ReactNode> {
  const workspace = (await loadViewer())?.workspace ?? null;
  if (workspace === null) notFound();
  const w = { id: workspace.id, role: workspace.role, status: workspace.status };
  return <VisualsWorkshop workspaceId={w.id} canWrite={canWriteVisuals(w)} />;
}
