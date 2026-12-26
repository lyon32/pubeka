// Base, stockage et fournisseur EN MÉMOIRE pour les tests de `generations`. La base rejoue l'ARITHMÉTIQUE des fonctions SQL de la
// migration 0025 (réservation, libération, consommation, budget) ; les verrous, la RLS et la vraie concurrence sont prouvés
// par les tests PGlite (`supabase/tests/generations.test.mjs`), pas ici.
import { AppError } from '@pubeka/contracts';
import type { AttemptLookup, AttemptRow, CutoutClaim, Json } from '@pubeka/db';
import { fakeScenePng } from './fake-images';
import { fixedClock, FakeMediaProvider, type FixedClock } from '@pubeka/testing';
import type { MemberCtx, ServiceCtx } from '../context';
import type {
  DesignContext,
  FileFetcher,
  GenerationDb,
  GenerationDeps,
  GenerationJob,
  GenerationStorage,
  ModelForGeneration,
  RoutingInfo,
  VisualRecord,
  VisualRow,
} from './ports';

export const WS = '11111111-1111-4111-8111-111111111111';
export const OTHER_WS = '22222222-2222-4222-8222-222222222222';
export const USER = '33333333-3333-4333-8333-333333333333';

const OPEN = ['prepared', 'sending', 'sent', 'result_received', 'ambiguous'];

interface MemAttempt extends AttemptRow {
  est: number;
}

export class MemoryGenerationDb implements GenerationDb {
  jobs = new Map<
    string,
    GenerationJob & {
      key: string;
      ledgerKey: string;
      reserved: number;
      refunded: number;
      acceptedAt: Date | null;
      request: unknown;
    }
  >();
  attempts: MemAttempt[] = [];
  visuals: (Omit<VisualRow, 'purgeClaimed' | 'createdAt' | 'slot' | 'spec' | 'layers'> & {
    jobId: string;
    slot: number;
    ws: string;
    deleted: boolean;
    leaseUntil: string | null;
    spec: Record<string, unknown>;
    layers: unknown;
  })[] = [];
  /** S22 : design écrit une fois par génération, coûts hors génération, contexte du Designer. */
  designs = new Map<string, unknown>();
  usageLog: { provider: string; costUsd: number; failed: boolean }[] = [];
  context: DesignContext = { adLanguage: 'fr', profile: {}, kit: null };
  balance = 1000;
  /** Test : appelé quand la base refuse faute de crédits (simule un achat entre le refus et la relecture du solde). */
  onInsufficient: (() => void) | null = null;
  spentUsd: Record<string, number> = { fal: 0, higgsfield: 0 };
  budgetUsd = 15;
  balances: Record<string, { usd: number; at: string } | null> = { fal: null, higgsfield: null };
  providerStatus: Record<string, 'active' | 'paused'> = {
    fal: 'active',
    higgsfield: 'active',
    byteplus: 'paused',
  };
  models = new Map<string, ModelForGeneration>();
  rules = new Map<string, RoutingInfo>();
  consumed = 0;
  costByJob = new Map<string, number>();
  private seq = 0;

  constructor(private readonly now: () => Date) {}

  private id(prefix: string): string {
    this.seq += 1;
    return `${prefix}0000000-0000-4000-8000-${String(this.seq).padStart(12, '0')}`;
  }
  private ts(): string {
    return this.now().toISOString();
  }
  private committed(provider: string): number {
    return this.attempts
      .filter((a) => a.providerCode === provider && a.finishedAt === null)
      .reduce((s, a) => s + a.est, 0);
  }
  private budgetOk(provider: string, extra: number): boolean {
    return (this.spentUsd[provider] ?? 0) + this.committed(provider) + extra <= this.budgetUsd;
  }
  private addAttempts(
    jobId: string,
    ws: string,
    modelId: string,
    role: 'origin' | 'fallback',
    drafts: readonly { slot: number; expectedCount: number }[],
  ): void {
    const m = this.models.get(modelId);
    const provider = m?.providerCode ?? 'fal';
    const durationS = this.jobs.get(jobId)?.durationS ?? null;
    for (const d of drafts) {
      // Estimation calculée par la base : coût du niveau × images (ou secondes).
      const units =
        m?.level.unit === 'second' ? d.expectedCount * (durationS ?? 0) : d.expectedCount;
      const estCostUsd = Math.round((m?.level.costUsd ?? 0) * units * 1e6) / 1e6;
      this.attempts.push({
        id: this.id('a'),
        generationJobId: jobId,
        workspaceId: ws,
        providerCode: provider,
        requestId: null,
        modelId,
        slot: d.slot,
        expectedCount: d.expectedCount,
        role,
        state: 'prepared',
        outcome: null,
        estCostUsd,
        costUsd: null,
        result: null,
        collectAttempts: 0,
        createdAt: this.ts(),
        sendingAt: null,
        sentAt: null,
        resultAt: null,
        finishedAt: null,
        est: estCostUsd,
      });
    }
  }
  private release(job: { reserved: number; refunded: number }, amount: number): void {
    const give = Math.min(amount, job.reserved - job.refunded);
    this.balance += give;
    job.refunded += give;
  }
  /** Règle finale de 0025 (`settle_generation`) : consommé = floor(réservé × livrés / nombre), le reste est rendu. */
  private settle(j: ReturnType<MemoryGenerationDb['job']>, error: string | undefined) {
    const delivered = this.visuals.filter((v) => v.jobId === j.id).length;
    const nsfw = this.attempts.some((a) => a.generationJobId === j.id && a.outcome === 'nsfw');
    const consumed = Math.floor((j.reserved * Math.min(delivered, j.count)) / j.count);
    if (delivered >= j.count) j.status = 'completed';
    else if (delivered === 0) j.status = nsfw ? 'nsfw' : 'failed';
    else j.status = 'partial';
    if (['failed', 'partial'].includes(j.status)) j.error = error ?? null;
    else j.error = null;
    this.release(j, j.reserved - consumed);
    if (delivered > 0) this.consumed += j.reserved - j.refunded;
  }
  private att(id: string): MemAttempt {
    const a = this.attempts.find((x) => x.id === id);
    if (a === undefined) throw new AppError('not_found');
    return a;
  }
  private job(id: string) {
    const j = this.jobs.get(id);
    if (j === undefined) throw new AppError('not_found');
    return j;
  }

