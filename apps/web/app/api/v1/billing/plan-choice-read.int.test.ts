// Lecture du choix « ce que je garde » (GET /plan-choice) : permise au propriétaire d'un espace VERROUILLÉ, c'est là qu'on paie.
// `GET /pages` et `GET /members` restent fermées à ce même espace. VRAIE base locale, FAUX SasPay, aucun appel à un fournisseur.
import { randomBytes, randomUUID } from 'node:crypto';
import { sharedFakeSaspay } from '@pubeka/core';
import {
  describeRoute,
  na,
  seedWorkspace,
  testServiceClient,
  type SeededWorkspace,
} from '@pubeka/testing';
import { beforeEach, describe, expect, it } from 'vitest';
import { resetRateLimits } from '../campaigns/int-support';
import { APP, call, json, ws } from '../meta/int-support';
import { POST as checkoutRoute } from '../workspaces/[workspaceId]/checkout/route';
import { GET as membersRoute } from '../workspaces/[workspaceId]/members/route';
import { GET as pagesRoute } from '../workspaces/[workspaceId]/pages/route';
import { GET as planChoiceRoute } from '../workspaces/[workspaceId]/plan-choice/route';
import { POST as webhookRoute } from '../webhooks/saspay/route';

const SECRET = `whsec_test_${randomBytes(16).toString('hex')}`;
process.env.SASPAY_WEBHOOK_SECRET = SECRET;

const DAY = 86_400_000;
const svc = () => testServiceClient();
const saspay = sharedFakeSaspay();
type Who = SeededWorkspace['owner'];

beforeEach(async () => {
  await resetRateLimits();
});

async function subscribe(
  s: SeededWorkspace,
  plan: 'starter' | 'pro',
  endsInDays: number,
): Promise<void> {
  await svc().from('subscriptions').delete().eq('workspace_id', s.workspace.id);
  const end = Date.now() + endsInDays * DAY;
  const r = await svc()
    .from('subscriptions')
    .insert({
      workspace_id: s.workspace.id,
      plan_code: plan,
      status: 'active',
      period_start: new Date(end - 30 * DAY).toISOString(),
      period_end: new Date(end).toISOString(),
    });
  expect(r.error).toBeNull();
}

async function addPages(s: SeededWorkspace, n: number, active = true): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i += 1) {
    const r = await svc()
      .from('pages')
      .insert({
        workspace_id: s.workspace.id,
        meta_page_id: String(400_000_000_000 + Math.floor(Math.random() * 1e9)),
        name: `Page ${randomUUID().slice(0, 4)}`,
        active,
      })
      .select('id')
      .single();
    expect(r.error).toBeNull();
    if (r.data === null) throw new Error('préparation : Page non créée');
    ids.push(r.data.id);
  }
  return ids;
}

const getChoice = (s: SeededWorkspace, who: Who, workspaceId = s.workspace.id) =>
  planChoiceRoute(
    call('GET', `/workspaces/${workspaceId}/plan-choice`, who.headers),
    ws(workspaceId),
  );

interface ChoiceBody {
  pages: { id: string; name: string; lost: boolean }[];
  members: { profile_id: string; name?: string; email: string; role: string }[];
}
async function choiceOf(res: Response): Promise<ChoiceBody> {
  return (await json(res)) as unknown as ChoiceBody;
}

