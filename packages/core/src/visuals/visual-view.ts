// La vue d'un visuel (openapi `Visual`) : UNE seule fonction pour la génération, la liste et le détail. Jamais un chemin de stockage
// (scène, rendu, détourage, logo) ni la clé interne `cutout` : seulement des adresses signées de 15 minutes. Un visuel réservé par le
// ménage, supprimé ou échu est vu comme `expired` : plus aucune adresse.
import type { AttemptRow } from '@pubeka/db';
import type { GenerationStorage } from '../generations/ports';
import { publicFormats } from './visual-paths';
import { readLayers, readVisualSpec } from './visual-spec';

export const SIGNED_URL_TTL_S = 15 * 60;

/** Un visuel tel que la base le donne, déjà mis en forme (voir `VisualRow` des générations et `fromDbRow`). */
export interface VisualSource {
  id: string;
  kind: 'image' | 'video';
  scenePath: string | null;
  chosen: boolean;
  usedInCampaign: boolean;
  filesExpireAt: string | null;
  filesDeleted: boolean;
  purgeClaimed: boolean;
  slot: number | null;
  createdAt: string;
  /** Donnée lue en base : validée ici, jamais prise telle quelle. */
  spec: unknown;
  layers: unknown;
  renderPaths: Record<string, string>;
}

export interface PublicVisual {
  id: string;
  kind: 'image' | 'video';
  status: 'ready' | 'expired';
  formats: Record<string, string>;
  chosen: boolean;
  used_in_campaign: boolean;
  files_expire_at: string | null;
  created_at: string;
  concept?: string;
  model_id: string | null;
  spec_version: 0 | 1;
  rev: number | null;
  layers: ({ role: string; text: string; color?: string } | { role: 'logo' })[];
  overflow: {
    role: string;
    reason: 'too_long' | 'missing_glyph';
    min_font_px: number;
    chars?: string[];
  }[];
  /** Détail seulement : mêmes fichiers, adresses qui forcent le téléchargement. */
  download_urls?: Record<string, string>;
}

/**
 * LA règle de fin des fichiers d'un visuel (migration 0029) : supprimé ou réservé par le ménage = fini depuis toujours (`gone`,
 * même utilisé) ; sinon un visuel UTILISÉ par une campagne n'a pas d'échéance (le ménage ne le prend jamais) ; sinon son échéance.
 */
export function visualFilesEnd(v: {
  filesDeleted: boolean;
  purgeClaimed: boolean;
  usedInCampaign: boolean;
  filesExpireAt: string | null;
}): Date | null {
  if (v.filesDeleted || v.purgeClaimed) return new Date(0);
  if (v.usedInCampaign || v.filesExpireAt === null) return null;
  return new Date(v.filesExpireAt);
}

/** Un visuel est expiré s'il est supprimé, réservé par le ménage ou échu (même règle que les modifications : `gone`). */
export function isExpired(
  v: Pick<
    VisualSource,
    'filesDeleted' | 'purgeClaimed' | 'usedInCampaign' | 'filesExpireAt' | 'scenePath'
  >,
  now: Date,
): boolean {
  const end = visualFilesEnd(v);
  return v.scenePath === null || (end !== null && end <= now);
}

function downloadName(id: string, key: string, path: string): string {
  const ext = path.split('.').at(-1) ?? 'png';
  return `pubeka-${id.slice(0, 8)}-${key.replace(':', 'x')}.${ext}`;
}

