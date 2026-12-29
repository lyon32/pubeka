'use client';
// Appels de l'application vers les routes Meta (API_SPEC §14). Chaque réponse est validée par un
// schéma Zod ; les données du serveur restent dans TanStack Query (LLD §7.1), jamais dans un état local.
import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import { apiFetch } from '../../lib/api';

export const HEALTH_KEYS = [
  'business_portfolio',
  'ad_account',
  'payment_method',
  'page',
  'instagram',
  'whatsapp',
  'pixel',
  'permissions',
] as const;
export type HealthKey = (typeof HEALTH_KEYS)[number];

const HealthItemSchema = z.object({
  key: z.enum(HEALTH_KEYS),
  ok: z.boolean(),
  required: z.boolean().optional(),
  recommended: z.boolean().optional(),
  guide_slug: z.string().optional(),
  // Plusieurs comptes publicitaires et aucun choisi : cette ligne attend le choix, elle n'a pas été vérifiée.
  awaiting_choice: z.boolean().optional(),
  // Meta n'a pas répondu à cette lecture : ni vert ni rouge, « impossible de vérifier ».
  unknown: z.boolean().optional(),
  // Compte personnel, sans portefeuille : utilisable, ce n'est pas une erreur.
  note: z.enum(['personal_account']).optional(),
});
export const HealthSchema = z.object({
  checked_at: z.string(),
  items: z.array(HealthItemSchema),
  // Compte et Page vérifiés ; absents d'un bilan enregistré avant ces champs.
  ad_account: z
    .object({ name: z.string().nullable(), meta_ad_account_id: z.string() })
    .nullable()
    .optional(),
  page: z.object({ name: z.string().nullable() }).nullable().optional(),
});
export type Health = z.infer<typeof HealthSchema>;
export type HealthItem = z.infer<typeof HealthItemSchema>;

export const ConnectionSchema = z.object({
  id: z.string(),
  token_type: z.enum(['system_user', 'user']),
  status: z.enum(['ok', 'expiring', 'expired', 'revoked']),
  expires_at: z.string().nullable(),
  business_id: z.string().nullable().optional(),
  last_health_check: HealthSchema.nullable().optional(),
});
export type MetaConnection = z.infer<typeof ConnectionSchema>;

export const AdAccountSchema = z.object({
  id: z.string(),
  meta_ad_account_id: z.string(),
  name: z.string().optional(),
  currency: z.string().optional(),
  has_payment_method: z.boolean().nullable().optional(),
  is_active: z.boolean(),
});
export type AdAccount = z.infer<typeof AdAccountSchema>;

export const PageSchema = z.object({
  id: z.string(),
  meta_page_id: z.string(),
  name: z.string(),
  active: z.boolean(),
  /** Page perdue chez Meta : jamais vrai en même temps que `out_of_plan`. */
  lost: z.boolean().default(false),
  /** Page inactive parce que la limite de la formule est atteinte. Inactive simple : `lost` et `out_of_plan` faux. */
  out_of_plan: z.boolean().default(false),
  instagram_linked: z.boolean().optional(),
  whatsapp_linked: z.boolean().optional(),
  /** Faux : WhatsApp n'a jamais été lu chez Meta pour cette Page (« impossible de vérifier », jamais « pas de WhatsApp »). */
  whatsapp_known: z.boolean().optional(),
  /** Faux : pas le droit de faire de la publicité avec cette Page. Null ou absent : inconnu, rien n'est bloqué. */
  can_advertise: z.boolean().nullable().optional(),
  ad_language: z.enum(['fr', 'en']).optional(),
  ad_address: z.enum(['vous', 'tu']).optional(),
});
export type MetaPage = z.infer<typeof PageSchema>;

const PagesSchema = z.object({
  data: z.array(PageSchema),
  quotas: z.object({ pages_active: z.number(), pages_limit: z.number() }),
});

export const BRAND_TONES = ['premium', 'friendly', 'bold', 'serious', 'playful'] as const;
export const BrandKitSchema = z.object({
  logo_path: z.string().nullable().optional(),
  colors: z
    .object({
      primary: z.string().optional(),
      secondary: z.string().optional(),
      accent: z.string().optional(),
    })
    .optional(),
  font: z.string().nullable().optional(),
  phone: z.string().nullable().optional(),
  whatsapp: z.string().nullable().optional(),
  tagline: z.string().nullable().optional(),
  tone: z.enum(BRAND_TONES).nullable().optional(),
  show_number_on_visuals: z.boolean().optional(),
});
export type BrandKit = z.infer<typeof BrandKitSchema>;