  // --- lectures ---
  getJob(jobId: string, ws: string) {
    const j = this.jobs.get(jobId);
    if (j?.workspaceId !== ws) return Promise.resolve(null);
    // Comme le déclencheur de 0026 : la position ne survit pas au statut `queued`.
    return Promise.resolve({ ...j, queuePosition: j.status === 'queued' ? j.queuePosition : null });
  }
  jobIdByKey(ws: string, key: string) {
    const j = [...this.jobs.values()].find((x) => x.workspaceId === ws && x.key === key);
    return Promise.resolve(j?.id ?? null);
  }
  getRequest(jobId: string, ws: string) {
    const j = this.jobs.get(jobId);
    return Promise.resolve(j?.workspaceId === ws ? j.request : null);
  }
  findAttemptById(attemptId: string) {
    return Promise.resolve(this.lookup(this.attempts.find((a) => a.id === attemptId)));
  }
  findAttemptByRequest(providerCode: string, requestId: string) {
    return Promise.resolve(
      this.lookup(
        this.attempts.find((a) => a.providerCode === providerCode && a.requestId === requestId),
      ),
    );
  }
  setQueuePosition(jobId: string, position: number) {
    const j = this.jobs.get(jobId);
    if (j?.status !== 'queued') return Promise.resolve(false);
    j.queuePosition = position;
    return Promise.resolve(true);
  }
  private lookup(a: MemAttempt | undefined): AttemptLookup | null {
    if (a === undefined) return null;
    const providerCode = a.providerCode;
    return {
      attemptId: a.id,
      jobId: a.generationJobId,
      workspaceId: a.workspaceId,
      providerCode,
      requestId: a.requestId,
      state: a.state,
      modelId: a.modelId,
    };
  }
  getModel(modelId: string) {
    return Promise.resolve(this.models.get(modelId) ?? null);
  }
  routingRule(capability: string) {
    return Promise.resolve(this.rules.get(capability) ?? null);
  }
  visualsOfJob(jobId: string, ws: string) {
    return Promise.resolve(
      this.visuals
        .filter((v) => v.jobId === jobId && v.ws === ws)
        .map((v) => ({
          ...v,
          filesDeleted: v.deleted,
          purgeClaimed: v.leaseUntil !== null,
          createdAt: '2026-12-25T10:00:00.000Z',
        })),
    );
  }
  creditsAvailable() {
    return Promise.resolve(this.balance);
  }
  creditsRefunded(jobId: string, ws: string) {
    const j = this.jobs.get(jobId);
    return Promise.resolve(j?.workspaceId === ws ? j.refunded : 0);
  }
  attemptsOfJob(jobId: string, ws: string) {
    return Promise.resolve(
      this.attempts
        .filter((a) => a.generationJobId === jobId && a.workspaceId === ws)
        .map((a) => ({ ...a }))
        .sort((x, y) => x.slot - y.slot),
    );
  }
  providerBudgetState() {
    return Promise.resolve(
      Object.keys(this.providerStatus).map((code) => ({
        providerCode: code,
        status: this.providerStatus[code] ?? 'active',
        monthlyBudgetUsd: this.budgetUsd,
        spentUsd: this.spentUsd[code] ?? 0,
        committedUsd: this.committed(code),
        balanceUsd: this.balances[code]?.usd ?? null,
        balanceCheckedAt: this.balances[code]?.at ?? null,
        unconfirmedUsd: 0,
      })),
    );
  }

