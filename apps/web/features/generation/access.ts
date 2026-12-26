// Droit d'écriture sur les visuels : fichier sans 'use client', lisible par les pages serveur comme par les écrans.
export interface VisualWorkspace {
  id: string;
  role: 'owner' | 'editor' | 'viewer';
  status: 'active' | 'grace' | 'locked' | 'read_only' | 'suspended';
}

/** Création et modification : propriétaire ou éditeur, espace actif ou en délai de grâce. */
export const canWriteVisuals = (w: VisualWorkspace): boolean =>
  w.role !== 'viewer' && (w.status === 'active' || w.status === 'grace');
