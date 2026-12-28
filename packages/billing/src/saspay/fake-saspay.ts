// Faux SasPay complet et pilotable (TESTING §6) : même port que le vrai client, en mémoire, sans aucun réseau. Sert aux tests, à la CI
// et au parcours P4 lancé sur `next start` avec `PUBEKA_FAKE_PROVIDERS` contenant `saspay`. Aucun appel ne garde de donnée personnelle.
import type { FetchLike } from './client';
import {
  SaspayError,
  type CheckoutSessionStatus,
  type CheckoutStatusReading,
  type CreatedCheckout,
  type CreateCheckoutInput,
  type FeeChargeMode,
  type SaspayPort,
  type TransactionStatus,
  type VerifiedTransaction,
} from './types';
import { signSaspayWebhook } from './webhook';

export interface FakeSession {
  readonly id: string;
  readonly url: string;
  readonly amountXaf: number;
  status: CheckoutSessionStatus;
  readonly expiresAt: Date | null;
  transactionId: string | null;
}

interface FakeTransaction {
  readonly id: string;
  status: TransactionStatus;
  readonly requestedAmount: number;
  readonly debitedAmount: number;
  readonly currency: string;
  readonly feeChargeMode: FeeChargeMode;
}

export interface FakeCall {
  readonly operation:
    'createCheckout' | 'getCheckoutStatus' | 'verifyTransaction' | 'cancelCheckout';
  readonly amountXaf?: number;
  readonly id?: string;
}

/** Issue posée de l'extérieur (parcours P4) : `key` change à chaque nouvelle consigne, `transactionId` fixe l'identifiant de la transaction. */
export interface FakeOutcomeCommand {
  readonly key: string;
  readonly outcome: FakePayOutcome | 'expired';
  readonly transactionId?: string;
}

export interface FakeSaspayOptions {
  /**
   * Source d'issues, interrogée avant chaque lecture ou annulation : une consigne nouvelle (clé jamais appliquée) paie, fait échouer,
   * laisse en attente ou expire la session. Une source qui lève une erreur fait échouer la lecture, rien n'est payé.
   */
  readonly outcomeSource?: (checkoutId: string) => FakeOutcomeCommand | undefined;
  readonly now?: () => Date;
  /** Frais en millièmes du montant, à la charge du client en `ADD_ON` (25 = 2,5 %). */
  readonly feeRatePerThousand?: number;
  readonly checkoutBaseUrl?: string;
  /**
   * Préfixe des identifiants de session et de transaction. Le vrai SasPay ne répète jamais un identifiant ; une base de test qui garde les
   * paiements d'une exécution à l'autre l'exige (index unique sur l'identifiant de session). Vide par défaut : ids déterministes.
   */
  readonly idPrefix?: string;
}

export interface FakeWebhook {
  readonly body: string;
  readonly headers: {
    readonly 'content-type': 'application/json';
    readonly 'x-webhook-signature': string;
    readonly 'x-webhook-timestamp': string;
    readonly 'x-webhook-event': string;
  };
}

export type FakePayOutcome = 'success' | 'failed' | 'pending';

export class FakeSaspay implements SaspayPort {
  /** Vrai : le compte ignore `ADD_ON` en silence (réglage « Frais » absent) et débite le seul prix. */
  ignoreAddOn = false;
  readonly calls: FakeCall[] = [];
  private readonly sessionsById = new Map<string, FakeSession>();
  private readonly transactions = new Map<string, FakeTransaction>();
  private readonly now: () => Date;
  private readonly feeRate: number;
  private readonly baseUrl: string;
  private readonly idPrefix: string;
  private readonly outcomeSource: FakeSaspayOptions['outcomeSource'];
  private readonly appliedKeys = new Map<string, string>();
  private counter = 0;
  private nextCreate: 'created' | 'lost' | { rejected: string } | undefined;
  private brokenReads = 0;

  constructor(options: FakeSaspayOptions = {}) {
    this.now = options.now ?? (() => new Date());
    this.feeRate = options.feeRatePerThousand ?? 25;
    this.baseUrl = options.checkoutBaseUrl ?? 'https://pay.saspay.test';
    this.idPrefix = options.idPrefix ?? '';
    this.outcomeSource = options.outcomeSource;
  }

  // ---- pilotage -----------------------------------------------------------------------------------------------------------------

  /** La prochaine création est incertaine : `created` = la session existe chez SasPay ; `lost` = rien n'a été créé. */
  uncertainNextCreate(mode: 'created' | 'lost'): void {
    this.nextCreate = mode;
  }

