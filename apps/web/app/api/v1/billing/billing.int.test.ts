// S24 : facturation d'un espace sur la VRAIE base locale. getBilling, startTrial et getLedger : les 5 cas de chaque route, l'espace
// verrouillé qui lit quand même (SECURITY_NOTES §2.5), EC-PAY-13 (un essai par compte), EC-PAY-10 (XOF : aucun taux), le prix local
// seulement avec des taux frais, l'expiration des crédits du mois. Aucun appel à un fournisseur.
import { randomUUID } from 'node:crypto';
import { billingSettings } from '@pubeka/db';
import {
  describeRoute,
  na,
  seedWorkspace,
  testServiceClient,
  type SeededWorkspace,
} from '@pubeka/testing';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { call, json, ws } from '../meta/int-support';
import { resetRateLimits } from '../campaigns/int-support';
import { GET as billingRoute } from '../workspaces/[workspaceId]/billing/route';
import { POST as trialRoute } from '../workspaces/[workspaceId]/billing/trial/route';
import { GET as ledgerRoute } from '../workspaces/[workspaceId]/credits/ledger/route';

const DAY = 86_400_000;
type Who = SeededWorkspace['owner'];
const svc = () => testServiceClient();

beforeEach(async () => {
  await resetRateLimits();
});

const rateIds: number[] = [];
afterAll(async () => {
  if (rateIds.length > 0) await svc().from('exchange_rates').delete().in('id', rateIds);
});

function getBilling(s: SeededWorkspace, who: Who, workspaceId = s.workspace.id): Promise<Response> {
  return billingRoute(
    call('GET', `/workspaces/${workspaceId}/billing`, who.headers),
    ws(workspaceId),
  );
}
function postTrial(
  s: SeededWorkspace,
  who: Who,
  options: { body?: unknown; workspaceId?: string } = {},
): Promise<Response> {
  const id = options.workspaceId ?? s.workspace.id;
  return trialRoute(
    call('POST', `/workspaces/${id}/billing/trial`, who.headers, options.body ?? {}),
    ws(id),
  );
}
function getLedger(
  s: SeededWorkspace,
  who: Who,
  query = '',
  workspaceId = s.workspace.id,
): Promise<Response> {
  return ledgerRoute(
    call('GET', `/workspaces/${workspaceId}/credits/ledger${query}`, who.headers),
    ws(workspaceId),
  );
}

interface BillingBody {
  plan: string | null;
  status: string | null;
  period_start: string | null;
  period_end: string | null;
  grace_until: string | null;
  trial: { available: boolean; campaigns: number; visuals: number; days: number };
  can_subscribe: boolean;
  credits: { monthly: number; bonus: number; purchased: number; total: number };
  credits_expire_at: string | null;
  credit_price: {
    xaf: number;
    local: { amount_minor: number; currency: string; converted: boolean } | null;
  };
  quotas: Record<string, number>;
  plans: {
    code: string;
    price: { xaf: number; local: unknown };
    upgrade: {
      amount: { xaf: number };
      savings: { xaf: number };
      extra_credits: number;
      credits_now: number;
      credits_after: number;
      next_month_credits: number;
      period_end: string;
    } | null;
  }[];
  fx_attribution: boolean;
}
const bodyOf = async (res: Response): Promise<BillingBody> =>
  (await json(res)) as unknown as BillingBody;
const codeOf = async (res: Response): Promise<string> => String((await json(res)).code);

async function subscribe(
  s: SeededWorkspace,
  plan: 'starter' | 'pro' | 'business',
  status: 'trialing' | 'active',
  startedDaysAgo: number,
  endsInDays: number,
): Promise<void> {
  const r = await svc()
    .from('subscriptions')
    .insert({
      workspace_id: s.workspace.id,
      plan_code: plan,
      status,
      period_start: new Date(Date.now() - startedDaysAgo * DAY).toISOString(),
      period_end: new Date(Date.now() + endsInDays * DAY).toISOString(),
    });
  expect(r.error).toBeNull();
}

async function setCurrency(s: SeededWorkspace, currency: string): Promise<void> {
  const r = await svc()
    .from('profiles')
    .update({ currency_display: currency })
    .eq('id', s.owner.id);
  expect(r.error).toBeNull();
}

async function addRate(quote: string, rate: number, ageHours = 1): Promise<void> {
  const r = await svc()
    .from('exchange_rates')
    .insert({
      base: 'USD',
      quote,
      rate,
      source: 'manual',
      fetched_at: new Date(Date.now() - ageHours * 3_600_000).toISOString(),
    })
    .select('id')
    .single();
  expect(r.error).toBeNull();
  if (r.data !== null) rateIds.push(r.data.id);
}

