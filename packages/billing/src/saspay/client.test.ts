import { describe, expect, it } from 'vitest';
import { createSaspayClient, type FetchLike } from './client';

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : '';
}

const SANDBOX = 'https://sandbox-api.saspay.me/api/v1';
const LIVE = 'https://api.saspay.me/api/v1';
const KEY = 'sk_test_cle-secrete-xyz';

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
  redirect: RequestInit['redirect'];
  hasSignal: boolean;
}

function stub(handler: (call: Call) => Response | Promise<Response>): {
  fetch: FetchLike;
  calls: Call[];
} {
  const calls: Call[] = [];
  return {
    calls,
    fetch: (input, init) => {
      const raw = init?.body;
      const call: Call = {
        url: input,
        method: init?.method ?? 'GET',
        headers: Object.fromEntries(new Headers(init?.headers).entries()),
        body: typeof raw === 'string' ? (JSON.parse(raw) as unknown) : undefined,
        redirect: init?.redirect,
        hasSignal: init?.signal instanceof AbortSignal,
      };
      calls.push(call);
      return Promise.resolve(handler(call));
    },
  };
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const created = {
  id: 'c9a17e2c-4b1a-4f0e-9c3d-2a1b3c4d5e6f',
  checkout_url: 'https://pay.saspay.me/checkout/kZ2v9rT4bQxL8mNpYw==',
  status: 'PENDING',
  expires_at: '2026-12-28T10:00:00Z',
  transaction: null,
  champ_inconnu: 'toléré',
};

const input = {
  amountXaf: 7000,
  description: 'Pubeka Pro, un mois',
  customerEmail: 'awa@example.com',
  customerName: 'Awa',
  returnUrl: 'https://app.pubeka.com/abonnement/verification',
  expiresAt: new Date('2026-12-28T10:00:00.000Z'),
  paymentId: 'pay_1',
};

function client(handler: (call: Call) => Response | Promise<Response>, over = {}) {
  const s = stub(handler);
  return {
    calls: s.calls,
    saspay: createSaspayClient({ baseUrl: SANDBOX, secretKey: KEY, fetch: s.fetch, ...over }),
  };
}

describe('TR-PAY-05 : créer une session SasPay (page hébergée, une seule tentative)', () => {
  it('envoie le montant en texte, la devise XAF, les frais à la charge du client, sans aucune donnée inventée', async () => {
    const { saspay, calls } = client(() => json({ success: true, data: created, code: 201 }, 201));
    const result = await saspay.createCheckout(input);
    expect(result).toEqual({
      checkoutId: created.id,
      checkoutUrl: created.checkout_url,
      expiresAt: '2026-12-28T10:00:00.000Z',
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      url: `${SANDBOX}/checkout-sessions/`,
      method: 'POST',
      redirect: 'error',
      hasSignal: true,
      headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
      body: {
        amount: '7000.00',
        currency: 'XAF',
        description: 'Pubeka Pro, un mois',
        customer_email: 'awa@example.com',
        customer_name: 'Awa',
        return_url: 'https://app.pubeka.com/abonnement/verification',
        fee_charge_mode: 'ADD_ON',
        expires_at: '2026-12-28T10:00:00.000Z',
        metadata: { pubeka_payment_id: 'pay_1' },
      },
    });
  });

  it('lit aussi une réponse sans enveloppe (exemples de la documentation) et une expiration nulle', async () => {
    const { saspay } = client(() => json({ ...created, expires_at: null }, 201));
    expect((await saspay.createCheckout(input)).expiresAt).toBeNull();
  });

  it('EC-PAY-01 : un délai dépassé est un résultat incertain, jamais relancé', async () => {
    let calls = 0;
    const saspay = createSaspayClient({
      baseUrl: SANDBOX,
      secretKey: KEY,
      timeoutMs: 20,
      fetch: (_url, init) => {
        calls += 1;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new Error('abort'));
          });
        });
      },
    });
    await expect(saspay.createCheckout(input)).rejects.toMatchObject({ kind: 'uncertain' });
    expect(calls).toBe(1);
  });

  it('EC-PAY-01 : une coupure réseau, une réponse 5xx ou une réponse illisible sont incertaines, après un seul appel', async () => {
    for (const reply of [
      () => {
        throw new TypeError('fetch failed');
      },
      () => json({ success: false, error: { message: 'x', code: 'boom' }, code: 500 }, 500),
      () => new Response('<html>', { status: 200 }),
      () => json({ id: 'sans-url' }, 201),
      () => json({ ...created, checkout_url: 'http://pay.saspay.me/x' }, 201),
    ]) {
      const { saspay, calls } = client(reply);
      await expect(saspay.createCheckout(input)).rejects.toMatchObject({ kind: 'uncertain' });
      expect(calls).toHaveLength(1);
    }
  });

  it('un refus 4xx est certain : rien n’a été créé, le code de SasPay est gardé, jamais son message', async () => {
    const { saspay } = client(() =>
      json(
        {
          success: false,
          error: { message: 'texte libre', code: 'api_key_scope_forbidden' },
          code: 403,
        },
        403,
      ),
    );
    const error = await saspay.createCheckout(input).catch((e: unknown) => e);
    expect(error).toMatchObject({
      kind: 'rejected',
      httpStatus: 403,
      providerCode: 'api_key_scope_forbidden',
    });
    expect(messageOf(error)).not.toContain('texte libre');
  });

  it('une erreur de validation par champ n’a pas de code : refus sans code', async () => {
    const { saspay } = client(() =>
      json({ success: false, error: { amount: ['invalide'] }, code: 400 }, 400),
    );
    await expect(saspay.createCheckout(input)).rejects.toMatchObject({
      kind: 'rejected',
      httpStatus: 400,
    });
  });

  it('429 : trop de requêtes, rien n’a été créé', async () => {
    const { saspay } = client(() => json({ message: 'trop', code: 'throttled' }, 429));
    await expect(saspay.createCheckout(input)).rejects.toMatchObject({ kind: 'rate_limited' });
  });

  it('refuse un montant qui n’est pas un entier positif avant tout appel', async () => {
    const { saspay, calls } = client(() => json(created, 201));
    await expect(saspay.createCheckout({ ...input, amountXaf: 70.5 })).rejects.toThrow(RangeError);
    expect(calls).toHaveLength(0);
  });
});

