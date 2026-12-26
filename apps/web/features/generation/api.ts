'use client';
// Appels du panneau « Créer un visuel », de l'attente et de l'atelier (API_SPEC médias). Réponses validées par Zod ;
// l'état de la génération reste dans TanStack Query (LLD §7), jamais copié dans un état local.
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { z } from 'zod';
import { apiFetch } from '../../lib/api';
import { pollDelay, URL_REFRESH_MS } from './model';

export const LevelSchema = z.enum(['standard', 'high']);
export const FORMATS = ['4:5', '9:16', '1:1', '1.91:1'] as const;
export const FormatSchema = z.enum(FORMATS);

export const MediaModelSchema = z.object({
  id: z.string(),
  display_name: z.string(),
  provider: z.string(),
  capabilities: z.array(z.string()),
  recommended: z.boolean().optional(),
  card: z
    .object({
      for: z.string().optional(),
      pros: z.array(z.string()).optional(),
      cons: z.array(z.string()).optional(),
    })
    .optional(),
  max_references: z.number().optional(),
  status: z.enum(['active', 'unavailable']).optional(),
  levels: z.array(
    z.object({
      level: LevelSchema,
      credits: z.number(),
      est_seconds: z.number().optional(),
    }),
  ),
});
export type MediaModel = z.infer<typeof MediaModelSchema>;

export const TEXT_ROLES = ['headline', 'price', 'cta_label', 'contact', 'promo'] as const;

export const VisualSchema = z.object({
  id: z.string(),
  kind: z.enum(['image', 'video']),
  status: z.enum(['ready', 'expired']),
  formats: z.record(z.string(), z.string()).default({}),
  chosen: z.boolean(),
  used_in_campaign: z.boolean(),
  files_expire_at: z.string().nullable(),
  created_at: z.string(),
  concept: z.string().optional(),
  model_id: z.string().nullable(),
  spec_version: z.union([z.literal(0), z.literal(1)]),
  rev: z.number().nullable(),
  layers: z.array(
    z.object({ role: z.string(), text: z.string().optional(), color: z.string().optional() }),
  ),
  overflow: z.array(
    z.object({
      role: z.string(),
      reason: z.enum(['too_long', 'missing_glyph']),
      min_font_px: z.number(),
      chars: z.array(z.string()).optional(),
    }),
  ),
  download_urls: z.record(z.string(), z.string()).optional(),
});
export type Visual = z.infer<typeof VisualSchema>;

export const SLOT_STATES = ['waiting', 'running', 'ready', 'failed', 'refused', 'expired'] as const;
export const GENERATION_STATUSES = [
  'queued',
  'running',
  'completed',
  'partial',
  'failed',
  'nsfw',
  'canceled',
] as const;
export type GenerationStatus = (typeof GENERATION_STATUSES)[number];

export const GenerationSchema = z.object({
  id: z.string(),
  status: z.enum(GENERATION_STATUSES),
  model_id: z.string(),
  credits_reserved: z.number(),
  credits_refunded: z.number().optional(),
  error_code: z.string().nullable().optional(),
  queue_position: z.number().nullable().optional(),
  eta_seconds: z.number().nullable().optional(),
  fallback_offer: z
    .object({ model_id: z.string(), display_name: z.string(), credits: z.number() })
    .nullable()
    .optional(),
  count: z.number(),
  slots: z.array(
    z.object({
      slot: z.number(),
      state: z.enum(SLOT_STATES),
      visual_id: z.string().nullable(),
    }),
  ),
  visuals: z.array(VisualSchema).optional(),
});
export type Generation = z.infer<typeof GenerationSchema>;

export const FINAL_FOR_UI: readonly GenerationStatus[] = [
  'completed',
  'partial',
  'failed',
  'nsfw',
  'canceled',
];
export const isFinal = (status: GenerationStatus): boolean => FINAL_FOR_UI.includes(status);

export interface GenerationBody {
  capability: 'c1_text_to_image' | 'c2_reference_to_image';
  model_id: string;
  level: 'standard' | 'high';
  count: number;
  format: '4:5';
  campaign_id?: string;
  product_image_path?: string;
  reference_paths?: string[];
  similar_to_visual_id?: string;
  answers?: { question_id: string; answer: string }[];
  copy?: Partial<Record<(typeof TEXT_ROLES)[number], string>>;
}

