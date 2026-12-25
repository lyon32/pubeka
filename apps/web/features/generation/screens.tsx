'use client';
// Écrans de la création : « nouveau » (panneau) et « attente » (suivi d'une génération). Le rôle et l'état de l'espace
// décident de ce qu'on peut faire ; le serveur le revérifie toujours.
import { useRouter } from 'next/navigation';
import type { ReactNode } from 'react';
import { CreateVisualPanel } from './create-panel';
import { GenerationView } from './generation-view';

export interface VisualWorkspace {
  id: string;
  role: 'owner' | 'editor' | 'viewer';
  status: 'active' | 'grace' | 'locked' | 'read_only' | 'suspended';
}

/** Création et modification : propriétaire ou éditeur, espace actif ou en délai de grâce. */
export const canWriteVisuals = (w: VisualWorkspace): boolean =>
  w.role !== 'viewer' && (w.status === 'active' || w.status === 'grace');

export function NewVisualScreen({
  workspace,
  similarToVisualId,
}: {
  workspace: VisualWorkspace;
  similarToVisualId?: string;
}): ReactNode {
  const router = useRouter();
  return (
    <div className="mx-auto w-full max-w-[640px]">
      <CreateVisualPanel
        workspaceId={workspace.id}
        canWrite={canWriteVisuals(workspace)}
        {...(similarToVisualId === undefined ? {} : { similarToVisualId })}
        onDone={(id) => {
          router.push(`/visuels/attente/${id}`);
        }}
      />
    </div>
  );
}

export function WaitingScreen({
  workspace,
  generationId,
}: {
  workspace: VisualWorkspace;
  generationId: string;
}): ReactNode {
  return (
    <div className="mx-auto w-full max-w-[960px]">
      <GenerationView
        workspaceId={workspace.id}
        generationId={generationId}
        canWrite={canWriteVisuals(workspace)}
      />
    </div>
  );
}