describe('TR-SEC-05 : le client refait la garde d’adresse avant tout appel', () => {
  it.each([
    ['clé de test vers l’adresse réelle', LIVE, 'sk_test_x'],
    ['clé réelle vers l’adresse de test', SANDBOX, 'sk_live_x'],
    ['http', 'http://sandbox-api.saspay.me/api/v1', 'sk_test_x'],
    ['adresse imitée', 'https://sandbox-api.saspay.me.evil.example/api/v1', 'sk_test_x'],
    ['identifiants dans l’adresse', 'https://a:b@sandbox-api.saspay.me/api/v1', 'sk_test_x'],
    ['autre chemin', 'https://sandbox-api.saspay.me/api/v2', 'sk_test_x'],
    ['clé inconnue', SANDBOX, 'cle-sans-prefixe'],
  ])('refuse : %s', async (_name, baseUrl, secretKey) => {
    const s = stub(() => json(created, 201));
    const saspay = createSaspayClient({ baseUrl, secretKey, fetch: s.fetch });
    const error = await saspay.createCheckout(input).catch((e: unknown) => e);
    expect(error).toMatchObject({ kind: 'config' });
    expect(s.calls).toHaveLength(0);
    const text = `${messageOf(error)}${JSON.stringify(error)}`;
    expect(text).not.toContain(secretKey);
    expect(text).not.toContain('evil.example');
  });

  it('accepte la paire réelle : adresse réelle et clé réelle', async () => {
    const s = stub(() => json(created, 201));
    const saspay = createSaspayClient({ baseUrl: LIVE, secretKey: 'sk_live_x', fetch: s.fetch });
    await saspay.createCheckout(input);
    expect(s.calls[0]?.url).toBe(`${LIVE}/checkout-sessions/`);
  });

  it('la clé ne figure dans aucune erreur, même quand SasPay répond avec elle', async () => {
    const { saspay } = client(() => json({ message: KEY, code: 'echo' }, 401));
    const error = await saspay.verifyTransaction('tx_1').catch((e: unknown) => e);
    expect(`${messageOf(error)}${JSON.stringify(error)}`).not.toContain(KEY);
  });
});