async function ledger(s: SeededWorkspace) {
  const r = await svc()
    .from('credit_ledger')
    .select('bucket, kind, amount')
    .eq('workspace_id', s.workspace.id)
    .order('id');
  expect(r.error).toBeNull();
  return r.data ?? [];
}

describeRoute('getBilling', {
  success: async () => {
    const s = await seedWorkspace();
    const settings = await billingSettings(svc());
    const res = await getBilling(s, s.owner);
    expect(res.status).toBe(200);
    const b = await bodyOf(res);
    expect(b).toMatchObject({
      plan: null,
      can_subscribe: true,
      status: null,
      period_start: null,
      period_end: null,
      grace_until: null,
      credits: { monthly: 0, bonus: 0, purchased: 0, total: 0 },
      credits_expire_at: null,
      trial: {
        available: true,
        campaigns: settings.trialCampaigns,
        visuals: settings.trialVisuals,
        days: settings.trialDays,
      },
      fx_attribution: false,
    });
    expect(b.credit_price).toEqual({ xaf: settings.creditPriceXaf, local: null });
    expect(b.quotas).toMatchObject({
      campaigns_used: 0,
      campaigns_limit: 0,
      credits_available: 0,
      members: 3,
    });
    expect(b.plans.map((p) => [p.code, p.price.xaf, p.upgrade])).toEqual([
      ['starter', 5000, null],
      ['pro', 12000, null],
      ['business', 25000, null],
    ]);
  },
  unauthenticated: async () => {
    const s = await seedWorkspace();
    expect((await getBilling(s, { ...s.owner, headers: {} })).status).toBe(401);
  },
  otherWorkspace: async () => {
    const s = await seedWorkspace();
    const other = await seedWorkspace();
    const res = await getBilling(other, other.owner, s.workspace.id);
    expect(res.status).toBe(404);
  },
  forbiddenRole: async () => {
    const s = await seedWorkspace();
    for (const who of [s.editor, s.viewer]) {
      const res = await getBilling(s, who);
      expect(res.status).toBe(403);
      expect(await codeOf(res)).toBe('role_insufficient');
    }
  },
  invalidBody: na('GET sans corps ni paramètre'),
  extra: {
    'une formule payée en cours : plan, période, grâce, crédits du mois, montée vers les formules plus chères avec la même fin':
      async () => {
        const s = await seedWorkspace();
        await subscribe(s, 'starter', 'active', 3, 27);
        const b = await bodyOf(await getBilling(s, s.owner));
        expect(b.plan).toBe('starter');
        expect(b.status).toBe('active');
        expect(b.credits.monthly).toBe(10);
        expect(b.credits_expire_at).not.toBeNull();
        expect(b.trial.available).toBe(false);
        expect(b.quotas).toMatchObject({ campaigns_limit: 2, members_limit: 1, pages_limit: 1 });
        const byCode = Object.fromEntries(b.plans.map((p) => [p.code, p.upgrade]));
        expect(byCode.starter).toBeNull();
        expect(byCode.pro).toMatchObject({
          amount: { xaf: 7000 },
          savings: { xaf: 5000 },
          extra_credits: 5,
          credits_now: 10,
          credits_after: 15,
          next_month_credits: 15,
          period_end: b.period_end,
        });
        // TR-PAY-08 : aucun paiement d'avance pendant la période payée.
        expect(b.can_subscribe).toBe(false);
        expect(byCode.business).toMatchObject({ amount: { xaf: 20000 }, extra_credits: 20 });
      },
    'une formule échue (grâce) ne propose aucune montée, un essai non plus': async () => {
      const grace = await seedWorkspace();
      await subscribe(grace, 'starter', 'active', 31, -1);
      const g = await bodyOf(await getBilling(grace, grace.owner));
      expect(g.plan).toBe('starter');
      expect(g.grace_until).not.toBeNull();
      expect(g.plans.every((p) => p.upgrade === null)).toBe(true);
      const trial = await seedWorkspace();
      await postTrial(trial, trial.owner);
      expect(
        (await bodyOf(await getBilling(trial, trial.owner))).plans.every((p) => p.upgrade === null),
      ).toBe(true);
    },
    'espace verrouillé (essai terminé) : le propriétaire lit quand même sa facturation (SECURITY_NOTES §2.5)':
      async () => {
        const s = await seedWorkspace();
        await subscribe(s, 'starter', 'trialing', 8, -1);
        const res = await getBilling(s, s.owner);
        expect(res.status).toBe(200);
        const b = await bodyOf(res);
        expect(b).toMatchObject({ plan: 'trial', status: 'trialing', credits_expire_at: null });
        expect(b.trial.available).toBe(false);
      },
    'EC-PAY-10 : XOF, même montant, converted faux, même avec deux taux XAF et XOF différents en base':
      async () => {
        const s = await seedWorkspace();
        await setCurrency(s, 'XOF');
        await addRate('XAF', 600);
        await addRate('XOF', 700);
        const b = await bodyOf(await getBilling(s, s.owner));
        expect(b.credit_price.local).toEqual({
          amount_minor: b.credit_price.xaf,
          currency: 'XOF',
          converted: false,
        });
        for (const p of b.plans) {
          expect(p.price.local).toEqual({
            amount_minor: p.price.xaf,
            currency: 'XOF',
            converted: false,
          });
        }
        expect(b.fx_attribution).toBe(false);
      },
    'XAF : aucun prix local ; le dollar aussi': async () => {
      const s = await seedWorkspace();
      expect((await bodyOf(await getBilling(s, s.owner))).plans[0]?.price.local).toBeNull();
      await setCurrency(s, 'USD');
      expect((await bodyOf(await getBilling(s, s.owner))).plans[0]?.price.local).toBeNull();
    },
    'prix local converti avec des taux frais : le montant facturé reste en FCFA, fx_attribution vrai':
      async () => {
        const s = await seedWorkspace();
        await setCurrency(s, 'GHS');
        await addRate('XAF', 600);
        await addRate('GHS', 15);
        const b = await bodyOf(await getBilling(s, s.owner));
        expect(b.plans[0]?.price).toEqual({
          xaf: 5000,
          local: { amount_minor: 12500, currency: 'GHS', converted: true },
        });
        expect(b.fx_attribution).toBe(true);
      },
    'taux périmé (plus de 48 h) : aucun prix local, jamais un taux inventé': async () => {
      const s = await seedWorkspace();
      await setCurrency(s, 'KES');
      await addRate('XAF', 600);
      await addRate('KES', 215, 100);
      const b = await bodyOf(await getBilling(s, s.owner));
      expect(b.plans[0]?.price.local).toBeNull();
      expect(b.fx_attribution).toBe(false);
    },
    'les crédits du mois échus sont expirés puis le mois en cours attribué avant la lecture du solde (jamais un solde brut)':
      async () => {
        const s = await seedWorkspace();
        await subscribe(s, 'starter', 'active', 40, 20);
        const old = await svc()
          .from('credit_ledger')
          .insert({
            workspace_id: s.workspace.id,
            bucket: 'monthly',
            kind: 'grant_monthly',
            amount: 4,
            period_end: new Date(Date.now() - DAY).toISOString(),
          });
        expect(old.error).toBeNull();
        const b = await bodyOf(await getBilling(s, s.owner));
        expect(b.credits).toEqual({ monthly: 10, bonus: 0, purchased: 0, total: 10 });
        const kinds = (await ledger(s)).map((l) => [l.kind, l.amount]);
        expect(kinds).toEqual([
          ['grant_monthly', 4],
          ['expire', -4],
          ['grant_monthly', 10],
        ]);
        // Rejouable : un second passage n'ajoute rien.
        await getBilling(s, s.owner);
        expect(await ledger(s)).toHaveLength(3);
      },
  },
});

