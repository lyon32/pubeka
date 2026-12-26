// FakeMediaProvider (TESTING §6.1) : un fournisseur de médias en mémoire. Une seule fausse
// implémentation, aussi activée par PUBEKA_FAKE_PROVIDERS. Aucun réseau, aucune dépense.
import {
  createHash,
  createHmac,
  randomUUID,
  generateKeyPairSync,
  sign,
  type KeyObject,
} from 'node:crypto';
import type {
  AmbiguousReason,
  CancelOutcome,
  MediaFile,
  MediaProviderClient,
  RequestRef,
  StatusOutcome,
  SubmitArgs,
  SubmitOutcome,
} from '../providers/types';

export type FakeFlavor = 'fal' | 'higgsfield';
export type FakeRequestState = 'queued' | 'running' | 'succeeded' | 'failed' | 'nsfw' | 'canceled';

export interface FakeRequest {
  requestId: string;
  attemptId: string;
  endpoint: string;
  /** Rang du visuel dans la génération (0 si l'appelant ne le dit pas). */
  slot: number;
  webhookUrl: string;
  input: Readonly<Record<string, unknown>>;
  state: FakeRequestState;
  position: number;
  submittedAt: Date;
  files: readonly MediaFile[];
}

/** Ce que le prochain envoi doit subir (une fois). */
export type ScriptedSubmit =
  | { kind: 'reject'; httpStatus: number }
  | { kind: 'outage' }
  | { kind: 'ambiguous'; reason: AmbiguousReason; received: boolean };

/** Les leviers de test, communs au faux et aux faux `fetch` des vrais clients. */
export interface MediaProviderControl {
  script(next: ScriptedSubmit): void;
  setDown(down: boolean): void;
  received(): readonly FakeRequest[];
  setPosition(requestId: string, position: number): void;
  start(requestId: string): void;
  succeed(requestId: string, files?: readonly MediaFile[]): void;
  fail(requestId: string): void;
  markNsfw(requestId: string): void;
}

export interface FakeMediaProviderOptions {
  now?: () => Date;
  /** Secondes passées en file avant de passer à `running` (sur l'horloge injectée). */
  startDelayS?: number;
  flavor?: FakeFlavor;
  /** Higgsfield : la même clé d'idempotence rend la même requête (une seule facturation). */
  idempotent?: boolean;
  /**
   * Développement seulement : une requête encore en file ou en cours réussit toute seule après ce nombre de secondes (horloge
   * injectée). Absent : elle ne bouge que par les leviers (`start`, `succeed`, `fail`), comme dans les tests.
   */
  autoCompleteAfterS?: number;
  /** Fichiers rendus par l'achèvement automatique (par défaut : une adresse `files.fake.test`). */
  fileFor?: (request: FakeRequest) => readonly MediaFile[];
  /** Développement seulement : scénario de chaque requête (voir `devScenario`). Il l'emporte sur `autoCompleteAfterS`. */
  plan?: (endpoint: string, slot: number) => FakePlan | undefined;
  /**
   * Développement seulement : au moment prévu, le faux POSTE lui-même son webhook signé (la vraie route le vérifie), car sans
   * Trigger.dev personne d'autre ne lit le résultat. `url` donne l'adresse JOIGNABLE depuis ce processus (`app.localhost` ne se
   * résout pas dans Node). Un échec de livraison est ignoré : la lecture du statut (`media.sweep`) rattrape.
   */
  deliver?: { url: (webhookUrl: string) => string; fetch?: typeof fetch };
}

/**
 * Développement seulement : ce qu'une requête devient et quand (`afterS` : secondes depuis l'envoi, horloge injectée), ou `never`
 * (reste en file). `undefined` : le comportement habituel.
 */
export type FakePlan =
  | {
      afterS: number;
      outcome: 'succeeded' | 'failed' | 'nsfw';
      /** fal : la position part de `from` et baisse d'une place toutes les `stepS` secondes ; à 0, le travail est en cours. */
      queue?: { from: number; stepS: number };
    }
  | 'never';

export interface SignedWebhook {
  headers: Headers;
  rawBody: string;
}

const FINISHED: readonly FakeRequestState[] = ['succeeded', 'failed', 'nsfw'];