const base = (workspaceId: string): string => `/workspaces/${workspaceId}`;
export const generationKey = (ws: string, id: string) => ['generation', ws, id] as const;
export const balanceKey = (ws: string) => ['credit-balance', ws] as const;

export function useMediaModels(useCase: 'product' | 'text' | 'edit') {
  return useQuery({
    queryKey: ['media-models', useCase],
    queryFn: () =>
      apiFetch(`/media-models?use_case=${useCase}`, z.object({ data: z.array(MediaModelSchema) })),
    select: (r) => r.data.filter((m) => m.status !== 'unavailable'),
  });
}

export function useBalance(workspaceId: string) {
  return useQuery({
    queryKey: balanceKey(workspaceId),
    queryFn: () =>
      apiFetch(`${base(workspaceId)}/credits/balance`, z.object({ credits: z.number() })),
    select: (r) => r.credits,
  });
}

export function useCreateGeneration(workspaceId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (vars: { body: GenerationBody; key: string }) =>
      apiFetch(`${base(workspaceId)}/generations`, GenerationSchema, {
        method: 'POST',
        body: vars.body,
        headers: { 'idempotency-key': vars.key },
      }),
    onSuccess: (generation) => {
      client.setQueryData(generationKey(workspaceId, generation.id), generation);
      void client.invalidateQueries({ queryKey: balanceKey(workspaceId) });
    },
  });
}

/** Interrogation : 2 s, puis 5 s après une minute ; arrêt en état final ; l'onglet caché ne interroge pas (défaut TanStack). */
export function useGeneration(workspaceId: string, generationId: string) {
  const [startedAt] = useState(() => Date.now());
  return useQuery({
    queryKey: generationKey(workspaceId, generationId),
    queryFn: () => apiFetch(`${base(workspaceId)}/generations/${generationId}`, GenerationSchema),
    refetchInterval: (query) => pollDelay(query.state.data?.status, Date.now() - startedAt),
    refetchIntervalInBackground: false,
  });
}

export function useCancelGeneration(workspaceId: string, generationId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: () =>
      apiFetch(`${base(workspaceId)}/generations/${generationId}/cancel`, GenerationSchema, {
        method: 'POST',
      }),
    onSuccess: (generation) => {
      client.setQueryData(generationKey(workspaceId, generationId), generation);
      void client.invalidateQueries({ queryKey: balanceKey(workspaceId) });
    },
  });
}

export function useAcceptFallback(workspaceId: string, generationId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (key: string) =>
      apiFetch(`${base(workspaceId)}/generations/${generationId}/fallback`, GenerationSchema, {
        method: 'POST',
        headers: { 'idempotency-key': key },
      }),
    onSuccess: (generation) => {
      client.setQueryData(generationKey(workspaceId, generationId), generation);
      void client.invalidateQueries({ queryKey: balanceKey(workspaceId) });
    },
  });
}

export function useChooseVisual(workspaceId: string, generationId?: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (vars: { visualId: string; chosen: boolean }) =>
      apiFetch(`${base(workspaceId)}/visuals/${vars.visualId}`, VisualSchema, {
        method: 'PATCH',
        body: { chosen: vars.chosen },
      }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ['visuals', workspaceId] });
      if (generationId !== undefined)
        void client.invalidateQueries({ queryKey: generationKey(workspaceId, generationId) });
    },
  });
}

export const VISUAL_FILTERS = ['chosen', 'used', 'expiring', 'video'] as const;
export type VisualFilter = (typeof VISUAL_FILTERS)[number];

const VisualListSchema = z.object({
  data: z.array(VisualSchema),
  next_cursor: z.string().nullable().optional(),
});