  // --- écritures atomiques ---
  createGeneration(input: Parameters<GenerationDb['createGeneration']>[0]) {
    const known = [...this.jobs.values()].find(
      (j) => j.workspaceId === input.workspaceId && j.key === input.idempotencyKey,
    );
    if (known) return Promise.resolve({ outcome: 'existing' as const, jobId: known.id });
    const model = this.models.get(input.modelId);
    if (model?.status !== 'active' || !model.capabilities.includes(input.capability))
      return Promise.resolve({ outcome: 'unavailable' as const, jobId: null });
    const est = input.attempts.reduce(
      (s, a) =>
        s +
        a.expectedCount *
          model.level.costUsd *
          (model.level.unit === 'second' ? (input.durationS ?? 0) : 1),
      0,
    );
    if (!this.budgetOk(model.providerCode, est))
      return Promise.resolve({ outcome: 'budget' as const, jobId: null });
    if (this.balance < input.credits) {
      this.onInsufficient?.();
      return Promise.resolve({ outcome: 'insufficient' as const, jobId: null });
    }
    const id = this.id('j');
    this.balance -= input.credits;
    this.jobs.set(id, {
      id,
      workspaceId: input.workspaceId,
      pageId: input.pageId ?? null,
      capability: input.capability,
      modelId: input.modelId,
      level: input.level,
      durationS: input.durationS ?? null,
      count: input.count,
      creditsReserved: input.credits,
      status: 'queued',
      queuedAt: this.now(),
      startedAt: null,
      fallbackOffered: false,
      fallbackAccepted: false,
      error: null,
      key: input.idempotencyKey,
      ledgerKey: id,
      reserved: input.credits,
      refunded: 0,
      acceptedAt: null,
      request: input.request,
      queuePosition: null,
    });
    this.addAttempts(id, input.workspaceId, input.modelId, 'origin', input.attempts);
    return Promise.resolve({ outcome: 'created' as const, jobId: id });
  }
  claimAttempt(id: string) {
    const a = this.att(id);
    const j = this.job(a.generationJobId);
    if (a.state !== 'prepared' || !['queued', 'running'].includes(j.status))
      return Promise.resolve(false);
    a.state = 'sending';
    a.sendingAt = this.ts();
    return Promise.resolve(true);
  }
  markAttemptSent(id: string, requestId: string) {
    const a = this.att(id);
    if (
      this.attempts.some(
        (x) => x.id !== id && x.providerCode === a.providerCode && x.requestId === requestId,
      )
    )
      throw new AppError('conflict');
    if (a.requestId === requestId) return Promise.resolve('noop' as const);
    if (a.requestId !== null) throw new AppError('conflict');
    if (a.state === 'prepared') throw new AppError('validation_failed');
    const moves = ['sending', 'ambiguous'].includes(a.state);
    a.requestId = requestId;
    if (moves) {
      a.state = 'sent';
      a.sentAt = this.ts();
    }
    return Promise.resolve(moves ? ('sent' as const) : ('attached' as const));
  }
  markAttemptAmbiguous(id: string) {
    const a = this.att(id);
    if (a.state !== 'sending') return Promise.resolve(false);
    a.state = 'ambiguous';
    return Promise.resolve(true);
  }
  markAttemptRejected(id: string) {
    const a = this.att(id);
    if (a.state !== 'sending') return Promise.resolve(false);
    a.state = 'rejected';
    a.finishedAt = this.ts();
    return Promise.resolve(true);
  }
  markGenerationRunning(id: string) {
    const a = this.att(id);
    const j = this.job(a.generationJobId);
    if (a.state === 'superseded' || j.status !== 'queued') return Promise.resolve(false);
    j.status = 'running';
    j.startedAt = this.now();
    return Promise.resolve(true);
  }
  storeAttemptResult(id: string, result: Json) {
    const a = this.att(id);
    if (['superseded', 'canceled'].includes(a.state)) return Promise.resolve('ignored' as const);
    if (a.state === 'result_received' || a.state === 'done')
      return Promise.resolve('noop' as const);
    if (!['sent', 'sending', 'ambiguous'].includes(a.state))
      return Promise.resolve('ignored' as const);
    a.state = 'result_received';
    a.result = result;
    a.resultAt = this.ts();
    return Promise.resolve('stored' as const);
  }
  finishAttempt(
    id: string,
    outcome: 'delivered' | 'failed' | 'nsfw',
    cost: number,
    visuals: Parameters<GenerationDb['finishAttempt']>[3] = [],
  ) {
    const a = this.att(id);
    const j = this.job(a.generationJobId);
    const remaining = () =>
      this.attempts.filter((x) => x.generationJobId === j.id && OPEN.includes(x.state)).length;
    const delivered = () => this.visuals.filter((v) => v.jobId === j.id).length;
    if (a.state === 'done')
      return Promise.resolve({
        outcome: 'noop' as const,
        remaining: remaining(),
        delivered: delivered(),
      });
    const ignored = ['superseded', 'canceled'].includes(a.state);
    if (a.costUsd === null) {
      a.costUsd = cost;
      a.finishedAt = a.finishedAt ?? this.ts();
      this.spentUsd[a.providerCode] = (this.spentUsd[a.providerCode] ?? 0) + cost;
      this.costByJob.set(j.id, (this.costByJob.get(j.id) ?? 0) + cost);
    }
    if (ignored)
      return Promise.resolve({
        outcome: 'ignored' as const,
        remaining: remaining(),
        delivered: delivered(),
      });
    a.state = 'done';
    a.outcome = outcome;
    for (const v of visuals) {
      if (this.visuals.some((x) => x.jobId === j.id && x.slot === v.slot)) continue;
      this.visuals.push({
        id: this.id('e'),
        kind: v.kind,
        scenePath: v.scenePath,
        chosen: false,
        usedInCampaign: false,
        filesExpireAt: v.filesExpireAt,
        filesDeleted: false,
        deleted: false,
        leaseUntil: null,
        jobId: j.id,
        slot: v.slot,
        ws: j.workspaceId,
        spec: isRecord(v.spec) ? { ...v.spec } : {},
        layers: v.layers ?? [],
        renderPaths: stringRecord(v.renderPaths),
      });
    }
    return Promise.resolve({
      outcome: 'done' as const,
      remaining: remaining(),
      delivered: delivered(),
    });
  }
  recordCollectTry(id: string) {
    const a = this.att(id);
    a.collectAttempts += 1;
    return Promise.resolve(a.collectAttempts);
  }
  finalizeGeneration(jobId: string, error?: string) {
    const j = this.job(jobId);
    if (!['queued', 'running'].includes(j.status))
      return Promise.resolve({ outcome: 'noop' as const, jobStatus: j.status, creditsReleased: 0 });
    if (this.attempts.some((a) => a.generationJobId === jobId && a.finishedAt === null))
      return Promise.resolve({
        outcome: 'pending' as const,
        jobStatus: j.status,
        creditsReleased: 0,
      });
    const before = j.refunded;
    this.settle(j, error);
    return Promise.resolve({
      outcome: 'finalized' as const,
      jobStatus: j.status,
      creditsReleased: j.refunded - before,
    });
  }
  cancelGeneration(jobId: string, ws: string) {
    const j = this.jobs.get(jobId);
    if (j?.workspaceId !== ws) throw new AppError('not_found');
    if (j.status === 'canceled')
      return Promise.resolve({ outcome: 'noop' as const, creditsReleased: 0 });
    if (
      j.status !== 'queued' ||
      this.attempts.some(
        (a) =>
          a.generationJobId === jobId &&
          ['sending', 'result_received', 'done', 'ambiguous'].includes(a.state),
      )
    )
      return Promise.resolve({ outcome: 'conflict' as const, creditsReleased: 0 });
    for (const a of this.attempts.filter(
      (x) => x.generationJobId === jobId && OPEN.includes(x.state),
    )) {
      a.state = 'canceled';
      a.finishedAt = a.finishedAt ?? this.ts();
    }
    j.status = 'canceled';
    const before = j.refunded;
    this.release(j, j.reserved);
    return Promise.resolve({ outcome: 'canceled' as const, creditsReleased: j.refunded - before });
  }
  abandonGeneration(jobId: string, ws: string, error?: string) {
    const j = this.jobs.get(jobId);
    if (j?.workspaceId !== ws) throw new AppError('not_found');
    if (!['queued', 'running'].includes(j.status))
      return Promise.resolve({ outcome: 'noop' as const, jobStatus: j.status, creditsReleased: 0 });
    const now = this.now().getTime();
    // 0025 : seul un résultat reçu depuis moins d'une heure retient l'abandon (la collecte finit d'abord).
    const fresh = this.attempts.some(
      (a) =>
        a.generationJobId === jobId &&
        a.state === 'result_received' &&
        a.resultAt !== null &&
        new Date(a.resultAt).getTime() > now - 3_600_000,
    );
    if (fresh)
      return Promise.resolve({
        outcome: 'collecting' as const,
        jobStatus: j.status,
        creditsReleased: 0,
      });
    for (const a of this.attempts.filter(
      (x) => x.generationJobId === jobId && x.finishedAt === null,
    )) {
      a.state = 'canceled';
      a.finishedAt = this.ts();
    }
    const before = j.refunded;
    this.settle(j, error ?? 'generation_abandoned');
    return Promise.resolve({
      outcome: 'abandoned' as const,
      jobStatus: j.status,
      creditsReleased: j.refunded - before,
    });
  }
  acceptFallback(input: Parameters<GenerationDb['acceptFallback']>[0]) {
    const j = this.jobs.get(input.jobId);
    if (j?.workspaceId !== input.workspaceId) throw new AppError('not_found');
    if (j.fallbackAccepted)
      return Promise.resolve({ outcome: 'already_accepted' as const, ledgerKey: j.ledgerKey });
    if (
      !['queued', 'running'].includes(j.status) ||
      this.attempts.some(
        (a) => a.generationJobId === j.id && ['result_received', 'done'].includes(a.state),
      )
    )
      return Promise.resolve({ outcome: 'too_late' as const, ledgerKey: null });
    if (!j.fallbackOffered)
      return Promise.resolve({ outcome: 'not_offered' as const, ledgerKey: null });
    if (input.modelId === j.modelId) throw new AppError('validation_failed');
    if (input.credits < j.count) throw new AppError('validation_failed');
    const model = this.models.get(input.modelId);
    if (model?.status !== 'active')
      return Promise.resolve({ outcome: 'unavailable' as const, ledgerKey: null });
    if (
      !this.budgetOk(
        model.providerCode,
        input.attempts.reduce((s, a) => s + a.expectedCount * model.level.costUsd, 0),
      )
    )
      return Promise.resolve({ outcome: 'budget' as const, ledgerKey: null });
    if (this.balance + (j.reserved - j.refunded) < input.credits)
      return Promise.resolve({ outcome: 'insufficient' as const, ledgerKey: null });
    this.release(j, j.reserved);
    this.balance -= input.credits;
    j.reserved = input.credits;
    j.refunded = 0;
    j.creditsReserved = input.credits;
    j.modelId = input.modelId;
    j.fallbackAccepted = true;
    j.acceptedAt = this.now();
    j.ledgerKey = this.id('k');
    for (const a of this.attempts.filter(
      (x) => x.generationJobId === j.id && x.finishedAt === null,
    )) {
      a.state = 'superseded';
      a.finishedAt = this.ts();
    }
    this.addAttempts(j.id, j.workspaceId, input.modelId, 'fallback', input.attempts);
    return Promise.resolve({ outcome: 'accepted' as const, ledgerKey: j.ledgerKey });
  }
  offerFallback(jobId: string) {
    const j = this.job(jobId);
    if (j.fallbackOffered || j.fallbackAccepted || !['queued', 'running'].includes(j.status))
      return Promise.resolve(false);
    j.fallbackOffered = true;
    return Promise.resolve(true);
  }
  stuckAttempts(
    now: string,
    t: { preparedS?: number; sendingS?: number; sentS?: number; resultS?: number } = {},
  ) {
    const age = (iso: string | null) =>
      iso === null ? 0 : (new Date(now).getTime() - new Date(iso).getTime()) / 1000;
    return Promise.resolve(
      this.attempts
        .filter(
          (a) =>
            (a.state === 'prepared' && age(a.createdAt) > (t.preparedS ?? 120)) ||
            (a.state === 'sending' && age(a.sendingAt) > (t.sendingS ?? 120)) ||
            (a.state === 'sent' && age(a.sentAt) > (t.sentS ?? 300)) ||
            (a.state === 'result_received' && age(a.resultAt) > (t.resultS ?? 60)),
        )
        .map((a) => ({ ...a })),
    );
  }
  overdueGenerations(now: string, imageMin: number, videoMin: number) {
    return Promise.resolve(
      [...this.jobs.values()]
        .filter(
          (j) =>
            ['queued', 'running'].includes(j.status) &&
            new Date(now).getTime() - (j.acceptedAt ?? j.queuedAt).getTime() >
              (j.durationS === null ? imageMin : videoMin) * 60_000 &&
            !this.attempts.some(
              (a) =>
                a.generationJobId === j.id &&
                a.state === 'result_received' &&
                a.resultAt !== null &&
                new Date(a.resultAt).getTime() > new Date(now).getTime() - 3_600_000,
            ),
        )
        .map((j) => ({
          jobId: j.id,
          workspaceId: j.workspaceId,
          modelId: j.modelId,
          capability: j.capability,
          queuedAt: j.queuedAt.toISOString(),
        })),
    );
  }
  waitingGenerations(now: string) {
    return Promise.resolve(
      [...this.jobs.values()]
        .filter(
          (j) =>
            j.status === 'queued' &&
            !j.fallbackOffered &&
            j.startedAt === null &&
            new Date(now).getTime() - j.queuedAt.getTime() >
              (this.rules.get(j.capability)?.maxWaitSeconds ?? 60) * 1000,
        )
        .map((j) => ({
          jobId: j.id,
          workspaceId: j.workspaceId,
          modelId: j.modelId,
          capability: j.capability,
          queuedAt: j.queuedAt.toISOString(),
        })),
    );
  }
  confirmVisualsDeleted(ids: readonly string[]) {
    let n = 0;
    for (const v of this.visuals)
      if (ids.includes(v.id) && !v.deleted && v.leaseUntil !== null) {
        v.deleted = true;
        n += 1;
      }
    return Promise.resolve(n);
  }
  /** Comme la vraie lecture : lignes triées par espace, pages de `pageSize`, on avance par `espace > dernier`. */
  workspacesWithJobsBetween(from: string, to: string, limit: number, pageSize = 200) {
    const rows = [...this.jobs.values()]
      .filter((j) => j.queuedAt.toISOString() >= from && j.queuedAt.toISOString() < to)
      .map((j) => j.workspaceId)
      .sort();
    const found: string[] = [];
    let last: string | null = null;
    while (found.length < limit) {
      const page = rows.filter((w) => last === null || w > last).slice(0, pageSize);
      for (const w of page) if (!found.includes(w)) found.push(w);
      const tail = page.at(-1);
      if (page.length < pageSize || tail === undefined) break;
      last = tail;
    }
    return Promise.resolve(found.slice(0, limit));
  }
  claimExpiredVisuals(now: string) {
    const out = this.visuals.filter(
      (v) =>
        !v.deleted &&
        !v.usedInCampaign &&
        v.filesExpireAt !== null &&
        v.filesExpireAt <= now &&
        (v.leaseUntil === null || v.leaseUntil <= now),
    );
    for (const v of out) v.leaseUntil = new Date(new Date(now).getTime() + 3_600_000).toISOString();
    return Promise.resolve(
      out.map((v) => ({
        visualId: v.id,
        workspaceId: v.ws,
        scenePath: v.scenePath,
        renderPaths: v.renderPaths,
      })),
    );
  }