export class FakeMediaProvider implements MediaProviderClient, MediaProviderControl {
  /** Secret Higgsfield de ce faux : `whsec_` + base64. Faux, jamais un vrai secret. */
  readonly webhookSecret = `whsec_${Buffer.from('fake-higgsfield-webhook-secret-0001').toString('base64')}`;
  /** fal : `fetch` qui répond comme `rest.fal.ai/.well-known/jwks.json` avec la clé de ce faux. */
  readonly falJwksFetch: typeof fetch;

  private readonly requests: FakeRequest[] = [];
  private readonly now: () => Date;
  private readonly startDelayS: number | null;
  private readonly autoCompleteAfterS: number | null;
  private readonly fileFor: ((request: FakeRequest) => readonly MediaFile[]) | undefined;
  private readonly planFor: FakeMediaProviderOptions['plan'];
  private readonly deliver: FakeMediaProviderOptions['deliver'];
  private readonly plans = new Map<string, FakePlan>();
  private readonly flavor: FakeFlavor;
  private readonly idempotent: boolean;
  private scripted: ScriptedSubmit | null = null;
  private down = false;
  private deliveries = 0;
  private readonly falKey: KeyObject;

  constructor(options: FakeMediaProviderOptions = {}) {
    this.now = options.now ?? (() => new Date());
    this.startDelayS = options.startDelayS ?? null;
    this.autoCompleteAfterS = options.autoCompleteAfterS ?? null;
    this.fileFor = options.fileFor;
    this.planFor = options.plan;
    this.deliver = options.deliver;
    this.flavor = options.flavor ?? 'fal';
    this.idempotent = options.idempotent ?? false;
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    this.falKey = privateKey;
    const jwk = publicKey.export({ format: 'jwk' });
    this.falJwksFetch = () =>
      Promise.resolve(Response.json({ keys: [{ kty: 'OKP', crv: 'Ed25519', x: jwk.x }] }));
  }

  // --- MediaProviderClient ---

  submit(args: SubmitArgs): Promise<SubmitOutcome> {
    if (this.down) return Promise.resolve({ kind: 'ambiguous', reason: 'server_error' });
    const script = this.scripted;
    this.scripted = null;
    if (script?.kind === 'reject')
      return Promise.resolve({ kind: 'rejected', httpStatus: script.httpStatus });
    if (script?.kind === 'outage')
      return Promise.resolve({ kind: 'ambiguous', reason: 'server_error' });
    if (script?.kind === 'ambiguous') {
      // Le fournisseur a reçu l'envoi, mais la réponse n'arrive pas : l'ambiguïté vraie.
      if (script.received) this.register(args);
      return Promise.resolve({ kind: 'ambiguous', reason: script.reason });
    }
    if (this.idempotent) {
      const known = this.requests.find((r) => r.attemptId === args.attemptId);
      if (known) return Promise.resolve({ kind: 'accepted', requestId: known.requestId });
    }
    return Promise.resolve({ kind: 'accepted', requestId: this.register(args).requestId });
  }

  getStatus(ref: RequestRef): Promise<StatusOutcome> {
    if (this.down) return Promise.resolve({ kind: 'lookup_failed' });
    const r = this.find(ref.requestId);
    if (!r) return Promise.resolve({ kind: 'status', status: { state: 'unknown' } });
    this.advance(r);
    switch (r.state) {
      case 'queued':
        return Promise.resolve({
          kind: 'status',
          status: { state: 'queued', position: r.position },
        });
      case 'running':
        return Promise.resolve({ kind: 'status', status: { state: 'running' } });
      case 'canceled':
        return Promise.resolve({ kind: 'status', status: { state: 'canceled' } });
      case 'succeeded':
        return Promise.resolve({
          kind: 'status',
          status: { state: 'finished', result: { kind: 'succeeded', files: r.files } },
        });
      case 'nsfw':
        return Promise.resolve({
          kind: 'status',
          status: { state: 'finished', result: { kind: 'nsfw' } },
        });
      case 'failed':
        return Promise.resolve({
          kind: 'status',
          status: { state: 'finished', result: { kind: 'failed' } },
        });
    }
  }

