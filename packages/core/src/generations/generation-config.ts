// Constantes et configuration d'un modèle pour une génération (S21).
import { z } from 'zod';

/** Abandon : aucun résultat après ce délai, crédits rendus (décision 4 : constante, pas de réglage `app_settings`). */
export const ABANDON_MINUTES = { image: 30, video: 60 } as const;

/** EC-CRED-07 : essais de copie d'un fichier avant d'abandonner la tentative. */
/** Une tentative envoyée est lue chez le fournisseur au bout de 60 s (position dans la file, webhook perdu). */
export const SENT_READ_AFTER_S = 60;

export const MAX_COLLECT_TRIES = 3;

/** TR-DON-02 : les fichiers générés sont gardés 7 jours. */
export const FILES_RETENTION_DAYS = 7;

/**
 * Solde bas chez un fournisseur. 🔶 Aucun document ne fixe le seuil (TRD TR-MED-08, ARCHITECTURE §8 disent seulement « solde bas ») :
 * valeur provisoire, à décider par la personne et à régler en S31.
 */
export const LOW_BALANCE_USD = 5;
/** Un solde lu il y a plus longtemps est « inconnu », donc jamais « bas » (la tâche horaire le renouvelle). */
export const BALANCE_MAX_AGE_MS = 6 * 3_600_000;

/** Limites de taille lues en flux (compartiment `visuals` : 50 Mo au plus). 🔶 valeurs à confirmer. */
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
export const MAX_VIDEO_BYTES = 50 * 1024 * 1024;

export const VIDEO_CAPABILITIES = [
  'c5_image_to_video',
  'c6_text_to_video',
  'c7_reference_to_video',
];

/** Images générées d'après un texte ou des références : le Designer décide la mise en page, le code pose texte et produit (S22). */
export function isDesignedCapability(capability: string): boolean {
  return capability === 'c1_text_to_image' || capability === 'c2_reference_to_image';
}

export function isVideoCapability(capability: string): boolean {
  return VIDEO_CAPABILITIES.includes(capability);
}

/**
 * Forme de `model_quality_levels.provider_params` (aucune graine n'existe encore dans le dépôt). Chaque champ de `body` part
 * tel quel chez le fournisseur ; les champs nommés ici sont ajoutés par Pubeka. Une configuration invalide rend le modèle
 * indisponible : on n'envoie jamais un corps approximatif.
 *
 * Exemple : `{ "promptField": "prompt", "referenceField": "image_urls", "imagesPerRequest": 1,
 *             "body": { "aspect_ratio": "4:5", "output_format": "png" } }`
 */
export const providerParamsSchema = z
  .strictObject({
    /** Nom du champ qui reçoit le texte de la demande. */
    promptField: z.string().min(1).max(60),
    /** Nom du champ qui reçoit les adresses signées des images de référence (liste). Absent : le modèle n'en prend pas. */
    referenceField: z.string().min(1).max(60).optional(),
    /** Nom du champ « nombre d'images » : absent si le modèle ne livre qu'une image par requête. */
    imageCountField: z.string().min(1).max(60).optional(),
    /** S22 : nom du champ du prompt négatif (ce que la scène ne doit pas contenir). Absent : le modèle n'en a pas. */
    negativePromptField: z.string().min(1).max(60).optional(),
    /** Nom du champ de durée en secondes (vidéo). */
    durationField: z.string().min(1).max(60).optional(),
    /** Images livrées par requête (1 à 6) : un modèle à 1 image fait une tentative par visuel. */
    imagesPerRequest: z.number().int().min(1).max(6).default(1),
    /** Champs fixes envoyés tels quels. */
    body: z.record(z.string().min(1).max(60), z.unknown()).default({}),
  })
  .superRefine((p, ctx) => {
    const own = [
      p.promptField,
      p.referenceField,
      p.imageCountField,
      p.durationField,
      p.negativePromptField,
    ].filter((f): f is string => f !== undefined);
    if (new Set(own).size !== own.length) {
      ctx.addIssue({ code: 'custom', message: 'noms de champs en double' });
    }
    for (const field of own) {
      if (field in p.body)
        ctx.addIssue({ code: 'custom', message: `champ ${field} aussi dans body` });
    }
    if (p.imagesPerRequest > 1 && p.imageCountField === undefined) {
      ctx.addIssue({ code: 'custom', message: 'imagesPerRequest > 1 demande imageCountField' });
    }
  });

export type ProviderParams = z.infer<typeof providerParamsSchema>;

/** `null` si la configuration est invalide. */
export function parseProviderParams(raw: unknown): ProviderParams | null {
  const parsed = providerParamsSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}