export async function presentVisual(
  storage: Pick<GenerationStorage, 'signVisual'>,
  v: VisualSource,
  now: Date,
  options: { download?: boolean } = {},
): Promise<PublicVisual> {
  const expired = isExpired(v, now);
  const files: [string, string][] = [];
  if (!expired && v.scenePath !== null) {
    files.push(['scene', v.scenePath], ...publicFormats(v.renderPaths));
  }
  const formats: Record<string, string> = {};
  const downloads: Record<string, string> = {};
  for (const [key, path] of files) {
    formats[key] = await storage.signVisual(path, SIGNED_URL_TTL_S);
    if (options.download === true) {
      downloads[key] = await storage.signVisual(
        path,
        SIGNED_URL_TTL_S,
        downloadName(v.id, key, path),
      );
    }
  }

  // Un `spec` illisible ne doit pas casser toute une liste : le visuel reste affichable, sans calques.
  let spec: ReturnType<typeof readVisualSpec> = { version: 0 };
  let layers: PublicVisual['layers'] = [];
  try {
    spec = readVisualSpec(v.spec);
    if (spec.version === 1) {
      layers = readLayers(v.layers).map((l) =>
        l.role === 'logo'
          ? { role: 'logo' as const }
          : { role: l.role, text: l.text, ...(l.color === undefined ? {} : { color: l.color }) },
      );
    }
  } catch {
    spec = { version: 0 };
    layers = [];
  }

  return {
    id: v.id,
    kind: v.kind,
    status: expired ? 'expired' : 'ready',
    formats,
    chosen: v.chosen,
    used_in_campaign: v.usedInCampaign,
    // Un visuel utilisé n'a pas de date de suppression : l'écran n'en affiche aucune.
    files_expire_at: v.usedInCampaign ? null : v.filesExpireAt,
    created_at: v.createdAt,
    ...(spec.version === 1 ? { concept: spec.concept } : {}),
    model_id: spec.version === 1 ? spec.scene.model_id : null,
    spec_version: spec.version,
    rev: spec.version === 1 ? spec.rev : null,
    layers,
    overflow:
      spec.version === 1
        ? spec.overflow.map((o) => ({
            role: o.role,
            reason: o.reason,
            min_font_px: o.minFontPx,
            ...(o.chars === undefined ? {} : { chars: o.chars }),
          }))
        : [],
    ...(options.download === true ? { download_urls: downloads } : {}),
  };
}

// ---------------------------------------------------------------------------------------------------------------- créneaux

export type SlotState = 'waiting' | 'running' | 'ready' | 'failed' | 'refused' | 'expired';
export interface GenerationSlot {
  slot: number;
  state: SlotState;
  visual_id: string | null;
}

const TERMINAL = ['completed', 'partial', 'failed', 'nsfw', 'canceled'];
const RUNNING: readonly string[] = ['sending', 'sent', 'ambiguous'];

/**
 * Un créneau par visuel demandé (`count`). Un envoi peut en couvrir plusieurs (`expectedCount`) : chacun garde sa ligne.
 * `failed` : crédit rendu. `refused` : contenu refusé (jamais le texte du fournisseur). Après la bascule, seules les tentatives du
 * nouveau modèle comptent (les anciennes sont `superseded`). Envoyé mais encore dans la file du fournisseur (`queued`) : `waiting`. Une génération terminée ou annulée n'attend plus rien.
 */
export function generationSlots(
  job: { status: string; count: number },
  attempts: readonly AttemptRow[],
  visuals: readonly { id: string; slot: number | null; expired: boolean }[],
): GenerationSlot[] {
  const live = attempts
    .filter((a) => a.state !== 'superseded')
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const done = TERMINAL.includes(job.status);
  const out: GenerationSlot[] = [];
  for (let slot = 0; slot < job.count; slot += 1) {
    const visual = visuals.find((v) => v.slot === slot);
    if (visual !== undefined) {
      out.push({ slot, state: visual.expired ? 'expired' : 'ready', visual_id: visual.id });
      continue;
    }
    const a = live.find((x) => x.slot <= slot && slot < x.slot + x.expectedCount);
    let state: SlotState;
    if (a?.state === 'done' || a?.outcome === 'nsfw')
      state = a.outcome === 'nsfw' ? 'refused' : 'failed';
    else if (a?.state === 'rejected' || a?.state === 'canceled' || done) state = 'failed';
    else if (a?.state === 'result_received') state = 'running';
    else if (a !== undefined && job.status !== 'queued' && RUNNING.includes(a.state))
      state = 'running';
    else state = 'waiting';
    out.push({ slot, state, visual_id: null });
  }
  return out;
}
