'use client';
// Abonnement, crédits et essai (S24, APPFLOW §15) : lecture de la facturation et du registre des crédits, démarrage de l'essai.
// Chaque réponse est validée par un schéma Zod ; les données du serveur restent dans TanStack Query (LLD §7.1), jamais dans un état local.
// Routes réservées au PROPRIÉTAIRE : un éditeur ou un lecteur n'appelle rien (`enabled`), le serveur répondrait 403.
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { z } from 'zod';
import { ApiError, ApiTimeoutError, apiFetch, isPageLost } from '../../lib/api';
import { balanceKey } from '../generation/api';
import { pagesKey } from '../meta-connection/api';
import { MemberSchema, membersKey } from '../settings/members-api';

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
  // Tout est calculé par le serveur (montant, économie, crédits) : l'écran affiche, il ne calcule rien.
  upgrade: z
    .object({
      amount: PriceSchema,
      savings: PriceSchema,
      extra_credits: z.number(),
      credits_now: z.number(),
      credits_after: z.number(),
      next_month_credits: z.number(),
      period_end: z.string(),
    })
    .nullable(),
});
export type BillingPlan = z.infer<typeof PlanSchema>;

export const BillingSchema = z.object({
  plan: z.enum(['trial', ...PLAN_CODES]).nullable(),
  status: z.enum(['trialing', 'active', 'grace', 'read_only', 'canceled']).nullable(),
  period_start: z.string().nullable(),
  period_end: z.string().nullable(),
  grace_until: z.string().nullable(),
  /** Faux pendant une période payée : aucun paiement d'avance, seule la montée est possible. */
  can_subscribe: z.boolean(),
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

/** Ce que l'étape « Choisis ce que tu gardes » affiche : permis même quand l'espace est verrouillé (c'est là qu'on paie), contrairement aux listes de Pages et d'équipe. */
const PlanChoiceSchema = z.object({
  pages: z.array(z.object({ id: z.string(), name: z.string(), lost: z.boolean().default(false) })),
  members: z.array(MemberSchema),
});
export const planChoiceKey = (ws: string) => ['ws', ws, 'plan-choice'] as const;

export function usePlanChoice(workspaceId: string, enabled: boolean) {
  return useQuery({
    queryKey: planChoiceKey(workspaceId),
    queryFn: () => apiFetch(`/workspaces/${workspaceId}/plan-choice`, PlanChoiceSchema),
    enabled,
  });
}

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

// ---------- Paiement (S25) ----------

export const PURPOSES = ['subscription', 'upgrade', 'credits'] as const;
export type Purpose = (typeof PURPOSES)[number];
export const PAYMENT_STATUSES = ['pending', 'succeeded', 'failed', 'expired', 'manual'] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

export const CHOICE_STATUSES = ['not_needed', 'applied', 'choice_missing'] as const;
export type ChoiceStatus = (typeof CHOICE_STATUSES)[number];

const PaymentSchema = z.object({
  id: z.string(),
  purpose: z.enum(PURPOSES),
  plan_code: z.enum(PLAN_CODES).nullable(),
  credits_qty: z.number().nullable(),
  amount_xaf: z.number(),
  fees_xaf: z.number().nullable(),
  debited_xaf: z.number().nullable(),
  status: z.enum(PAYMENT_STATUSES),
  paid_at: z.string().nullable(),
  created_at: z.string(),
  // Ce que le paiement a fait aux Pages et à l'équipe (formule plus petite) ; `null` tant qu'il n'est pas confirmé.
  pages_status: z.enum(CHOICE_STATUSES).nullish(),
  members_status: z.enum(CHOICE_STATUSES).nullish(),
});
export type Payment = z.infer<typeof PaymentSchema>;

const PaymentPageSchema = z.object({
  data: z.array(PaymentSchema),
  next_cursor: z.string().nullable().optional(),
});

const CheckoutSchema = z.object({
  payment_id: z.string(),
  checkout_url: z.string(),
  amount_xaf: z.number(),
  expires_at: z.string().nullable(),
});
export type Checkout = z.infer<typeof CheckoutSchema>;

// Les clés ne partagent pas de préfixe : invalider la liste ne relance pas la lecture d'un paiement (et inversement).
export const paymentsKey = (ws: string) => ['ws', ws, 'payments-list'] as const;
export const paymentKey = (ws: string, id: string) => ['ws', ws, 'payment', id] as const;

/** Historique des paiements, page par page avec le curseur du serveur. */
export function usePayments(workspaceId: string, enabled: boolean) {
  return useInfiniteQuery({
    queryKey: paymentsKey(workspaceId),
    queryFn: ({ pageParam }) => {
      const params = new URLSearchParams({ limit: String(PAGE_SIZE) });
      if (pageParam !== '') params.set('cursor', pageParam);
      return apiFetch(
        `/workspaces/${workspaceId}/payments?${params.toString()}`,
        PaymentPageSchema,
      );
    },
    initialPageParam: '',
    getNextPageParam: (last) => last.next_cursor ?? undefined,
    // Le bandeau « paiement en attente » et l'historique lisent la même liste : une seule lecture au chargement de la page.
    staleTime: 5_000,
    enabled,
  });
}

/** Le serveur relit chez SasPay au plus une fois toutes les 15 s : on n'interroge jamais plus vite. */
export const POLL_MS = 15_000;

export function isFinalStatus(status: PaymentStatus): boolean {
  return status !== 'pending';
}

/** Un paiement, sondé toutes les 15 s tant qu'il est en attente. Le retour de SasPay ne prouve rien : seul ce que l'API répond compte. */
export function usePayment(workspaceId: string, paymentId: string | null, enabled: boolean) {
  const client = useQueryClient();
  const query = useQuery({
    queryKey: paymentKey(workspaceId, paymentId ?? ''),
    queryFn: () =>
      apiFetch(`/workspaces/${workspaceId}/payments/${paymentId ?? ''}`, PaymentSchema),
    enabled: enabled && paymentId !== null,
    refetchInterval: (query) => {
      const { data, error } = query.state;
      if (data !== undefined && isFinalStatus(data.status)) return false;
      // « Introuvable » ou « réservé au propriétaire » ne change pas en le redemandant : on arrête.
      if (error instanceof ApiError && error.status >= 400 && error.status < 500) return false;
      return POLL_MS;
    },
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    staleTime: POLL_MS,
    // Une réponse « introuvable » ou « réservée » ne change pas en la répétant.
    retry: (count, error) =>
      count < 2 && !(error instanceof ApiError && error.status >= 400 && error.status < 500),
  });
  // Combien de lectures réussies : sert à dire « c'est plus long que prévu ». Lire `dataUpdatedAt` fait redessiner à chaque lecture.
  const polls =
    query.dataUpdatedAt > 0
      ? (client.getQueryState(paymentKey(workspaceId, paymentId ?? ''))?.dataUpdateCount ?? 0)
      : 0;
  return { ...query, polls };
}

/** Ce que le propriétaire veut payer. Le prix n'en fait pas partie : le serveur le calcule. */
export interface CheckoutIntent {
  purpose: Purpose;
  planCode?: PlanCode | undefined;
  creditsQty?: number | undefined;
  /** Formule plus petite : les Pages et les membres que le propriétaire garde (jamais choisis par Pubeka). `[]` = seul le propriétaire. */
  keepPageIds?: readonly string[] | undefined;
  keepMemberIds?: readonly string[] | undefined;
}

export function intentOf(payment: Payment): CheckoutIntent {
  return {
    purpose: payment.purpose,
    ...(payment.plan_code === null ? {} : { planCode: payment.plan_code }),
    ...(payment.credits_qty === null ? {} : { creditsQty: payment.credits_qty }),
  };
}

function intentBody(intent: CheckoutIntent): Record<string, unknown> {
  return {
    purpose: intent.purpose,
    ...(intent.planCode === undefined ? {} : { plan_code: intent.planCode }),
    ...(intent.creditsQty === undefined ? {} : { credits_qty: intent.creditsQty }),
    ...(intent.keepPageIds === undefined ? {} : { keep_page_ids: intent.keepPageIds }),
    ...(intent.keepMemberIds === undefined ? {} : { keep_member_ids: intent.keepMemberIds }),
  };
}

/** Un autre choix de Pages ou de membres est une autre demande : il reçoit sa propre clé d'idempotence. */
function signature(intent: CheckoutIntent): string {
  const keep = (ids: readonly string[] | undefined): string =>
    ids === undefined ? '-' : [...ids].sort().join(',');
  return `${intent.purpose}|${intent.planCode ?? ''}|${String(intent.creditsQty ?? '')}|${keep(intent.keepPageIds)}|${keep(intent.keepMemberIds)}`;
}

/** Le lien de paiement ne vient pas du navigateur : il est refusé s'il n'est pas en https vers SasPay. */
export class UnsafeCheckoutUrlError extends Error {
  constructor() {
    super('unsafe_checkout_url');
    this.name = 'UnsafeCheckoutUrlError';
  }
}

/** https seulement, sans identifiant ni port, vers saspay.me (page hébergée de SasPay, `pay.saspay.me` dans leur documentation) ou le faux SasPay des tests (`.saspay.test`, jamais résolu sur Internet). */
export function safeCheckoutUrl(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.port !== '') {
    return null;
  }
  const host = url.hostname.toLowerCase();
  const allowed = ['saspay.me', 'saspay.test'].some(
    (root) => host === root || host.endsWith(`.${root}`),
  );
  return allowed ? url.href : null;
}

/** Aller sur la page de paiement : un objet à part pour que les tests le remplacent (jamais de vraie navigation). */
export const redirect = {
  to(url: string): void {
    window.location.assign(url);
  },
};

/**
 * Crée (ou retrouve) la session de paiement puis envoie sur la page SasPay.
 * `Idempotency-Key` : UNE par intention. La même clé sert au réessai après une coupure ou une panne (même demande, même session) ;
 * une nouvelle clé dès que le choix change ou que le serveur a répondu par un refus (4xx : la demande rejouée serait refusée de même).
 * Double clic : tant qu'une demande est en vol, la suivante partage sa réponse (un seul POST).
 */
export function useCheckout(workspaceId: string) {
  const client = useQueryClient();
  const current = useRef<{ sig: string; key: string } | null>(null);
  const inflight = useRef<Promise<Checkout> | null>(null);
  const mutation = useMutation({
    mutationFn: (intent: CheckoutIntent) => {
      if (inflight.current !== null) return inflight.current;
      const sig = signature(intent);
      if (current.current?.sig !== sig) current.current = { sig, key: crypto.randomUUID() };
      const key = current.current.key;
      inflight.current = apiFetch(`/workspaces/${workspaceId}/checkout`, CheckoutSchema, {
        method: 'POST',
        body: intentBody(intent),
        headers: { 'Idempotency-Key': key },
      })
        .then((checkout) => {
          const url = safeCheckoutUrl(checkout.checkout_url);
          if (url === null) throw new UnsafeCheckoutUrlError();
          return { ...checkout, checkout_url: url };
        })
        .catch((error: unknown) => {
          // Refus du serveur (4xx) : la même demande serait refusée de même. Panne (5xx) ou coupure : même demande, même clé.
          if (error instanceof ApiError && error.status < 500) current.current = null;
          throw error;
        })
        .finally(() => {
          inflight.current = null;
        });
      return inflight.current;
    },
    onSuccess: (checkout) => {
      redirect.to(checkout.checkout_url);
    },
    onError: (error) => {
      // Pas de réponse : le paiement est peut-être créé, la liste est relue (la même clé sert au réessai).
      if (error instanceof ApiTimeoutError) {
        void client.invalidateQueries({ queryKey: billingKey(workspaceId) });
        void client.invalidateQueries({ queryKey: paymentsKey(workspaceId) });
      }
      // Un refus du serveur (409 : période payée, session expirée…) change ce que l'écran doit montrer.
      if (error instanceof ApiError && error.status === 409) {
        void client.invalidateQueries({ queryKey: billingKey(workspaceId) });
        void client.invalidateQueries({ queryKey: paymentsKey(workspaceId) });
      }
      // Le choix ne tient plus (402 : il en faut un ; 400 : il n'est plus valable) : les Pages, l'équipe et les limites ont changé.
      // Une Page gardée a été perdue chez Meta (409 `page_lost`) : même relecture, la liste montre alors la Page perdue.
      if (
        isPageLost(error) ||
        (error instanceof ApiError && (error.status === 402 || error.status === 400))
      ) {
        void client.invalidateQueries({ queryKey: billingKey(workspaceId) });
        void client.invalidateQueries({ queryKey: planChoiceKey(workspaceId) });
        void client.invalidateQueries({ queryKey: pagesKey(workspaceId) });
        void client.invalidateQueries({ queryKey: membersKey(workspaceId) });
      }
    },
  });
  // Retour arrière depuis la page de paiement (le navigateur rend la page telle qu'il l'a laissée) : le bouton redevient utilisable.
  const { reset } = mutation;
  useEffect(() => {
    const onShow = (event: PageTransitionEvent): void => {
      if (event.persisted) reset();
    };
    window.addEventListener('pageshow', onShow);
    return () => {
      window.removeEventListener('pageshow', onShow);
    };
  }, [reset]);
  return mutation;
}