describeRoute('getPlanChoice', {
  success: async () => {
    const s = await seedWorkspace();
    const [a, b] = await addPages(s, 2, true);
    await addPages(s, 1, false);
    const res = await getChoice(s, s.owner);
    expect(res.status).toBe(200);
    const body = await choiceOf(res);
    // Seulement les Pages ACTIVES (aucune n'est perdue ici), seulement `id`, `lost` et `name`.
    expect(body.pages.map((p) => p.id).sort()).toEqual([a, b].sort());
    for (const page of body.pages) expect(Object.keys(page).sort()).toEqual(['id', 'lost', 'name']);
    expect(body.pages.every((p) => !p.lost)).toBe(true);
    expect(body.members.map((m) => m.profile_id).sort()).toEqual(
      [s.owner.id, s.editor.id, s.viewer.id].sort(),
    );
    expect(body.members.filter((m) => m.role === 'owner').map((m) => m.profile_id)).toEqual([
      s.owner.id,
    ]);
    for (const member of body.members) {
      expect(
        Object.keys(member).every((k) => ['profile_id', 'name', 'email', 'role'].includes(k)),
      ).toBe(true);
    }
  },
  unauthenticated: async () => {
    const s = await seedWorkspace();
    expect((await getChoice(s, { ...s.owner, headers: {} })).status).toBe(401);
  },
  otherWorkspace: async () => {
    const s = await seedWorkspace();
    const other = await seedWorkspace();
    expect((await getChoice(other, other.owner, s.workspace.id)).status).toBe(404);
  },
  forbiddenRole: async () => {
    const s = await seedWorkspace();
    for (const who of [s.editor, s.viewer]) {
      const res = await getChoice(s, who);
      expect(res.status).toBe(403);
      expect((await json(res)).code).toBe('role_insufficient');
    }
  },
  invalidBody: na('GET sans corps ni paramètre'),
  extra: {
    'EC-META-03 : une Page perdue chez Meta est listée avec lost: true (grisée), sans rendre le choix obligatoire ni compter dans le nombre de Pages':
      async () => {
        const s = await seedWorkspace();
        await subscribe(s, 'starter', 20);
        const [kept] = await addPages(s, 1, true);
        const [gone] = await addPages(s, 1, false);
        await svc()
          .from('pages')
          .update({ lost_at: new Date().toISOString() })
          .eq('id', gone ?? '');
        const body = await choiceOf(await getChoice(s, s.owner));
        expect(body.pages.map((p) => [p.id, p.lost]).sort()).toEqual(
          [
            [kept, false],
            [gone, true],
          ].sort(),
        );
        // Starter permet 1 Page et 1 seule est ACTIVE : passer à Starter ne demande aucun choix (la Page perdue ne compte pas).
        const res = await checkoutRoute(
          call(
            'POST',
            `/workspaces/${s.workspace.id}/checkout`,
            { ...s.owner.headers, 'idempotency-key': randomUUID() },
            { purpose: 'subscription', plan_code: 'starter' },
          ),
          ws(s.workspace.id),
        );
        const refusal = res.status === 402 ? await json(res) : {};
        const meta = (refusal.meta ?? {}) as { pages_choice_required?: boolean; pages?: number };
        expect(meta.pages_choice_required ?? false).toBe(false);
        expect(meta.pages ?? 1).toBe(1);
      },
    'espace VERROUILLÉ : le propriétaire lit son choix (200) ; GET /pages et GET /members restent refusées (403 workspace_locked)':
      async () => {
        const s = await seedWorkspace();
        await addPages(s, 3, true);
        await subscribe(s, 'starter', -10);
        const res = await getChoice(s, s.owner);
        expect(res.status).toBe(200);
        expect((await choiceOf(res)).pages).toHaveLength(3);
        const pages = await pagesRoute(
          call('GET', `/workspaces/${s.workspace.id}/pages`, s.owner.headers),
          ws(s.workspace.id),
        );
        expect(pages.status).toBe(403);
        expect((await json(pages)).code).toBe('workspace_locked');
        const members = await membersRoute(
          call('GET', `/workspaces/${s.workspace.id}/members`, s.owner.headers),
          ws(s.workspace.id),
        );
        expect(members.status).toBe(403);
        expect((await json(members)).code).toBe('workspace_locked');
      },
    'espace VERROUILLÉ : un éditeur reste refusé (403 role_insufficient)': async () => {
      const s = await seedWorkspace();
      await subscribe(s, 'starter', -10);
      const res = await getChoice(s, s.editor);
      expect(res.status).toBe(403);
      expect((await json(res)).code).toBe('role_insufficient');
    },
    'délai de grâce : le propriétaire lit son choix (200)': async () => {
      const s = await seedWorkspace();
      await addPages(s, 2, true);
      await subscribe(s, 'pro', -1);
      const res = await getChoice(s, s.owner);
      expect(res.status).toBe(200);
      expect((await choiceOf(res)).pages).toHaveLength(2);
    },
  },
});

describe('EC-CAMP-03, EC-TEAM-07 : de bout en bout, espace verrouillé', () => {
  it('3 Pages et 3 membres : lecture du choix, paiement Starter avec les identifiants lus, faux SasPay confirme : 1 Page, 1 membre, espace actif', async () => {
    const s = await seedWorkspace();
    const pageIds = await addPages(s, 3, true);
    await subscribe(s, 'pro', -10);

    const read = await choiceOf(await getChoice(s, s.owner));
    expect(read.pages).toHaveLength(3);
    expect(read.members).toHaveLength(3);
    const keepPage = read.pages[0]?.id;
    expect(keepPage !== undefined && pageIds.includes(keepPage)).toBe(true);
    if (keepPage === undefined) throw new Error('préparation : choix vide');

    // Starter permet 1 Page et 1 personne : le propriétaire seul, donc aucun autre membre n'est gardé.
    const res = await checkoutRoute(
      call(
        'POST',
        `/workspaces/${s.workspace.id}/checkout`,
        { ...s.owner.headers, 'idempotency-key': randomUUID() },
        {
          purpose: 'subscription',
          plan_code: 'starter',
          keep_page_ids: [keepPage],
          keep_member_ids: [],
        },
      ),
      ws(s.workspace.id),
    );
    expect(res.status).toBe(201);
    const paymentId = String((await json(res)).payment_id);
    const row = await svc()
      .from('payments')
      .select('provider_checkout_id')
      .eq('id', paymentId)
      .single();
    const checkoutId = row.data?.provider_checkout_id;
    if (checkoutId === undefined || checkoutId === null)
      throw new Error('préparation : session absente');
    saspay.pay(checkoutId, 'success');
    const hook = saspay.signedWebhook(checkoutId, { secret: SECRET });
    const confirmed = await webhookRoute(
      new Request(`${APP}/api/v1/webhooks/saspay`, {
        method: 'POST',
        headers: { ...hook.headers },
        body: hook.body,
      }),
    );
    expect(confirmed.status).toBe(200);

    const pages = await svc()
      .from('pages')
      .select('id')
      .eq('workspace_id', s.workspace.id)
      .eq('active', true);
    expect((pages.data ?? []).map((p) => p.id)).toEqual([keepPage]);
    const members = await svc()
      .from('workspace_members')
      .select('profile_id')
      .eq('workspace_id', s.workspace.id);
    expect((members.data ?? []).map((m) => m.profile_id)).toEqual([s.owner.id]);
    const sub = await svc()
      .from('subscriptions')
      .select('plan_code, status, period_end')
      .eq('workspace_id', s.workspace.id)
      .eq('plan_code', 'starter')
      .single();
    expect(sub.error).toBeNull();
    expect(sub.data).toMatchObject({ plan_code: 'starter', status: 'active' });
    expect(Date.parse(sub.data?.period_end ?? '')).toBeGreaterThan(Date.now());
    // L'espace n'est plus verrouillé : la lecture ordinaire des Pages répond.
    const unlocked = await pagesRoute(
      call('GET', `/workspaces/${s.workspace.id}/pages`, s.owner.headers),
      ws(s.workspace.id),
    );
    expect(unlocked.status).toBe(200);
  });
});