describeRoute('startTrial', {
  success: async () => {
    const s = await seedWorkspace();
    const settings = await billingSettings(svc());
    const res = await postTrial(s, s.owner);
    expect(res.status).toBe(200);
    const b = await bodyOf(res);
    expect(b).toMatchObject({
      plan: 'trial',
      status: 'trialing',
      credits: { monthly: settings.trialVisuals, total: settings.trialVisuals },
      trial: { available: false },
    });
    expect(b.quotas.campaigns_limit).toBe(settings.trialCampaigns);
    expect(b.credits_expire_at).toBe(b.period_end);
    expect(Date.parse(b.period_end ?? '') - Date.parse(b.period_start ?? '')).toBe(
      settings.trialDays * DAY,
    );
    expect(await ledger(s)).toEqual([
      { bucket: 'monthly', kind: 'trial', amount: settings.trialVisuals },
    ]);
  },
  unauthenticated: async () => {
    const s = await seedWorkspace();
    expect((await postTrial(s, { ...s.owner, headers: {} })).status).toBe(401);
    expect(await ledger(s)).toEqual([]);
  },
  otherWorkspace: async () => {
    const s = await seedWorkspace();
    const other = await seedWorkspace();
    expect((await postTrial(other, other.owner, { workspaceId: s.workspace.id })).status).toBe(404);
    expect(await ledger(s)).toEqual([]);
  },
  forbiddenRole: async () => {
    const s = await seedWorkspace();
    for (const who of [s.editor, s.viewer]) {
      const res = await postTrial(s, who);
      expect(res.status).toBe(403);
      expect(await codeOf(res)).toBe('role_insufficient');
    }
    expect(await ledger(s)).toEqual([]);
  },
  invalidBody: async () => {
    const s = await seedWorkspace();
    expect((await postTrial(s, s.owner, { body: { plan: 'pro' } })).status).toBe(400);
    expect(await ledger(s)).toEqual([]);
  },
  extra: {
    'TR-PAY-10 : rejeu pendant l’essai = 200, même facturation, aucun crédit de plus': async () => {
      const s = await seedWorkspace();
      const first = await bodyOf(await postTrial(s, s.owner));
      const again = await postTrial(s, s.owner);
      expect(again.status).toBe(200);
      expect(await bodyOf(again)).toEqual(first);
      expect(await ledger(s)).toHaveLength(1);
    },
    'cinq démarrages simultanés : un seul essai, un seul crédit attribué': async () => {
      const s = await seedWorkspace();
      const all = await Promise.all(Array.from({ length: 5 }, () => postTrial(s, s.owner)));
      expect(all.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
      expect(await ledger(s)).toHaveLength(1);
    },
    'EC-PAY-13 : un deuxième espace du même compte n’a pas droit à un deuxième essai': async () => {
      const s = await seedWorkspace();
      expect((await postTrial(s, s.owner)).status).toBe(200);
      const second = await svc()
        .from('workspaces')
        .insert({ name: 'S24 second', owner_id: s.owner.id })
        .select('id')
        .single();
      expect(second.error).toBeNull();
      const secondId = second.data?.id ?? '';
      await svc()
        .from('workspace_members')
        .upsert({ workspace_id: secondId, profile_id: s.owner.id, role: 'owner' });
      const res = await postTrial(s, s.owner, { workspaceId: secondId });
      expect(res.status).toBe(403);
      expect(await codeOf(res)).toBe('trial_already_used');
      const b = await bodyOf(await getBilling(s, s.owner, secondId));
      expect(b).toMatchObject({ plan: null, trial: { available: false } });
    },
    'EC-PAY-13 : une formule prise sans essai ferme l’essai': async () => {
      const s = await seedWorkspace();
      await subscribe(s, 'pro', 'active', 1, 29);
      const res = await postTrial(s, s.owner);
      expect(res.status).toBe(403);
      expect(await codeOf(res)).toBe('trial_already_used');
    },
    'après l’essai terminé : l’essai ne redémarre pas, l’espace est verrouillé (403 workspace_locked)':
      async () => {
        const s = await seedWorkspace();
        await subscribe(s, 'starter', 'trialing', 8, -1);
        const res = await postTrial(s, s.owner);
        expect(res.status).toBe(403);
        expect(['workspace_locked', 'trial_already_used']).toContain(await codeOf(res));
      },
  },
});

describeRoute('getLedger', {
  success: async () => {
    const s = await seedWorkspace();
    await postTrial(s, s.owner);
    const res = await getLedger(s, s.owner);
    expect(res.status).toBe(200);
    const body = (await json(res)) as unknown as {
      data: Record<string, unknown>[];
      next_cursor: string | null;
    };
    expect(body.next_cursor).toBeNull();
    expect(body.data).toHaveLength(1);
    // Seulement les champs de LedgerEntry.
    expect(Object.keys(body.data[0] ?? {}).sort()).toEqual([
      'amount',
      'bucket',
      'created_at',
      'id',
      'kind',
      'reason',
    ]);
    expect(body.data[0]).toMatchObject({ bucket: 'monthly', kind: 'trial' });
  },
  unauthenticated: async () => {
    const s = await seedWorkspace();
    expect((await getLedger(s, { ...s.owner, headers: {} })).status).toBe(401);
  },
  otherWorkspace: async () => {
    const s = await seedWorkspace();
    const other = await seedWorkspace();
    expect((await getLedger(other, other.owner, '', s.workspace.id)).status).toBe(404);
  },
  forbiddenRole: async () => {
    const s = await seedWorkspace();
    for (const who of [s.editor, s.viewer]) {
      const res = await getLedger(s, who);
      expect(res.status).toBe(403);
      expect(await codeOf(res)).toBe('role_insufficient');
    }
  },
  invalidBody: async () => {
    const s = await seedWorkspace();
    expect((await getLedger(s, s.owner, '?limit=0')).status).toBe(400);
    expect((await getLedger(s, s.owner, '?limit=101')).status).toBe(400);
    expect((await getLedger(s, s.owner, '?unknown=1')).status).toBe(400);
  },
  extra: {
    'du plus récent au plus ancien, par pages, avec un curseur signé': async () => {
      const s = await seedWorkspace();
      for (const amount of [1, 2, 3]) {
        const r = await svc()
          .from('credit_ledger')
          .insert({ workspace_id: s.workspace.id, bucket: 'purchased', kind: 'purchase', amount });
        expect(r.error).toBeNull();
      }
      const first = (await json(await getLedger(s, s.owner, '?limit=2'))) as unknown as {
        data: { amount: number }[];
        next_cursor: string | null;
      };
      expect(first.data.map((e) => e.amount)).toEqual([3, 2]);
      expect(first.next_cursor).not.toBeNull();
      const second = (await json(
        await getLedger(
          s,
          s.owner,
          `?limit=2&cursor=${encodeURIComponent(first.next_cursor ?? '')}`,
        ),
      )) as unknown as { data: { amount: number }[]; next_cursor: string | null };
      expect(second.data.map((e) => e.amount)).toEqual([1]);
      expect(second.next_cursor).toBeNull();
    },
    'un curseur falsifié donne 400, un curseur d’un autre usage aussi': async () => {
      const s = await seedWorkspace();
      for (const cursor of [
        'abc',
        'abc.def',
        `${Buffer.from('{"created_at":"2026-01-01T00:00:00Z","id":"1"}').toString('base64url')}.AAAA`,
      ]) {
        const res = await getLedger(s, s.owner, `?cursor=${encodeURIComponent(cursor)}`);
        expect(res.status).toBe(400);
        expect(await codeOf(res)).toBe('validation_failed');
      }
    },
    'espace verrouillé : le propriétaire lit son registre': async () => {
      const s = await seedWorkspace();
      await subscribe(s, 'starter', 'trialing', 8, -1);
      expect((await getLedger(s, s.owner)).status).toBe(200);
    },
    'un autre espace ne voit jamais ces mouvements': async () => {
      const s = await seedWorkspace();
      await postTrial(s, s.owner);
      const other = await seedWorkspace();
      const body = (await json(await getLedger(other, other.owner))) as unknown as {
        data: unknown[];
      };
      expect(body.data).toEqual([]);
    },
  },
});

describe('idempotence : la clé n’est pas nécessaire pour l’essai', () => {
  it('une Idempotency-Key en trop ne change rien (rejeu 200)', async () => {
    const s = await seedWorkspace();
    const id = s.workspace.id;
    const key = randomUUID();
    const make = () =>
      trialRoute(
        call(
          'POST',
          `/workspaces/${id}/billing/trial`,
          { ...s.owner.headers, 'idempotency-key': key },
          {},
        ),
        ws(id),
      );
    expect((await make()).status).toBe(200);
    expect((await make()).status).toBe(200);
    expect(await ledger(s)).toHaveLength(1);
  });
});

describe('SECURITY_NOTES §2.1 et §2.5 : suspension et lecture seule de l’administration', () => {
  it('suspendu : le propriétaire LIT sa facturation et son registre (lectures), mais ne démarre pas l’essai (403 workspace_suspended)', async () => {
    const s = await seedWorkspace({ status: 'suspended' });
    expect((await getBilling(s, s.owner)).status).toBe(200);
    expect((await getLedger(s, s.owner)).status).toBe(200);
    const res = await postTrial(s, s.owner);
    expect(res.status).toBe(403);
    expect(await codeOf(res)).toBe('workspace_suspended');
    expect(await ledger(s)).toEqual([]);
  });
  it('lecture seule : lectures permises, essai refusé (403 workspace_read_only)', async () => {
    const s = await seedWorkspace({ status: 'read_only' });
    expect((await getBilling(s, s.owner)).status).toBe(200);
    expect((await getLedger(s, s.owner)).status).toBe(200);
    const res = await postTrial(s, s.owner);
    expect(res.status).toBe(403);
    expect(await codeOf(res)).toBe('workspace_read_only');
  });
});