  rejectNextCreate(providerCode: string): void {
    this.nextCreate = { rejected: providerCode };
  }

  /** Les `times` prochaines lectures (statut ou vérification) échouent comme une panne. */
  breakReads(times: number): void {
    this.brokenReads = times;
  }

  session(id: string): FakeSession | undefined {
    return this.sessionsById.get(id);
  }

  sessions(): readonly FakeSession[] {
    return [...this.sessionsById.values()];
  }

  /** Le client paie (ou échoue, ou reste en attente) sur la page SasPay. Un échec laisse la session en attente : « Réessayer » sur place. */
  pay(
    checkoutId: string,
    outcome: FakePayOutcome,
    options: {
      requestedAmountXaf?: number;
      debitedAmountXaf?: number;
      currency?: string;
      transactionId?: string;
    } = {},
  ): void {
    const session = this.mustHave(checkoutId);
    this.refresh(session);
    if (session.status !== 'PENDING') throw new Error('Session non payable : plus en attente.');
    const requested = options.requestedAmountXaf ?? session.amountXaf;
    const fee = this.ignoreAddOn ? 0 : Math.round((requested * this.feeRate) / 1000);
    this.counter += 1;
    const transaction: FakeTransaction = {
      id: options.transactionId ?? `fake_tx_${this.idPrefix}${String(this.counter)}`,
      status: outcome === 'success' ? 'SUCCESS' : outcome === 'failed' ? 'FAILED' : 'PENDING',
      requestedAmount: requested,
      debitedAmount: options.debitedAmountXaf ?? requested + fee,
      currency: options.currency ?? 'XAF',
      feeChargeMode: this.ignoreAddOn ? 'DEDUCTED' : 'ADD_ON',
    };
    this.transactions.set(transaction.id, transaction);
    session.transactionId = transaction.id;
    if (outcome === 'success') session.status = 'PAID';
  }

  expire(checkoutId: string): void {
    const session = this.mustHave(checkoutId);
    if (session.status === 'PENDING') session.status = 'EXPIRED';
  }

  /** Corps et en-têtes signés d'un `transaction.success`, comme SasPay les envoie : ni identifiant de session ni metadata. */
  signedWebhook(checkoutId: string, options: { secret: string; at?: Date }): FakeWebhook {
    const session = this.mustHave(checkoutId);
    const transaction =
      session.transactionId === null ? undefined : this.transactions.get(session.transactionId);
    if (transaction === undefined) throw new Error('Aucun paiement sur cette session.');
    const body = JSON.stringify({
      event: 'transaction.success',
      data: {
        id: transaction.id,
        reference: `TXN-${transaction.id}`,
        type: 'PAIEMENT',
        status: transaction.status,
        amount: `${String(transaction.requestedAmount)}.00`,
        fee: `${String(transaction.debitedAmount - transaction.requestedAmount)}.00`,
        charged: `${String(transaction.debitedAmount)}.00`,
        net_amount: `${String(transaction.requestedAmount)}.00`,
        fee_charge_mode: transaction.feeChargeMode,
        currency: transaction.currency,
        country: 'CM',
        network: 'fake_network',
      },
    });
    const timestamp = String(Math.floor((options.at ?? this.now()).getTime() / 1000));
    return {
      body,
      headers: {
        'content-type': 'application/json',
        'x-webhook-signature': signSaspayWebhook(options.secret, timestamp, body),
        'x-webhook-timestamp': timestamp,
        'x-webhook-event': 'transaction.success',
      },
    };
  }

  /** Envoie le webhook signé à l'application (route `webhooks/saspay`) et rend le code HTTP reçu. */
  async deliverWebhook(
    url: string,
    checkoutId: string,
    options: { secret: string; at?: Date; fetch?: FetchLike },
  ): Promise<number> {
    const hook = this.signedWebhook(checkoutId, options);
    const send: FetchLike = options.fetch ?? ((input, init) => fetch(input, init));
    const response = await send(url, { method: 'POST', headers: hook.headers, body: hook.body });
    return response.status;
  }

  // ---- le port ------------------------------------------------------------------------------------------------------------------

