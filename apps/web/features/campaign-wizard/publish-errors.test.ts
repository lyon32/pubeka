// Refus de publication liés au visuel (APPFLOW §8.4 et §8.6) : chaque code du serveur devient un cas d'écran précis.
import { describe, expect, it } from 'vitest';
import { ApiError, ApiTimeoutError, type ApiProblem } from '../../lib/api';
import { failureFrom, failureFromRecord } from './publish-errors';

type ProblemCode = ApiProblem['code'];
const problem = (code: ProblemCode, status: number, meta: Record<string, unknown> = {}) =>
  new ApiError(status, { type: 'x', title: code, status, code, request_id: 'req_T', meta });

describe('Publication : aucune réponse du serveur (EC-META-05)', () => {
  it('le délai dépassé donne « pas de réponse » : résultat incertain, jamais « a échoué »', () => {
    expect(failureFrom(new ApiTimeoutError(true))).toEqual({ kind: 'no_answer' });
  });
});

describe('Publication : visuel inutilisable', () => {
  it.each(['render_missing', 'text_overflow'] as const)(
    'validation_failed visual_unusable (%s) : un cas dédié, avec le visuel en cause',
    (defect) => {
      const failure = failureFrom(
        problem('validation_failed', 400, {
          reason: 'visual_unusable',
          defect,
          visual_id: 'v-1',
        }),
      );
      expect(failure).toEqual({ kind: 'visual_unusable', defect, visualId: 'v-1' });
    },
  );

  it('visual_required : jamais le message « Ajoute une photo » du serveur', () => {
    expect(failureFrom(problem('validation_failed', 400, { reason: 'visual_required' }))).toEqual({
      kind: 'visual_required',
    });
  });

  it('410 gone d’un visuel IA : cas distinct de la photo expirée', () => {
    expect(
      failureFrom(
        problem('gone', 410, { reason: 'visual_expired', visual_id: 'v-1', source_id: null }),
      ),
    ).toEqual({ kind: 'ai_visual_expired' });
    expect(
      failureFrom(
        problem('gone', 410, { reason: 'visual_expired', source_id: 's-1', visual_id: null }),
      ),
    ).toEqual({ kind: 'visual_expired' });
  });

  it('échec enregistré par la tâche : la raison « visual_… » est lue', () => {
    expect(failureFromRecord({ code: 'validation_failed', reason: 'visual_required' })).toEqual({
      kind: 'visual_required',
    });
  });
});

describe('Publication : quota de campagnes (S24)', () => {
  it('campaign_quota_reached : formule à proposer et chiffres lus dans meta', () => {
    expect(
      failureFrom(
        problem('campaign_quota_reached', 402, {
          upgrade_to: 'pro',
          campaigns_used: 2,
          campaigns_limit: 2,
        }),
      ),
    ).toEqual({
      kind: 'quota',
      quota: { reason: 'reached', used: 2, limit: 2, upgradeTo: 'pro' },
    });
  });

  it('trial_not_started : ni essai ni formule ; upgrade_to null ou inconnu : aucune formule', () => {
    expect(
      failureFrom(
        problem('campaign_quota_reached', 402, {
          reason: 'trial_not_started',
          upgrade_to: 'starter',
        }),
      ).quota,
    ).toMatchObject({ reason: 'trial_not_started', upgradeTo: 'starter' });
    expect(
      failureFrom(problem('campaign_quota_reached', 402, { upgrade_to: null })).quota?.upgradeTo,
    ).toBeNull();
    expect(
      failureFrom(problem('campaign_quota_reached', 402, { upgrade_to: 'platinum' })).quota
        ?.upgradeTo,
    ).toBeNull();
  });
});

describe('EC-META-06 : Page sans droit de publicité', () => {
  it('409 conflict page_no_ads_right → un cas d’écran dédié, avec la route et l’enregistrement de la tâche', () => {
    expect(failureFrom(problem('conflict', 409, { reason: 'page_no_ads_right' }))).toEqual({
      kind: 'page_no_ads_right',
    });
    expect(failureFromRecord({ code: 'conflict', reason: 'page_no_ads_right' })).toEqual({
      kind: 'page_no_ads_right',
    });
    expect(failureFromRecord({ code: 'conflict', reason: 'page_lost' })).toEqual({
      kind: 'page_lost',
    });
  });
});
