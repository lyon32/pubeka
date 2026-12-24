import { describe, expect, it } from 'vitest';
import { FakeClient } from '../fake-client.test-helper';
import { createGenerationDb } from './supabase-adapters';

const reply = (data: unknown) => ({ data, error: null });

describe('createGenerationDb (lectures de tables)', () => {
  it('getJob filtre par espace et traduit la ligne', async () => {
    const svc = new FakeClient().reply(
      reply({
        id: 'j',
        workspace_id: 'w',
        page_id: null,
        capability: 'c1_text_to_image',
        model_id: 'fal:x',
        level: 'standard',
        duration_s: null,
        count: 3,
        credits_reserved: 12,
        status: 'queued',
        queued_at: '2026-10-10T09:00:00Z',
        started_at: null,
        fallback_offered: false,
        fallback_accepted: false,
        error: null,
      }),
    );
    const job = await createGenerationDb(svc.asService()).getJob('j', 'w');
    expect(job).toMatchObject({ id: 'j', workspaceId: 'w', status: 'queued', count: 3 });
    expect(job?.queuedAt).toEqual(new Date('2026-10-10T09:00:00Z'));
    expect(svc.calls[0]?.ops).toContainEqual(['eq', 'workspace_id', 'w']);
  });

  it('getJob : autre espace = null', async () => {
    const svc = new FakeClient().reply(reply(null));
    expect(await createGenerationDb(svc.asService()).getJob('j', 'autre')).toBeNull();
  });

  it('getModel assemble le modèle et son niveau ; fournisseur inconnu = null', async () => {
    const svc = new FakeClient().reply(
      reply({
        id: 'fal:x',
        provider_code: 'fal',
        endpoint: 'o/a',
        display_name: 'X',
        capabilities: ['c1_text_to_image'],
        status: 'active',
        max_references: 2,
      }),
      reply({
        unit: 'image',
        cost_usd: 0.05,
        credits: 4,
        credits_by_duration: null,
        durations_allowed: null,
        provider_params: { promptField: 'p' },
      }),
    );
    expect(await createGenerationDb(svc.asService()).getModel('fal:x', 'standard')).toMatchObject({
      providerCode: 'fal',
      endpoint: 'o/a',
      level: { unit: 'image', costUsd: 0.05, credits: 4 },
    });
    const bad = new FakeClient().reply(
      reply({
        id: 'z',
        provider_code: 'inconnu',
        endpoint: '',
        display_name: '',
        capabilities: [],
        status: 'active',
        max_references: 0,
      }),
    );
    expect(await createGenerationDb(bad.asService()).getModel('z', 'standard')).toBeNull();
  });

  it('creditsRefunded additionne les libérations du registre', async () => {
    const svc = new FakeClient().reply(
      reply({ ledger_key: 'k' }),
      reply([{ amount: 4 }, { amount: 8 }]),
    );
    expect(await createGenerationDb(svc.asService()).creditsRefunded('j', 'w')).toBe(12);
  });
});