const base = (workspaceId: string): string => `/workspaces/${workspaceId}`;
export const pagesKey = (ws: string) => ['meta', 'pages', ws] as const;
const keys = {
  connections: (ws: string) => ['meta', 'connections', ws] as const,
  adAccounts: (ws: string) => ['meta', 'ad-accounts', ws] as const,
  pages: pagesKey,
  brandKit: (ws: string, pageId: string) => ['meta', 'brand-kit', ws, pageId] as const,
};

export function useConnections(workspaceId: string) {
  return useQuery({
    queryKey: keys.connections(workspaceId),
    queryFn: async () =>
      (
        await apiFetch(
          `${base(workspaceId)}/meta/connections`,
          z.object({ data: z.array(ConnectionSchema) }),
        )
      ).data,
  });
}

export function useAdAccounts(workspaceId: string, enabled: boolean) {
  return useQuery({
    queryKey: keys.adAccounts(workspaceId),
    enabled,
    queryFn: async () =>
      (
        await apiFetch(
          `${base(workspaceId)}/ad-accounts`,
          z.object({ data: z.array(AdAccountSchema) }),
        )
      ).data,
  });
}

export function usePages(workspaceId: string, enabled = true) {
  return useQuery({
    queryKey: keys.pages(workspaceId),
    enabled,
    queryFn: () => apiFetch(`${base(workspaceId)}/pages`, PagesSchema),
  });
}

export function useBrandKit(workspaceId: string, pageId: string | null) {
  return useQuery({
    queryKey: keys.brandKit(workspaceId, pageId ?? ''),
    enabled: pageId !== null,
    queryFn: () => apiFetch(`${base(workspaceId)}/pages/${pageId ?? ''}/brand-kit`, BrandKitSchema),
  });
}

/** Tout ce que la connexion fait changer : connexions, comptes, Pages. */
function useInvalidateMeta(workspaceId: string) {
  const client = useQueryClient();
  return () =>
    Promise.all([
      client.invalidateQueries({ queryKey: keys.connections(workspaceId) }),
      client.invalidateQueries({ queryKey: keys.adAccounts(workspaceId) }),
      client.invalidateQueries({ queryKey: keys.pages(workspaceId) }),
      // L'étape Publier d'un brouillon dépend du compte choisi : sa lecture « prêt » est relue au retour.
      client.invalidateQueries({ queryKey: ['readiness', workspaceId] }),
    ]);
}

/** Démarre la connexion : l'appelant envoie le navigateur vers l'adresse de Facebook. */
export function useStartConnect(workspaceId: string) {
  return useMutation({
    mutationFn: (returnTo: 'onboarding' | 'settings') =>
      apiFetch(`${base(workspaceId)}/meta/connect`, z.object({ authorize_url: z.url() }), {
        method: 'POST',
        body: { return_to: returnTo },
      }),
  });
}

/** 200 : déconnecté, mais des publicités restent hors de portée de Pubeka (connexion expirée ou retirée) ; 204 : déconnecté. */
const DisconnectedSchema = z.object({ live_campaigns_left: z.number() }).optional();

export function useDisconnect(workspaceId: string) {
  const invalidate = useInvalidateMeta(workspaceId);
  return useMutation({
    mutationFn: async (connectionId: string): Promise<{ liveCampaignsLeft: number }> => {
      const result = await apiFetch(
        `${base(workspaceId)}/meta/connections/${connectionId}`,
        DisconnectedSchema,
        { method: 'DELETE' },
      );
      return { liveCampaignsLeft: result?.live_campaigns_left ?? 0 };
    },
    onSettled: invalidate,
  });
}

const LIVE_STATUSES = ['active', 'in_review', 'error'] as const;
const LiveListSchema = z.object({ data: z.array(z.looseObject({ id: z.string() })) });
export const liveAdsKey = (ws: string) => ['meta', 'live-ads', ws] as const;

export interface LiveAds {
  /** `null` tant qu'une lecture manque : l'écran n'annonce alors aucun nombre. */
  count: number | null;
  isError: boolean;
}

/**
 * Publicités qui peuvent encore diffuser (en vérification, actives, en erreur connue de Meta), pour chaque portée demandée : une Page,
 * ou `null` pour tout l'espace. Au plus 100 lues par état. Le résultat suit l'ordre de `scopes`.
 */
