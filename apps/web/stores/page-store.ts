// Page choisie dans le menu « Page » (APPFLOW §2.1, LLD §7.4) : seulement l'identifiant, par personne et par espace, sur l'appareil.
// Les Pages elles-mêmes viennent du serveur (TanStack Query). La lecture du stockage est faite APRÈS le premier rendu
// (`skipHydration`) : le serveur et le navigateur rendent la même chose, sans erreur d'hydratation.
//
// Le stockage est écrit à la main, et ne lève JAMAIS : avec `createJSONStorage`, un `localStorage` refusé (navigation privée) ne laisse
// aucun `persist`, et une lecture qui lève ou un JSON abîmé n'annonce jamais la fin de l'hydratation (zustand 5.0.15) : l'écran
// resterait sur « Chargement ». Ici une mémoire inutilisable veut simplement dire « rien de retenu ».
import { create } from 'zustand';
import { persist, type PersistStorage, type StorageValue } from 'zustand/middleware';
import { z } from 'zod';

export interface PageState {
  /** `${userId}:${workspaceId}` → identifiant de la Page choisie. */
  choices: Record<string, string>;
  choose(key: string, pageId: string): void;
}

type Saved = Pick<PageState, 'choices'>;

const SavedSchema = z.object({
  state: z.object({ choices: z.record(z.string(), z.string()) }),
  version: z.number().optional(),
});

const safeStorage: PersistStorage<Saved> = {
  getItem: (name) => {
    try {
      const raw = window.localStorage.getItem(name);
      if (raw === null) return null;
      const saved = SavedSchema.parse(JSON.parse(raw));
      const value: StorageValue<Saved> = { state: saved.state };
      if (saved.version !== undefined) value.version = saved.version;
      return value;
    } catch {
      return null;
    }
  },
  setItem: (name, value) => {
    try {
      window.localStorage.setItem(name, JSON.stringify(value));
    } catch {
      // Quota plein ou stockage refusé : le choix reste valable jusqu'au rechargement.
    }
  },
  removeItem: (name) => {
    try {
      window.localStorage.removeItem(name);
    } catch {
      // idem
    }
  },
};

export const usePageStore = create<PageState>()(
  persist(
    (set) => ({
      choices: {},
      choose: (key, pageId) => {
        set((state) => ({ choices: { ...state.choices, [key]: pageId } }));
      },
    }),
    {
      name: 'pubeka-page',
      storage: safeStorage,
      skipHydration: true,
      partialize: (state) => ({ choices: state.choices }),
    },
  ),
);
