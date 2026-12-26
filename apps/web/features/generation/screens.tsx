'use client';
// Écrans de la création : « nouveau » (panneau) et « attente » (suivi d'une génération). Le rôle et l'état de l'espace
// décident de ce qu'on peut faire ; le serveur le revérifie toujours.
import { useRouter } from 'next/navigation';
import type { ReactNode } from 'react';
import { canWriteVisuals, type VisualWorkspace } from './access';
import { CreateVisualPanel } from './create-panel';
import { GenerationView } from './generation-view';

export function NewVisualScreen({
  workspace,
  similarToVisualId,
}: {
  workspace: VisualWorkspace;
  similarToVisualId?: string;
}): ReactNode {
  const router = useRouter();
  return (
    <div className="mx-auto w-full max-w-[1040px]">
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
  compareWith,
}: {
  workspace: VisualWorkspace;
  generationId: string;
  compareWith?: string;
}): ReactNode {
  return (
    <div className="mx-auto w-full max-w-[960px]">
      <GenerationView
        workspaceId={workspace.id}
        generationId={generationId}
        canWrite={canWriteVisuals(workspace)}
        {...(compareWith === undefined ? {} : { compareWith })}
      />
    </div>
  );
}