describe('TR-PAY-05 : relire une session et une transaction chez SasPay', () => {
  it('lit le statut d’une session payée et sa transaction', async () => {
    const { saspay, calls } = client(() =>
      json({
        id: 's1',
        slug: 'x',
        status: 'PAID',
        transaction_id: 't1',
        transaction_status: 'SUCCESS',
        transaction_reference: 'r1',
      }),
    );
    expect(await saspay.getCheckoutStatus('s1')).toEqual({
      checkoutId: 's1',
      status: 'PAID',
      transactionId: 't1',
      transactionStatus: 'SUCCESS',
    });
    expect(calls[0]).toMatchObject({
      method: 'GET',
      url: `${SANDBOX}/checkout-sessions/s1/status/`,
    });
  });

  it('lit une session en attente sans transaction (champs nuls ou absents)', async () => {
    const { saspay } = client(() =>
      json({
        success: true,
        data: { id: 's1', status: 'PENDING', transaction_id: null },
        code: 200,
      }),
    );
    expect(await saspay.getCheckoutStatus('s1')).toEqual({
      checkoutId: 's1',
      status: 'PENDING',
      transactionId: null,
      transactionStatus: null,
    });
  });

  it('lit une transaction : montants en entiers, devise et mode de frais relus', async () => {
    const { saspay, calls } = client(() =>
      json({
        id: 't1',
        status: 'SUCCESS',
        requested_amount: '7000.00',
        client_fee: '175.00',
        debited_amount: '7175.00',
        net_amount: '7000.00',
        currency: 'XAF',
        fee_charge_mode: 'ADD_ON',
        network: 'peu importe',
      }),
    );
    expect(await saspay.verifyTransaction('t1')).toEqual({
      transactionId: 't1',
      status: 'SUCCESS',
      requestedAmount: 7000,
      debitedAmount: 7175,
      currency: 'XAF',
      feeChargeMode: 'ADD_ON',
    });
    expect(calls[0]?.url).toBe(`${SANDBOX}/payments/t1/verify/`);
  });

  it('un mode de frais absent ou vide est nul ; un montant à centimes reste non entier', async () => {
    const { saspay } = client(() =>
      json({
        id: 't1',
        status: 'PENDING',
        requested_amount: '7000.00',
        debited_amount: '7237.50',
        currency: 'XAF',
        fee_charge_mode: '',
      }),
    );
    const tx = await saspay.verifyTransaction('t1');
    expect(tx.feeChargeMode).toBeNull();
    expect(Number.isInteger(tx.debitedAmount)).toBe(false);
  });

  it('EC-PAY-01 : 404 est « inconnu », un statut ou un montant hors forme est « réponse invalide », une panne est « indisponible »', async () => {
    await expect(
      client(() => json({ message: 'x', code: 'not_found' }, 404)).saspay.getCheckoutStatus('s'),
    ).rejects.toMatchObject({ kind: 'not_found' });
    await expect(
      client(() => json({ id: 's', status: 'AUTRE' })).saspay.getCheckoutStatus('s'),
    ).rejects.toMatchObject({ kind: 'invalid_response' });
    await expect(
      client(() =>
        json({
          id: 't',
          status: 'SUCCESS',
          requested_amount: 'abc',
          debited_amount: '1.00',
          currency: 'XAF',
        }),
      ).saspay.verifyTransaction('t'),
    ).rejects.toMatchObject({ kind: 'invalid_response' });
    await expect(
      client(() => new Response('', { status: 503 })).saspay.verifyTransaction('t'),
    ).rejects.toMatchObject({ kind: 'unavailable' });
    await expect(
      client(() => {
        throw new TypeError('fetch failed');
      }).saspay.verifyTransaction('t'),
    ).rejects.toMatchObject({ kind: 'unavailable' });
    await expect(
      client(() => json({ message: 'x', code: 'c' }, 401)).saspay.verifyTransaction('t'),
    ).rejects.toMatchObject({ kind: 'rejected', httpStatus: 401 });
  });

  it('refuse un identifiant qui ressemble à un chemin (jamais placé tel quel dans l’adresse)', async () => {
    const s = stub(() => json({}));
    const saspay = createSaspayClient({ baseUrl: SANDBOX, secretKey: KEY, fetch: s.fetch });
    await expect(saspay.getCheckoutStatus('../../payouts')).rejects.toMatchObject({
      kind: 'rejected',
    });
    expect(s.calls).toHaveLength(0);
  });
});

describe('EC-PAY-02 : annuler une session', () => {
  it('annule une session en attente', async () => {
    const { saspay, calls } = client(() => json({ id: 's1', status: 'CANCELLED' }));
    expect(await saspay.cancelCheckout('s1')).toEqual({ cancelled: true });
    expect(calls[0]).toMatchObject({
      method: 'POST',
      url: `${SANDBOX}/checkout-sessions/s1/cancel/`,
    });
  });

  it('une session déjà payée (409 not_pending) ou expirée (410) n’est pas annulée : à relire', async () => {
    expect(
      await client(() =>
        json({ message: "Session déjà 'PAID'.", code: 'not_pending' }, 409),
      ).saspay.cancelCheckout('s1'),
    ).toEqual({ cancelled: false });
    expect(
      await client(() => json({ message: 'expirée', code: 'gone' }, 410)).saspay.cancelCheckout(
        's1',
      ),
    ).toEqual({ cancelled: false });
  });

  it('un autre conflit, une session inconnue et une panne sont des erreurs', async () => {
    await expect(
      client(() => json({ message: 'x', code: 'autre' }, 409)).saspay.cancelCheckout('s1'),
    ).rejects.toMatchObject({ kind: 'rejected' });
    await expect(
      client(() => json({ message: 'x', code: 'not_found' }, 404)).saspay.cancelCheckout('s1'),
    ).rejects.toMatchObject({ kind: 'not_found' });
    await expect(
      client(() => new Response('', { status: 500 })).saspay.cancelCheckout('s1'),
    ).rejects.toMatchObject({ kind: 'unavailable' });
  });
});