export function useLiveAdsOf(
  workspaceId: string,
  scopes: readonly (string | null)[],
  enabled: boolean,
): LiveAds[] {
  const queries = useQueries({
    queries: scopes.flatMap((pageId) =>
      LIVE_STATUSES.map((status) => ({
        queryKey: [...liveAdsKey(workspaceId), pageId ?? 'all', status],
        enabled,
        staleTime: 0,
        queryFn: async () => {
          const params = new URLSearchParams({ status, limit: '100' });
          if (pageId !== null) params.set('page_id', pageId);
          return (
            await apiFetch(`${base(workspaceId)}/campaigns?${params.toString()}`, LiveListSchema)
          ).data.length;
        },
      })),
    ),
  });
  return scopes.map((_, index) => {
    const mine = queries.slice(index * LIVE_STATUSES.length, (index + 1) * LIVE_STATUSES.length);
    return {
      count: mine.every((q) => q.isSuccess)
        ? mine.reduce<number>((sum, q) => sum + q.data, 0)
        : null,
      isError: mine.some((q) => q.isError),
    };
  });
}

export function useLiveAds(workspaceId: string, pageId: string | null, enabled: boolean): LiveAds {
  return useLiveAdsOf(workspaceId, [pageId], enabled)[0] ?? { count: null, isError: false };
}

const PagesReplacedSchema = z.object({
  data: z.array(PageSchema),
  quotas: z.object({ pages_active: z.number(), pages_limit: z.number() }),
  deactivated_page_ids: z.array(z.string()),
  pause: z.object({ paused: z.number(), pending: z.boolean() }),
});
export type PagesReplaced = z.infer<typeof PagesReplacedSchema>;

/** Remplace d'un coup les Pages actives (propriétaire) ; les publicités des Pages quittées sont mises en pause par le serveur. */
export function useReplacePages(workspaceId: string) {
  const invalidate = useInvalidateMeta(workspaceId);
  const client = useQueryClient();
  return useMutation({
    mutationFn: (pageIds: readonly string[]) =>
      apiFetch(`${base(workspaceId)}/pages/active`, PagesReplacedSchema, {
        method: 'PUT',
        body: { page_ids: pageIds },
      }),
    // Relectures lancées sans les attendre : la fenêtre se ferme dès la réponse du serveur, les listes se mettent à jour ensuite.
    onSettled: () => {
      void invalidate();
      void client.invalidateQueries({ queryKey: liveAdsKey(workspaceId) });
      void client.invalidateQueries({ queryKey: ['ws', workspaceId] });
    },
  });
}

export function useHealthCheck(workspaceId: string) {
  const invalidate = useInvalidateMeta(workspaceId);
  return useMutation({
    mutationFn: (connectionId: string) =>
      apiFetch(`${base(workspaceId)}/meta/connections/${connectionId}/health-check`, HealthSchema, {
        method: 'POST',
      }),
    onSettled: invalidate,
  });
}

export function useActivateAdAccount(workspaceId: string) {
  const invalidate = useInvalidateMeta(workspaceId);
  return useMutation({
    mutationFn: (adAccountId: string) =>
      apiFetch(`${base(workspaceId)}/ad-accounts/${adAccountId}/activate`, AdAccountSchema, {
        method: 'POST',
      }),
    onSettled: invalidate,
  });
}

export interface PagePatch {
  active?: boolean;
  ad_language?: 'fr' | 'en';
  ad_address?: 'vous' | 'tu';
}

export function useUpdatePage(workspaceId: string) {
  const invalidate = useInvalidateMeta(workspaceId);
  return useMutation({
    mutationFn: (v: { pageId: string; patch: PagePatch }) =>
      apiFetch(`${base(workspaceId)}/pages/${v.pageId}`, PageSchema, {
        method: 'PATCH',
        body: v.patch,
      }),
    onSettled: invalidate,
  });
}

export function usePutBrandKit(workspaceId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (v: { pageId: string; kit: BrandKit }) =>
      apiFetch(`${base(workspaceId)}/pages/${v.pageId}/brand-kit`, BrandKitSchema, {
        method: 'PUT',
        body: v.kit,
      }),
    onSuccess: (kit, v) => {
      client.setQueryData(keys.brandKit(workspaceId, v.pageId), kit);
    },
  });
}
