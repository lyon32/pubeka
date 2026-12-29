// Accords des textes de Pages, de membres et de publicités avec 0, 1 et plusieurs (singulier au singulier), en FR et en EN.
import { createTranslator } from 'next-intl';
import { describe, expect, it } from 'vitest';
import { messagesFor, type Locale } from '@pubeka/i18n';

function say(locale: Locale, ns: string, id: string, values: Record<string, number>): string {
  const messages = messagesFor(locale);
  const t = createTranslator({ locale, messages, namespace: ns } as never) as unknown as (
    key: string,
    vars: Record<string, number>,
  ) => string;
  return t(id, values);
}

describe('accords singulier et pluriel', () => {
  it('Pages : une seule Page permise, « celle que tu veux utiliser »', () => {
    const ns = 'meta.pages.change';
    expect(say('fr', ns, 'body', { limit: 1 })).toBe(
      'Ta formule permet 1 Page active. Choisis celle que tu veux utiliser.',
    );
    expect(say('fr', ns, 'body', { limit: 3 })).toContain('3 Pages actives. Choisis celles');
    expect(say('en', ns, 'body', { limit: 1 })).toBe(
      'Your plan allows 1 active Page. Choose the one you want to use.',
    );
    expect(say('en', ns, 'body', { limit: 3 })).toContain('3 active Pages. Choose the ones');
  });

  it('publicités en pause : « la relancer » avec 1, « les relancer » avec plusieurs', () => {
    const ns = 'meta.pages.pause';
    expect(say('fr', ns, 'paused', { count: 1 })).toBe(
      '1 publicité est en pause. Tu pourras la relancer toi-même.',
    );
    expect(say('fr', ns, 'paused', { count: 2 })).toBe(
      '2 publicités sont en pause. Tu pourras les relancer toi-même.',
    );
    expect(say('en', ns, 'paused', { count: 1 })).toBe(
      '1 ad is paused. You can relaunch it yourself.',
    );
    expect(say('en', ns, 'paused', { count: 2 })).toBe(
      '2 ads are paused. You can relaunch them yourself.',
    );
  });

  it('déconnexion : une publicité qui tourne encore se « l’arrête », plusieurs « les arrêter »', () => {
    const ns = 'meta.connection.leave';
    expect(say('fr', ns, 'left_body', { count: 1 })).toContain('ne peut plus l’arrêter');
    expect(say('fr', ns, 'left_body', { count: 2 })).toContain('ne peut plus les arrêter');
    expect(say('fr', ns, 'live_body', { count: 1 })).toContain('Mets-la en pause');
    expect(say('en', ns, 'left_body', { count: 1 })).toContain('can no longer stop it');
    expect(say('en', ns, 'live_body', { count: 2 })).toContain('Pause them first');
  });
});