  createCheckout(input: CreateCheckoutInput): Promise<CreatedCheckout> {
    this.calls.push({ operation: 'createCheckout', amountXaf: input.amountXaf });
    const mode = this.nextCreate;
    this.nextCreate = undefined;
    if (typeof mode === 'object') {
      return Promise.reject(new SaspayError('rejected', 'Refus simulé.', 403, mode.rejected));
    }
    if (mode === 'lost') return Promise.reject(this.uncertain());
    const session = this.open(input);
    if (mode === 'created') return Promise.reject(this.uncertain());
    return Promise.resolve({
      checkoutId: session.id,
      checkoutUrl: session.url,
      expiresAt: session.expiresAt?.toISOString() ?? null,
    });
  }

  getCheckoutStatus(checkoutId: string): Promise<CheckoutStatusReading> {
    this.calls.push({ operation: 'getCheckoutStatus', id: checkoutId });
    return this.read(() => {
      this.applyOutcomes();
      const session = this.mustFind(checkoutId);
      this.refresh(session);
      const transaction =
        session.transactionId === null ? undefined : this.transactions.get(session.transactionId);
      return {
        checkoutId: session.id,
        status: session.status,
        transactionId: transaction?.id ?? null,
        transactionStatus: transaction?.status ?? null,
      };
    });
  }

  verifyTransaction(transactionId: string): Promise<VerifiedTransaction> {
    this.calls.push({ operation: 'verifyTransaction', id: transactionId });
    return this.read(() => {
      this.applyOutcomes();
      const transaction = this.transactions.get(transactionId);
      if (transaction === undefined)
        throw new SaspayError('not_found', 'Transaction inconnue.', 404);
      return {
        transactionId: transaction.id,
        status: transaction.status,
        requestedAmount: transaction.requestedAmount,
        debitedAmount: transaction.debitedAmount,
        currency: transaction.currency,
        feeChargeMode: transaction.feeChargeMode,
      };
    });
  }

  cancelCheckout(checkoutId: string): Promise<{ cancelled: boolean }> {
    this.calls.push({ operation: 'cancelCheckout', id: checkoutId });
    return this.read(() => {
      this.applyOutcomes();
      const session = this.mustFind(checkoutId);
      this.refresh(session);
      if (session.status !== 'PENDING') return { cancelled: false };
      session.status = 'CANCELLED';
      return { cancelled: true };
    });
  }

  // ---- interne ------------------------------------------------------------------------------------------------------------------

  private open(input: CreateCheckoutInput): FakeSession {
    this.counter += 1;
    const id = `fake_cs_${this.idPrefix}${String(this.counter)}`;
    const session: FakeSession = {
      id,
      url: `${this.baseUrl}/checkout/${id}`,
      amountXaf: input.amountXaf,
      status: 'PENDING',
      expiresAt: input.expiresAt ?? null,
      transactionId: null,
    };
    this.sessionsById.set(id, session);
    return session;
  }

  private uncertain(): SaspayError {
    return new SaspayError('uncertain', 'Résultat incertain simulé.');
  }

  private read<T>(action: () => T): Promise<T> {
    if (this.brokenReads > 0) {
      this.brokenReads -= 1;
      return Promise.reject(new SaspayError('unavailable', 'Panne simulée.'));
    }
    try {
      return Promise.resolve(action());
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error('Erreur inconnue'));
    }
  }

  /** Applique, une seule fois chacune, les consignes nouvelles de la source (toutes les sessions : `verifyTransaction` ne connaît que la transaction). */
  private applyOutcomes(): void {
    const source = this.outcomeSource;
    if (source === undefined) return;
    for (const session of this.sessionsById.values()) {
      const command = source(session.id);
      if (command === undefined || this.appliedKeys.get(session.id) === command.key) continue;
      if (command.outcome === 'expired') this.expire(session.id);
      else
        this.pay(
          session.id,
          command.outcome,
          command.transactionId === undefined ? {} : { transactionId: command.transactionId },
        );
      this.appliedKeys.set(session.id, command.key);
    }
  }

  private refresh(session: FakeSession): void {
    if (
      session.status === 'PENDING' &&
      session.expiresAt !== null &&
      this.now() >= session.expiresAt
    ) {
      session.status = 'EXPIRED';
    }
  }

  private mustHave(id: string): FakeSession {
    const session = this.sessionsById.get(id);
    if (session === undefined) throw new Error('Session inconnue du faux SasPay.');
    return session;
  }

  private mustFind(id: string): FakeSession {
    const session = this.sessionsById.get(id);
    if (session === undefined) throw new SaspayError('not_found', 'Session inconnue.', 404);
    return session;
  }
}