  // --- S22 ---
  getDesign(jobId: string, ws: string) {
    return Promise.resolve(
      this.jobs.get(jobId)?.workspaceId === ws ? (this.designs.get(jobId) ?? null) : null,
    );
  }
  storeJobDesign(jobId: string, ws: string, design: Json) {
    const j = this.jobs.get(jobId);
    if (j?.workspaceId !== ws) throw new AppError('not_found');
    const known = this.designs.get(jobId);
    if (known !== undefined) return Promise.resolve(known as Json);
    if (!['queued', 'running'].includes(j.status)) throw new AppError('conflict');
    this.designs.set(jobId, design);
    return Promise.resolve(design);
  }
  recordProviderUsage(provider: string, costUsd: number, failed: boolean) {
    this.usageLog.push({ provider, costUsd, failed });
    this.spentUsd[provider] = (this.spentUsd[provider] ?? 0) + costUsd;
    return Promise.resolve();
  }
  /** Réservations de détourage : MÊMES règles que la migration 0028 (voir `private.claim_cutout`). */
  cutoutClaims = new Map<
    string,
    {
      jobId: string;
      state: 'reserved' | 'sent' | 'uncertain' | 'failed';
      request: { provider: string; requestId: string; endpoint: string } | null;
      updatedAt: Date;
    }
  >();
  /** Date de création des générations absentes de `jobs` (tests du détourage seul) ; absente = très ancienne. */
  jobQueuedAt = new Map<string, Date>();
  claimCutout(ws: string, sha: string, jobId: string, now: string): Promise<CutoutClaim> {
    const key = `${ws}:${sha}`;
    const at = new Date(now);
    const queued = this.jobs.get(jobId)?.queuedAt ?? this.jobQueuedAt.get(jobId) ?? new Date(0);
    const c = this.cutoutClaims.get(key);
    const take = () => {
      this.cutoutClaims.set(key, { jobId, state: 'reserved', request: null, updatedAt: at });
      return Promise.resolve<CutoutClaim>({ outcome: 'won' });
    };
    if (c === undefined) return take();
    const age = at.getTime() - c.updatedAt.getTime();
    if (c.state === 'failed' && queued > c.updatedAt) return take();
    if (c.state !== 'failed' && c.jobId !== jobId && age > 3_600_000) return take();
    return Promise.resolve({
      outcome: 'lost',
      state: c.state,
      own: c.jobId === jobId,
      request: c.state === 'sent' ? c.request : null,
    });
  }
  markCutoutSent(
    ws: string,
    sha: string,
    jobId: string,
    request: { provider: string; requestId: string; endpoint: string },
    now: string,
  ) {
    const c = this.cutoutClaims.get(`${ws}:${sha}`);
    if (c?.jobId !== jobId || c.state !== 'reserved') return Promise.resolve(false);
    Object.assign(c, { state: 'sent', request, updatedAt: new Date(now) });
    return Promise.resolve(true);
  }
  markCutoutUncertain(ws: string, sha: string, jobId: string, now: string) {
    const c = this.cutoutClaims.get(`${ws}:${sha}`);
    if (c?.jobId !== jobId || c.state !== 'reserved') return Promise.resolve(false);
    Object.assign(c, { state: 'uncertain', updatedAt: new Date(now) });
    return Promise.resolve(true);
  }
  releaseCutout(ws: string, sha: string, jobId: string) {
    const key = `${ws}:${sha}`;
    const c = this.cutoutClaims.get(key);
    if (c?.jobId !== jobId || c.state !== 'reserved') return Promise.resolve(false);
    this.cutoutClaims.delete(key);
    return Promise.resolve(true);
  }
  failCutout(ws: string, sha: string, now: string) {
    const c = this.cutoutClaims.get(`${ws}:${sha}`);
    if (c?.state !== 'sent') return Promise.resolve(false);
    Object.assign(c, { state: 'failed', updatedAt: new Date(now) });
    return Promise.resolve(true);
  }
  completeCutout(ws: string, sha: string) {
    return Promise.resolve(this.cutoutClaims.delete(`${ws}:${sha}`));
  }
  activeCutoutRefs(ws: string) {
    const paths: string[] = [];
    let pending = false;
    for (const [id, j] of this.jobs) {
      if (j.workspaceId !== ws || !['queued', 'running'].includes(j.status)) continue;
      const design = this.designs.get(id) as { cutout_path?: unknown } | undefined;
      if (typeof design?.cutout_path === 'string') paths.push(design.cutout_path);
      else if (design === undefined) {
        const request = j.request as { product_image_path?: unknown } | null;
        pending ||= typeof request?.product_image_path === 'string';
      }
    }
    return Promise.resolve({ paths, pending });
  }
  cutoutModel() {
    return Promise.resolve(
      [...this.models.values()].find(
        (m) => m.status === 'active' && m.capabilities.includes('cutout'),
      ) ?? null,
    );
  }
  designContext() {
    return Promise.resolve(this.context);
  }
  /** Photos sources des campagnes (fausse base) : `path` nul = campagne sans photo utilisable. */
  campaignPhotos = new Map<string, { ws: string; path: string | null; expiresAt: Date | null }>();
  campaignPhoto(ws: string, campaignId: string, now: Date) {
    const c = this.campaignPhotos.get(campaignId);
    if (c?.ws !== ws) return Promise.resolve(null);
    const expired = c.expiresAt !== null && c.expiresAt.getTime() <= now.getTime();
    return Promise.resolve({ path: expired ? null : c.path });
  }
  getVisual(id: string, ws: string): Promise<VisualRecord | null> {
    const v = this.visuals.find((x) => x.id === id && x.ws === ws);
    if (v === undefined) return Promise.resolve(null);
    return Promise.resolve({
      id: v.id,
      workspaceId: v.ws,
      jobId: v.jobId,
      pageId: null,
      slot: v.slot,
      kind: v.kind,
      spec: v.spec,
      layers: v.layers,
      renderPaths: v.renderPaths,
      scenePath: v.scenePath,
      filesDeleted: v.deleted,
      filesPurgeClaimed: v.leaseUntil !== null,
      filesExpireAt: v.filesExpireAt,
      chosen: v.chosen,
      usedInCampaign: v.usedInCampaign,
      createdAt: '2026-12-25T10:00:00.000Z',
    });
  }
  /** Visuels montrés par une publicité publiée (`ads.visual_id`) : un test y ajoute un identifiant. */
  readonly publishedVisualIds = new Set<string>();
  visualInPublishedAd(id: string, ws: string): Promise<boolean> {
    const v = this.visuals.find((x) => x.id === id && x.ws === ws);
    return Promise.resolve(v !== undefined && this.publishedVisualIds.has(id));
  }
  /** Même garde que 0027 : version attendue, espace, fichiers présents. Un seul appel à la fois (JavaScript est séquentiel ici). */
  updateVisualRender(
    id: string,
    ws: string,
    expectedRev: number,
    update: { spec: Json; layers: Json; renderPaths: Json },
  ) {
    const v = this.visuals.find((x) => x.id === id && x.ws === ws);
    if (v === undefined || v.deleted || v.leaseUntil !== null) return Promise.resolve(false);
    // Même refus que 0031 : visuel montré ou en cours de publication, et un rendu existant réécrit (calques ou chemin changés).
    if (this.publishedVisualIds.has(id)) {
      const kept = Object.entries(v.renderPaths).every(
        ([format, path]) => stringRecord(update.renderPaths)[format] === path,
      );
      if (JSON.stringify(v.layers) !== JSON.stringify(update.layers) || !kept) {
        return Promise.reject(new AppError('conflict', { meta: { reason: 'visual_published' } }));
      }
    }
    if (v.spec.rev !== expectedRev) return Promise.resolve(false);
    if (!isRecord(update.spec)) throw new AppError('validation_failed');
    v.spec = { ...update.spec, rev: expectedRev + 1 };
    v.layers = update.layers;
    v.renderPaths = stringRecord(update.renderPaths);
    return Promise.resolve(true);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function stringRecord(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter((e): e is [string, string] => typeof e[1] === 'string'),
  );
}

export class MemoryStorage implements GenerationStorage {
  files = new Map<string, Uint8Array>();
  /** Compartiment `brand` (logos). */
  brand = new Map<string, Uint8Array>();
  /** Compartiment `sources` (photos du client). */
  sources = new Map<string, Uint8Array>();
  created = new Map<string, Date>();
  clock: () => Date = () => new Date();
  failPut = false;
  failRemove = false;
  removed: string[] = [];
  putVisual(path: string, bytes: Uint8Array) {
    if (this.failPut) throw new Error('stockage en panne');
    this.files.set(path, bytes);
    this.created.set(path, this.clock());
    return Promise.resolve();
  }
  removeVisuals(paths: readonly string[]) {
    if (this.failRemove) throw new Error('stockage en panne');
    for (const p of paths) {
      this.files.delete(p);
      this.removed.push(p);
    }
    return Promise.resolve();
  }
  signVisual(path: string, ttl: number, downloadName?: string) {
    return Promise.resolve(
      `https://signed.test/${path}?ttl=${String(ttl)}${downloadName === undefined ? '' : `&download=${downloadName}`}`,
    );
  }
  signReference(path: string) {
    return Promise.resolve(`https://signed.test/ref/${path}`);
  }
  readSource(path: string) {
    return Promise.resolve(this.sources.get(path) ?? null);
  }
  readBrand(path: string) {
    return Promise.resolve(this.brand.get(path) ?? null);
  }
  readVisual(path: string) {
    return Promise.resolve(this.files.get(path) ?? null);
  }
  existsVisual(path: string) {
    return Promise.resolve(this.files.has(path));
  }
  listJobFiles(ws: string, jobId: string) {
    const prefix = `${ws}/${jobId}/`;
    return Promise.resolve(
      [...this.files.keys()].filter(
        (p) => p.startsWith(prefix) && !p.slice(prefix.length).includes('/'),
      ),
    );
  }
  listCutoutCache(ws: string, before: Date) {
    return Promise.resolve(
      [...this.files.keys()].filter(
        (p) => p.startsWith(`${ws}/cutouts/`) && (this.created.get(p) ?? new Date(0)) < before,
      ),
    );
  }
}

const PNG = fakeScenePng();

export function standardModel(
  over: Partial<ModelForGeneration> & { id: string; providerCode: 'fal' | 'higgsfield' },
): ModelForGeneration {
  return {
    endpoint: 'owner-test/app-test',
    displayName: over.id,
    capabilities: ['c1_text_to_image'],
    status: 'active',
    maxReferences: 2,
    level: {
      unit: 'image',
      costUsd: 0.05,
      credits: 4,
      creditsByDuration: null,
      durationsAllowed: null,
      providerParams: {
        promptField: 'prompt',
        referenceField: 'image_urls',
        body: { output_format: 'png' },
      },
      estSeconds: 40,
    },
    ...over,
  };
}

export function setup(options: { startDelayS?: number } = {}) {
  const clock: FixedClock = fixedClock('2026-10-10T09:00:00Z');
  const db = new MemoryGenerationDb(clock.now);
  db.models.set('fal:main', standardModel({ id: 'fal:main', providerCode: 'fal' }));
  db.models.set(
    'higgsfield:backup',
    standardModel({
      id: 'higgsfield:backup',
      providerCode: 'higgsfield',
      endpoint: 'hf-owner/model',
      level: {
        unit: 'image',
        costUsd: 0.04,
        credits: 5,
        creditsByDuration: null,
        durationsAllowed: null,
        providerParams: { promptField: 'prompt' },
        estSeconds: 40,
      },
    }),
  );
  db.rules.set('c1_text_to_image', {
    fallbackModelId: 'higgsfield:backup',
    maxWaitSeconds: 60,
    active: true,
  });
  const storage = new MemoryStorage();
  storage.clock = clock.now;
  const fal = new FakeMediaProvider({
    now: clock.now,
    flavor: 'fal',
    ...(options.startDelayS === undefined ? {} : { startDelayS: options.startDelayS }),
  });
  const higgsfield = new FakeMediaProvider({
    now: clock.now,
    flavor: 'higgsfield',
    idempotent: true,
  });
  const files = { fail: false, reasons: 'unreachable', bytes: PNG };
  const gate = { enabled: true };
  const fetchFile: FileFetcher = (_url, policy) =>
    Promise.resolve(
      files.fail
        ? { ok: false as const, reason: files.reasons }
        : {
            ok: true as const,
            file: {
              bytes: files.bytes,
              contentType: 'image/png' as const,
              ext: 'png' as const,
              kind: policy.kind,
            },
          },
    ).then((r) => {
      return r;
    });
  const deps: GenerationDeps = {
    db,
    storage,
    clients: { fal, higgsfield },
    fetchFile,
    generationEnabled: () => gate.enabled,
    webhookUrl: (provider, ref) =>
      `https://app.pubeka.test/api/v1/webhooks/${provider}?attempt=${ref.attemptId}`,
  };
  const member = (
    role: 'owner' | 'editor' | 'viewer' = 'owner',
    access: MemberCtx['workspace']['access'] = 'active',
  ): MemberCtx => ({
    requestId: 'r',
    user: { id: USER, email: 'a@b.test', locale: 'fr', timezone: 'UTC' },
    db: undefined as never,
    svc: undefined as never,
    now: clock.now,
    workspace: { id: WS, role, access },
  });
  const service: ServiceCtx = { requestId: 'r', svc: undefined as never, now: clock.now };
  return { clock, db, storage, fal, higgsfield, files, gate, deps, member, service };
}

export const REQUEST = {
  capability: 'c1_text_to_image',
  model_id: 'fal:main',
  level: 'standard',
  count: 3,
  answers: [{ question_id: 'q1', answer: 'Boutique de tissus wax' }],
};