  cancel(ref: RequestRef): Promise<CancelOutcome> {
    if (this.down) return Promise.resolve({ kind: 'failed' });
    const r = this.find(ref.requestId);
    if (!r) return Promise.resolve({ kind: 'unknown' });
    this.advance(r);
    if (r.state === 'queued') {
      r.state = 'canceled';
      return Promise.resolve({ kind: 'canceled' });
    }
    return Promise.resolve({ kind: r.state === 'canceled' ? 'canceled' : 'already_started' });
  }

  // --- MediaProviderControl ---

  script(next: ScriptedSubmit): void {
    this.scripted = next;
  }

  setDown(down: boolean): void {
    this.down = down;
  }

  received(): readonly FakeRequest[] {
    return this.requests;
  }

  /** Lecture d'une requête reçue, avec l'état à l'heure de l'horloge injectée. */
  request(requestId: string): FakeRequest | undefined {
    const r = this.find(requestId);
    if (r) this.advance(r);
    return r;
  }

  setPosition(requestId: string, position: number): void {
    this.mustFind(requestId).position = position;
  }

  start(requestId: string): void {
    this.mustFind(requestId).state = 'running';
  }

  succeed(requestId: string, files?: readonly MediaFile[]): void {
    const r = this.mustFind(requestId);
    r.state = 'succeeded';
    r.files = files ?? [
      { url: `https://files.fake.test/${r.requestId}.png`, contentType: 'image/png' },
    ];
  }

  fail(requestId: string): void {
    this.mustFind(requestId).state = 'failed';
  }

  markNsfw(requestId: string): void {
    this.mustFind(requestId).state = 'nsfw';
  }

  /** Webhook signé comme le vrai fournisseur du même type, prêt à être posté sur la route. */
  buildWebhook(requestId: string): SignedWebhook {
    const r = this.mustFind(requestId);
    if (!FINISHED.includes(r.state)) throw new Error('webhook : requête non terminée');
    this.deliveries += 1;
    const seconds = Math.floor(this.now().getTime() / 1000);
    const rawBody = this.flavor === 'fal' ? this.falBody(r) : this.higgsfieldBody(r);
    const headers = new Headers({ 'content-type': 'application/json' });
    if (this.flavor === 'fal') {
      const id = r.requestId;
      const digest = createHash('sha256').update(rawBody, 'utf8').digest('hex');
      const message = [id, 'fake-user', String(seconds), digest].join('\n');
      headers.set('x-fal-webhook-request-id', id);
      headers.set('x-fal-webhook-user-id', 'fake-user');
      headers.set('x-fal-webhook-timestamp', String(seconds));
      headers.set(
        'x-fal-webhook-signature',
        sign(null, Buffer.from(message), this.falKey).toString('hex'),
      );
    } else {
      const id = `msg_fake_${String(this.deliveries)}`;
      const key = Buffer.from(this.webhookSecret.replace(/^whsec_/, ''), 'base64');
      const mac = createHmac('sha256', key)
        .update(`${id}.${String(seconds)}.${rawBody}`)
        .digest('base64');
      headers.set('webhook-id', id);
      headers.set('webhook-timestamp', String(seconds));
      headers.set('webhook-signature', `v1,${mac}`);
    }
    return { headers, rawBody };
  }

  // --- interne ---

  private register(args: SubmitArgs): FakeRequest {
    const r: FakeRequest = {
      // Aléatoire : la base garde les identifiants d'une exécution à l'autre (unique par fournisseur), un compteur se heurterait à eux.
      requestId: randomUUID(),
      attemptId: args.attemptId,
      endpoint: args.endpoint,
      slot: args.slot ?? 0,
      webhookUrl: args.webhookUrl ?? '',
      input: args.input,
      state: 'queued',
      position: 0,
      submittedAt: this.now(),
      files: [],
    };
    this.requests.push(r);
    const plan = this.planFor?.(r.endpoint, r.slot);
    if (plan !== undefined) this.plans.set(r.requestId, plan);
    if (plan !== undefined && plan !== 'never' && plan.queue !== undefined)
      r.position = plan.queue.from;
    this.scheduleDelivery(r, plan);
    return r;
  }

