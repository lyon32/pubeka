import { describe, expect, it } from 'vitest';
import { parseFalWebhookBody, parseHiggsfieldWebhookBody } from './webhook-body';

// Charges recopiées de la documentation officielle (fal : webhooks ; Higgsfield : webhooks).
const falOk = {
  request_id: '123e4567-e89b-12d3-a456-426614174000',
  gateway_request_id: '123e4567-e89b-12d3-a456-426614174000',
  status: 'OK',
  payload: {
    images: [
      {
        url: 'https://url.to/image.png',
        content_type: 'image/png',
        file_name: 'image.png',
        width: 1024,
      },
    ],
    seed: 196619188014358660,
  },
};
const hfImage = {
  request_id: '9417a243-e457-4075-895b-b68f3cda5303',
  status: 'completed',
  error: null,
  expires_at: '2026-10-31T12:05:12.481Z',
  payload: {
    images: [{ url: 'https://cdn.example.com/generated-image.jpg', content_type: 'image/jpeg' }],
  },
};

describe('corps de webhook fal vers résultat neutre (TR-MED-10, EC-CRED-04)', () => {
  it('lit un succès avec ses URL', () => {
    expect(parseFalWebhookBody(JSON.stringify(falOk))).toEqual({
      requestId: falOk.request_id,
      result: {
        kind: 'succeeded',
        files: [{ url: 'https://url.to/image.png', contentType: 'image/png' }],
      },
    });
  });

  it('lit une vidéo (forme `video.url`, NON vérifiée dans la doc fal)', () => {
    const body = { ...falOk, payload: { video: { url: 'https://v.fal.media/a.mp4' } } };
    expect(parseFalWebhookBody(JSON.stringify(body))?.result).toEqual({
      kind: 'succeeded',
      files: [{ url: 'https://v.fal.media/a.mp4', contentType: null }],
    });
  });

  it('EC-CRED-04 une erreur de politique de contenu est nsfw, pas un échec', () => {
    const body = {
      request_id: 'r1',
      status: 'ERROR',
      error: 'texte du fournisseur qui ne doit jamais être gardé',
      payload: { detail: [{ type: 'content_policy_violation', msg: 'x', loc: ['body'] }] },
    };
    expect(parseFalWebhookBody(JSON.stringify(body))).toEqual({
      requestId: 'r1',
      result: { kind: 'nsfw' },
    });
  });

  it('une autre erreur est un échec neutre, sans le message du fournisseur', () => {
    const body = {
      request_id: 'r1',
      status: 'ERROR',
      error: 'Invalid status code: 422',
      payload: { detail: [{ type: 'value_error.missing', msg: 'field required' }] },
    };
    const parsed = parseFalWebhookBody(JSON.stringify(body));
    expect(parsed).toEqual({ requestId: 'r1', result: { kind: 'failed' } });
    expect(JSON.stringify(parsed)).not.toContain('Invalid status');
  });

  it('un succès sans fichier (payload nul) est un échec', () => {
    const body = {
      request_id: 'r1',
      status: 'OK',
      payload: null,
      payload_error: 'non sérialisable',
    };
    expect(parseFalWebhookBody(JSON.stringify(body))?.result).toEqual({ kind: 'failed' });
  });

  it('refuse ce qui n’est pas notre enveloppe', () => {
    for (const raw of [
      'pas du json',
      '{}',
      '[]',
      '{"request_id":"","status":"OK"}',
      '{"request_id":"r","status":"WAT"}',
    ]) {
      expect(parseFalWebhookBody(raw)).toBeNull();
    }
  });

  it('refuse une URL qui n’est pas https', () => {
    const body = { ...falOk, payload: { images: [{ url: 'http://x/a.png' }] } };
    expect(parseFalWebhookBody(JSON.stringify(body))?.result).toEqual({ kind: 'failed' });
  });
});

describe('corps de webhook Higgsfield vers résultat neutre (TR-MED-10, EC-CRED-04)', () => {
  it('lit une image terminée', () => {
    expect(parseHiggsfieldWebhookBody(JSON.stringify(hfImage))).toEqual({
      requestId: hfImage.request_id,
      result: {
        kind: 'succeeded',
        files: [{ url: 'https://cdn.example.com/generated-image.jpg', contentType: 'image/jpeg' }],
      },
    });
  });

  it('lit une vidéo terminée', () => {
    const body = {
      request_id: 'r1',
      status: 'completed',
      error: null,
      payload: {
        video: { url: 'https://cdn.example.com/generated-video.mp4', content_type: 'video/mp4' },
      },
    };
    expect(parseHiggsfieldWebhookBody(JSON.stringify(body))?.result).toEqual({
      kind: 'succeeded',
      files: [{ url: 'https://cdn.example.com/generated-video.mp4', contentType: 'video/mp4' }],
    });
  });

  it('EC-CRED-04 nsfw est nsfw, failed est failed, sans le texte du fournisseur', () => {
    const nsfw = parseHiggsfieldWebhookBody(
      '{"request_id":"r1","status":"nsfw","error":null,"payload":null}',
    );
    const failed = parseHiggsfieldWebhookBody(
      '{"request_id":"r1","status":"failed","error":"Generation failed","payload":null}',
    );
    expect(nsfw?.result).toEqual({ kind: 'nsfw' });
    expect(failed?.result).toEqual({ kind: 'failed' });
    expect(JSON.stringify(failed)).not.toContain('Generation failed');
  });

  it('refuse un état non terminal, une enveloppe fausse ou un JSON illisible', () => {
    for (const raw of [
      '{"request_id":"r1","status":"queued","payload":null}',
      '{"request_id":"r1","status":"canceled","payload":null}',
      '{"status":"completed"}',
      'x',
    ]) {
      expect(parseHiggsfieldWebhookBody(raw)).toBeNull();
    }
  });

  it('un terminé sans fichier est un échec', () => {
    const raw = '{"request_id":"r1","status":"completed","error":null,"payload":{"images":[]}}';
    expect(parseHiggsfieldWebhookBody(raw)?.result).toEqual({ kind: 'failed' });
  });
});
