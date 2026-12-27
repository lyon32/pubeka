'use client';
// Abonnement, crédits et essai (S24, APPFLOW §15) : lecture de la facturation et du registre des crédits, démarrage de l'essai.
// Chaque réponse est validée par un schéma Zod ; les données du serveur restent dans TanStack Query (LLD §7.1), jamais dans un état local.
// Routes réservées au PROPRIÉTAIRE : un éditeur ou un lecteur n'appelle rien (`enabled`), le serveur répondrait 403.
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef } from 'react';
import { z } from 'zod';
import { apiFetch } from '../../lib/api';
import { balanceKey } from '../generation/api';

export const PLAN_CODES = ['starter', 'pro', 'business'] as const;
export type PlanCode = (typeof PLAN_CODES)[number];

const PriceSchema = z.object({
  xaf: z.number(),
  local: z
    .object({ amount_minor: z.number(), currency: z.string(), converted: z.boolean() })
    .nullable(),
});
export type PriceView = z.infer<typeof PriceSchema>;

const PlanSchema = z.object({
  code: z.enum(PLAN_CODES),
  price: PriceSchema,
  monthly_credits: z.number(),
  campaigns_per_period: z.number(),
  max_pages: z.number(),
  max_members: z.number(),
  features: z.record(z.string(), z.boolean()),
  upgrade: z
    .object({ amount: PriceSchema, extra_credits: z.number(), period_end: z.string() })
    .nullable(),
});
export type BillingPlan = z.infer<typeof PlanSchema>;

export const BillingSchema = z.object({
  plan: z.enum(['trial', ...PLAN_CODES]).nullable(),
  status: z.enum(['trialing', 'active', 'grace', 'read_only', 'canceled']).nullable(),
  period_start: z.string().nullable(),
  period_end: z.string().nullable(),
  grace_until: z.string().nullable(),
  trial: z.object({
    available: z.boolean(),
    campaigns: z.number(),
    visuals: z.number(),
    days: z.number(),
  }),
  credits: z.object({
    monthly: z.number(),
    bonus: z.number(),
    purchased: z.number(),
    total: z.number(),
  }),
  credits_expire_at: z.string().nullable(),
  credit_price: PriceSchema,
  quotas: z.object({
    campaigns_used: z.number().optional(),
    campaigns_limit: z.number().optional(),
    pages_active: z.number().optional(),
    pages_limit: z.number().optional(),
    members: z.number().optional(),
    members_limit: z.number().optional(),
    credits_available: z.number().optional(),
  }),
  plans: z.array(PlanSchema),
  fx_attribution: z.boolean(),
});
export type Billing = z.infer<typeof BillingSchema>;

export const LEDGER_KINDS = [
  'grant_monthly',
  'purchase',
  'reserve',
  'consume',
  'release',
  'expire',
  'admin_grant',
  'admin_revoke',
  'referral',
  'trial',
] as const;
export const LEDGER_BUCKETS = ['monthly', 'bonus', 'purchased'] as const;

const LedgerEntrySchema = z.object({
  id: z.number(),
  bucket: z.enum(LEDGER_BUCKETS),
  kind: z.enum(LEDGER_KINDS),
  amount: z.number(),
  // `reason` est un texte du serveur en français : il n'est JAMAIS affiché (le libellé vient de `kind`).
  created_at: z.string(),
});
export type LedgerEntry = z.infer<typeof LedgerEntrySchema>;

const LedgerPageSchema = z.object({
  data: z.array(LedgerEntrySchema),
  next_cursor: z.string().nullable().optional(),
});

export const billingKey = (ws: string) => ['ws', ws, 'billing'] as const;
export const ledgerKey = (ws: string) => ['ws', ws, 'billing', 'ledger'] as const;
const PAGE_SIZE = 25;

export function useBilling(workspaceId: string, enabled: boolean) {
  return useQuery({
    queryKey: billingKey(workspaceId),
    queryFn: () => apiFetch(`/workspaces/${workspaceId}/billing`, BillingSchema),
    enabled,
  });
}

/** Mouvements, page par page avec le curseur signé du serveur (jamais d'un numéro de page). */
export function useLedger(workspaceId: string, enabled: boolean) {
  return useInfiniteQuery({
    queryKey: ledgerKey(workspaceId),
    queryFn: ({ pageParam }) => {
      const params = new URLSearchParams({ limit: String(PAGE_SIZE) });
      if (pageParam !== '') params.set('cursor', pageParam);
      return apiFetch(
        `/workspaces/${workspaceId}/credits/ledger?${params.toString()}`,
        LedgerPageSchema,
      );
    },
    initialPageParam: '',
    getNextPageParam: (last) => last.next_cursor ?? undefined,
    enabled,
  });
}

/** Ce qui change quand l'essai démarre ou qu'une campagne est publiée : l'espace, le solde et la facturation. */
export function invalidateBilling(
  client: ReturnType<typeof useQueryClient>,
  workspaceId: string,
): Promise<unknown> {
  return Promise.all([
    client.invalidateQueries({ queryKey: ['ws', workspaceId] }),
    client.invalidateQueries({ queryKey: balanceKey(workspaceId) }),
  ]);
}

/** Démarre l'essai : 200 avec la facturation (rejeu pendant l'essai : même réponse, rien de plus). Pas d'`Idempotency-Key` : l'unicité est en base. */
export function useStartTrial(workspaceId: string) {
  const client = useQueryClient();
  // Double clic : tant qu'une demande est en vol, la suivante partage sa réponse (un seul POST, sans attendre le rendu suivant).
  const inflight = useRef<Promise<Billing> | null>(null);
  return useMutation({
    mutationFn: () => {
      inflight.current ??= apiFetch(`/workspaces/${workspaceId}/billing/trial`, BillingSchema, {
        method: 'POST',
        body: {},
      }).finally(() => {
        inflight.current = null;
      });
      return inflight.current;
    },
    onSuccess: (billing) => {
      client.setQueryData(billingKey(workspaceId), billing);
    },
    onSettled: () => invalidateBilling(client, workspaceId),
  });
}