  private scheduleDelivery(r: FakeRequest, plan: FakePlan | undefined): void {
    // Un détourage n'a pas d'adresse de webhook : son appelant lit le statut.
    if (this.deliver === undefined || plan === 'never' || r.webhookUrl === '') return;
    const afterS = plan?.afterS ?? this.autoCompleteAfterS;
    if (afterS === null) return;
    // Un peu après l'échéance : l'horloge lue par `advance` doit l'avoir dépassée.
    setTimeout(() => void this.postWebhook(r, this.deliver), afterS * 1000 + 50).unref();
  }

  private async postWebhook(
    r: FakeRequest,
    deliver: FakeMediaProviderOptions['deliver'],
  ): Promise<void> {
    if (deliver === undefined) return;
    this.advance(r);
    if (!FINISHED.includes(r.state)) return;
    const { headers, rawBody } = this.buildWebhook(r.requestId);
    try {
      await (deliver.fetch ?? fetch)(deliver.url(r.webhookUrl), {
        method: 'POST',
        headers,
        body: rawBody,
      });
    } catch {
      // Développement : la livraison est facultative, `media.sweep` lit le statut si elle manque.
    }
  }

  private find(requestId: string): FakeRequest | undefined {
    return this.requests.find((r) => r.requestId === requestId);
  }

  private mustFind(requestId: string): FakeRequest {
    const r = this.find(requestId);
    if (!r) throw new Error('requête inconnue du faux fournisseur');
    return r;
  }

  private advance(r: FakeRequest): void {
    const plan = this.plans.get(r.requestId);
    if (plan !== undefined) {
      if (plan === 'never' || (r.state !== 'queued' && r.state !== 'running')) return;
      const elapsedMs = this.now().getTime() - r.submittedAt.getTime();
      if (elapsedMs >= plan.afterS * 1000) {
        r.state = plan.outcome;
        if (plan.outcome === 'succeeded') r.files = this.filesOf(r);
      } else if (plan.queue !== undefined && r.state === 'queued') {
        const ahead = plan.queue.from - Math.floor(elapsedMs / (plan.queue.stepS * 1000));
        if (ahead <= 0) r.state = 'running';
        else r.position = ahead;
      }
      return;
    }
    if (
      this.autoCompleteAfterS !== null &&
      (r.state === 'queued' || r.state === 'running') &&
      this.now().getTime() - r.submittedAt.getTime() >= this.autoCompleteAfterS * 1000
    ) {
      r.state = 'succeeded';
      r.files = this.filesOf(r);
      return;
    }
    if (r.state !== 'queued' || this.startDelayS === null) return;
    if (this.now().getTime() - r.submittedAt.getTime() >= this.startDelayS * 1000)
      r.state = 'running';
  }

  private filesOf(r: FakeRequest): readonly MediaFile[] {
    return (
      this.fileFor?.(r) ?? [
        { url: `https://files.fake.test/${r.requestId}.png`, contentType: 'image/png' },
      ]
    );
  }

  private falBody(r: FakeRequest): string {
    if (r.state === 'succeeded') {
      const images = r.files.map((f) => ({ url: f.url, content_type: f.contentType }));
      return JSON.stringify({
        request_id: r.requestId,
        gateway_request_id: r.requestId,
        status: 'OK',
        payload: { images },
      });
    }
    const type = r.state === 'nsfw' ? 'content_policy_violation' : 'internal_server_error';
    return JSON.stringify({
      request_id: r.requestId,
      gateway_request_id: r.requestId,
      status: 'ERROR',
      error: 'message du fournisseur',
      payload: { detail: [{ loc: ['body'], msg: 'message du fournisseur', type }] },
    });
  }

  private higgsfieldBody(r: FakeRequest): string {
    if (r.state === 'succeeded') {
      const images = r.files.map((f) => ({ url: f.url, content_type: f.contentType }));
      return JSON.stringify({
        request_id: r.requestId,
        status: 'completed',
        error: null,
        payload: { images },
      });
    }
    const status = r.state === 'nsfw' ? 'nsfw' : 'failed';
    return JSON.stringify({
      request_id: r.requestId,
      status,
      error: status === 'failed' ? 'message du fournisseur' : null,
      payload: null,
    });
  }
}
