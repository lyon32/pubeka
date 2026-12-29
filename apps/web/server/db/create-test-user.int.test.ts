// `createTestUser` ouvre sa session sans CAPTCHA : les tests d'intégration ne dépendent pas d'Internet
// (TESTING §2.5). Supabase Auth vérifie le jeton CAPTCHA auprès de Cloudflare à `/token`, pas à `/verify`
// ni à `/admin`.
import { createTestUser } from '@pubeka/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';

describe('createTestUser : session sans CAPTCHA (TESTING §2.5)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('n’appelle jamais /auth/v1/token et rend une session utilisable', async () => {
    const real = globalThis.fetch;
    const urls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      urls.push(input instanceof Request ? input.url : String(input));
      return real(input, init);
    });

    const user = await createTestUser({ label: 'sans-captcha' });

    expect(urls.filter((url) => url.includes('/auth/v1/token'))).toEqual([]);
    expect(urls.some((url) => url.includes('/auth/v1/verify'))).toBe(true);
    expect(user.accessToken.split('.')).toHaveLength(3);
    expect(user.headers.authorization).toBe(`Bearer ${user.accessToken}`);
    expect(user.cookie).toMatch(/^sb-[^=]+-auth-token=base64-/);
    const me = await user.db.auth.getUser(user.accessToken);
    expect(me.data.user?.id).toBe(user.id);
  });
});