export function useVisuals(
  workspaceId: string,
  filter: VisualFilter | null,
  includeExpired: boolean,
) {
  return useInfiniteQuery({
    queryKey: ['visuals', workspaceId, filter, includeExpired],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => {
      const q = new URLSearchParams({ limit: '24' });
      if (filter !== null) q.set('filter', filter);
      if (includeExpired) q.set('include_expired', 'true');
      if (pageParam !== null) q.set('cursor', pageParam);
      return apiFetch(`${base(workspaceId)}/visuals?${q.toString()}`, VisualListSchema);
    },
    getNextPageParam: (last) => last.next_cursor ?? undefined,
    // Les adresses signées durent 15 min : on relit avant qu'elles meurent.
    refetchInterval: URL_REFRESH_MS,
  });
}

export const visualKey = (ws: string, id: string) => ['visual', ws, id] as const;

/** `null` : aucun visuel à lire, rien n'est demandé au serveur. */
export function useVisual(workspaceId: string, visualId: string | null) {
  return useQuery({
    enabled: visualId !== null,
    queryKey: visualKey(workspaceId, visualId ?? ''),
    queryFn: () => apiFetch(`${base(workspaceId)}/visuals/${visualId ?? ''}`, VisualSchema),
    refetchInterval: URL_REFRESH_MS,
    retry: false,
  });
}

export const EditResultSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('layers'),
    saved: z.boolean(),
    overflow: z.array(
      z.object({
        role: z.string(),
        reason: z.enum(['too_long', 'missing_glyph']),
        min_font_px: z.number().optional(),
        chars: z.array(z.string()).optional(),
      }),
    ),
    visual: VisualSchema,
  }),
  z.object({ type: z.literal('question'), question: z.string() }),
  z.object({ type: z.literal('scene'), instruction: z.string() }),
]);
export type EditResult = z.infer<typeof EditResultSchema>;

export type EditBody =
  | { layers: { role: string; op: 'set_text'; value: string }[] }
  | { instruction: string }
  | { instruction: string; scene: { model_id: string; level: 'standard' | 'high' } };

/** 200 (calque, question, scène à confirmer) ou 202 (génération de scène) : le corps décide. */
export function useEditVisual(workspaceId: string, visualId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (vars: { body: EditBody; key: string }) => {
      const json = await apiFetch(
        `${base(workspaceId)}/visuals/${visualId}/edit`,
        z.union([EditResultSchema, GenerationSchema]),
        {
          method: 'POST',
          body: vars.body,
          headers: { 'idempotency-key': vars.key },
        },
      );
      return json;
    },
    onSuccess: (r) => {
      if ('type' in r && r.type === 'layers') {
        client.setQueryData(visualKey(workspaceId, visualId), r.visual);
        // La réponse d'une modification n'a pas `download_urls` (détail seulement) : sans relecture, le lien « Télécharger »
        // disparaissait après un enregistrement.
        void client.invalidateQueries({ queryKey: visualKey(workspaceId, visualId) });
      }
      void client.invalidateQueries({ queryKey: ['visuals', workspaceId] });
      void client.invalidateQueries({ queryKey: balanceKey(workspaceId) });
    },
  });
}

export function useCreateFormat(workspaceId: string, visualId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (format: (typeof FORMATS)[number]) =>
      apiFetch(`${base(workspaceId)}/visuals/${visualId}/formats`, VisualSchema, {
        method: 'POST',
        body: { format },
      }),
    onSuccess: (visual) => {
      client.setQueryData(visualKey(workspaceId, visualId), visual);
      // Même raison : le nouveau format a besoin de son adresse de téléchargement, qui ne vient que du détail.
      void client.invalidateQueries({ queryKey: visualKey(workspaceId, visualId) });
    },
  });
}

/** Adresse qui force le téléchargement (détail du visuel seulement) : lue au moment du clic, jamais gardée. */
export function useDownloadVisual(workspaceId: string) {
  return useMutation({
    mutationFn: async (vars: { visualId: string; format?: string }) => {
      const visual = await apiFetch(`${base(workspaceId)}/visuals/${vars.visualId}`, VisualSchema);
      const urls = visual.download_urls ?? {};
      const url = urls[vars.format ?? '4:5'] ?? Object.values(urls)[0];
      if (url === undefined) throw new Error('download_unavailable');
      return url;
    },
    onSuccess: (url) => {
      const link = document.createElement('a');
      link.href = url;
      link.download = '';
      link.rel = 'noopener';
      document.body.append(link);
      link.click();
      link.remove();
    },
  });
}
