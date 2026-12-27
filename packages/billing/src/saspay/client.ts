// Client HTTP de SasPay au-dessus de `fetch` (CONVENTIONS §3.3). Documentation : https://docs.saspay.me/api-reference/introduction
// Règles : l'adresse choisit l'environnement, donc la paire adresse-clé est contrôlée AVANT CHAQUE appel (défense en profondeur après
// la garde de démarrage) ; la création n'est JAMAIS relancée (SasPay ne connaît pas `Idempotency-Key` ici : un résultat incertain est
// une erreur typée) ; chaque appel a un délai maximal ; la clé, les adresses et les corps de réponse ne figurent dans aucune erreur.
import { isExactUrl, SASPAY_LIVE_URL, SASPAY_SANDBOX_URL } from '@pubeka/shared';
import { toDecimalText } from './amount';
import {
  parseCheckoutStatus,
  parseCreatedCheckout,
  parseVerifiedTransaction,
  unwrapEnvelope,
  type Parsed,
} from './schemas';
import {
  SaspayError,
  type CheckoutStatusReading,
  type CreatedCheckout,
  type CreateCheckoutInput,
  type SaspayPort,
  type VerifiedTransaction,
} from './types';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface SaspayClientOptions {
  readonly baseUrl: string;
  readonly secretKey: string;
  readonly fetch?: FetchLike;
  /** Délai maximal d'un appel, en millisecondes (15 s par défaut). */
  readonly timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const SAFE_ID = /^[A-Za-z0-9_-]{1,100}$/;

/** Une clé de test n'est valable que pour l'adresse de test, une clé réelle que pour l'adresse réelle. */
function assertPairing(baseUrl: string, secretKey: string): void {
  const sandbox = secretKey.startsWith('sk_test_') && isExactUrl(baseUrl, SASPAY_SANDBOX_URL);
  const live = secretKey.startsWith('sk_live_') && isExactUrl(baseUrl, SASPAY_LIVE_URL);
  if (!sandbox && !live) {
    throw new SaspayError(
      'config',
      'Adresse ou clé SasPay refusée : seule la paire officielle test avec test, ou réel avec réel, est acceptée.',
    );
  }
}

function assertId(id: string): void {
  if (!SAFE_ID.test(id)) throw new SaspayError('rejected', 'Identifiant SasPay illisible.');
}

type Method = 'GET' | 'POST';

interface Reply {
  readonly status: number;
  readonly body: unknown;
}

function providerCodeOf(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  const error: unknown = 'error' in body ? body.error : undefined;
  if (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string'
  ) {
    return error.code;
  }
  return 'code' in body && typeof body.code === 'string' ? body.code : undefined;
}

export function createSaspayClient(options: SaspayClientOptions): SaspayPort {
  const { baseUrl, secretKey } = options;
  const fetchFn: FetchLike = options.fetch ?? ((input, init) => fetch(input, init));
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  /** Un seul appel. Une coupure, un délai dépassé ou un corps illisible : `failure` dit comment les classer. */
  async function send(
    method: Method,
    path: string,
    body: unknown,
    failure: 'uncertain' | 'unavailable',
  ): Promise<Reply> {
    assertPairing(baseUrl, secretKey);
    let response: Response;
    try {
      response = await fetchFn(`${baseUrl}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${secretKey}`,
          Accept: 'application/json',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new SaspayError(
        failure,
        'SasPay n’a pas répondu à temps ou la connexion a été coupée.',
      );
    }
    const text = await response.text().catch(() => '');
    let parsed: unknown = null;
    try {
      parsed = text === '' ? null : JSON.parse(text);
    } catch {
      parsed = null;
    }
    if (response.status >= 500) {
      throw new SaspayError(failure, 'SasPay a répondu par une erreur.', response.status);
    }
    return { status: response.status, body: parsed };
  }

  /** Erreur 4xx : le code de SasPay est gardé, son texte jamais. */
  function refusal(reply: Reply): SaspayError {
    const code = providerCodeOf(reply.body);
    const kind =
      reply.status === 404 ? 'not_found' : reply.status === 429 ? 'rate_limited' : 'rejected';
    return new SaspayError(
      kind,
      `SasPay a refusé la demande (HTTP ${String(reply.status)}).`,
      reply.status,
      code,
    );
  }

  function payloadOf(reply: Reply): unknown {
    if (reply.status < 200 || reply.status >= 300) throw refusal(reply);
    const envelope = unwrapEnvelope(reply.body);
    if (!envelope.ok)
      throw new SaspayError('rejected', 'SasPay a refusé la demande.', reply.status, envelope.code);
    return envelope.data;
  }

  function read<T>(
    parsed: Parsed<T>,
    failure: 'uncertain' | 'invalid_response',
    status: number,
  ): T {
    if (!parsed.ok)
      throw new SaspayError(failure, 'Réponse de SasPay hors de la forme documentée.', status);
    return parsed.value;
  }

  return {
    async createCheckout(input: CreateCheckoutInput): Promise<CreatedCheckout> {
      const amount = toDecimalText(input.amountXaf);
      const reply = await send(
        'POST',
        '/checkout-sessions/',
        {
          amount,
          currency: 'XAF',
          description: input.description,
          customer_email: input.customerEmail,
          customer_name: input.customerName,
          return_url: input.returnUrl,
          fee_charge_mode: 'ADD_ON',
          ...(input.expiresAt === undefined ? {} : { expires_at: input.expiresAt.toISOString() }),
          ...(input.paymentId === undefined
            ? {}
            : { metadata: { pubeka_payment_id: input.paymentId } }),
        },
        'uncertain',
      );
      // Une réponse 2xx illisible : la session a pu être créée, donc incertain, jamais « refusé ».
      return read(parseCreatedCheckout(payloadOf(reply)), 'uncertain', reply.status);
    },

    async getCheckoutStatus(checkoutId: string): Promise<CheckoutStatusReading> {
      assertId(checkoutId);
      const reply = await send(
        'GET',
        `/checkout-sessions/${checkoutId}/status/`,
        undefined,
        'unavailable',
      );
      return read(parseCheckoutStatus(payloadOf(reply)), 'invalid_response', reply.status);
    },

    async verifyTransaction(transactionId: string): Promise<VerifiedTransaction> {
      assertId(transactionId);
      const reply = await send(
        'GET',
        `/payments/${transactionId}/verify/`,
        undefined,
        'unavailable',
      );
      return read(parseVerifiedTransaction(payloadOf(reply)), 'invalid_response', reply.status);
    },

    async cancelCheckout(checkoutId: string): Promise<{ cancelled: boolean }> {
      assertId(checkoutId);
      const reply = await send(
        'POST',
        `/checkout-sessions/${checkoutId}/cancel/`,
        undefined,
        'unavailable',
      );
      const notPending =
        reply.status === 410 ||
        (reply.status === 409 && providerCodeOf(reply.body) === 'not_pending');
      if (notPending) return { cancelled: false };
      payloadOf(reply);
      return { cancelled: true };
    },
  };
}
