'use client';
// Étape « Visuel » (APPFLOW §8.4) : l'image de la pub. Une seule décision par écran : créer avec l'IA, choisir dans mes visuels,
// ou garder la photo de l'étape Sources. Le choix s'écrit par `PATCH /campaigns/{id}` et se RELIT du serveur (rechargement, retour
// arrière, reprise d'un brouillon). La création en cours se retrouve par l'adresse (`?visuel=creer`, `?generation=…`).
import { Button, buttonVariants, Card, cn } from '@pubeka/ui';
import { useFormatter, useTranslations } from 'next-intl';
import Link from 'next/link';
import { parseAsString, parseAsStringLiteral, useQueryState } from 'nuqs';
import type { ReactNode } from 'react';
import { ApiError } from '../../lib/api';
import { useVisual } from '../generation/api';
import { CreateVisualPanel } from '../generation/create-panel';
import { GenerationView } from '../generation/generation-view';
import { useCampaign } from './proposal-api';
import { useReadiness } from './publish-api';
import { choiceProblem, useChooseCampaignVisual, type VisualChoiceProblem } from './visual-api';
import { initialCopyOf, type AnalysisAnswers } from './visual-model';
import { VisualPicker } from './visual-picker';

export const VISUAL_MODES = ['creer', 'atelier'] as const;
export type VisualMode = (typeof VISUAL_MODES)[number];

export interface VisualStepProps {
  workspaceId: string;
  campaignId: string;
  canWrite: boolean;
  /** Les réponses du client : avec la proposition choisie, seule source des textes proposés au Designer. */
  analysis: AnalysisAnswers | null;
  onBack: () => void;
  onNext: () => void;
}

function ProblemPanel({
  problem,
  onRetry,
  onPicker,
  onCreate,
}: {
  problem: VisualChoiceProblem;
  onRetry: () => void;
  onPicker: () => void;
  onCreate: () => void;
}): ReactNode {
  const t = useTranslations('campaign.wizard.visual.problems');
  const gone = problem === 'deleted' || problem === 'reserved' || problem === 'expired';
  return (
    <Card role="alert" className="flex flex-col gap-3">
      <h2 className="text-title text-lg font-bold">{t(`${problem}.title`)}</h2>
      <p className="text-muted">{t(`${problem}.body`)}</p>
      <div className="flex flex-col gap-2 sm:flex-row">
        {problem === 'stale' || problem === 'other' ? (
          <Button type="button" className="w-full sm:w-auto" onClick={onRetry}>
            {t('retry')}
          </Button>
        ) : null}
        {problem === 'not_found' ? (
          <Button
            type="button"
            className="w-full sm:w-auto"
            onClick={() => {
              window.location.reload();
            }}
          >
            {t('reload')}
          </Button>
        ) : null}
        {problem === 'not_editable' ? (
          <Link
            href="/campagnes"
            className={cn(buttonVariants({ variant: 'primary' }), 'w-full sm:w-auto')}
          >
            {t('to_campaigns')}
          </Link>
        ) : null}
        {gone ? (
          <>
            <Button type="button" className="w-full sm:w-auto" onClick={onPicker}>
              {t('pick_other')}
            </Button>
            <Button type="button" variant="quiet" className="w-full sm:w-auto" onClick={onCreate}>
              {t('create_new')}
            </Button>
          </>
        ) : null}
      </div>
    </Card>
  );
}

function Thumb({
  url,
  alt,
  size = 'w-16',
}: {
  url: string;
  alt: string;
  size?: string;
}): ReactNode {
  return (
    <div
      className={cn(
        'bg-panel border-line aspect-[4/5] shrink-0 overflow-hidden rounded-md border',
        size,
      )}
    >
      {/* eslint-disable-next-line @next/next/no-img-element -- adresse signée temporaire : next/image ne peut pas l'optimiser */}
      <img src={url} alt={alt} width={160} height={200} className="size-full object-cover" />
    </div>
  );
}

/** Le visuel déjà choisi, relu du serveur : prêt, ou disparu, ou à corriger. */
function CurrentChoice({
  query,
  canWrite,
  busy,
  onContinue,
}: {
  query: ReturnType<typeof useVisual>;
  canWrite: boolean;
  busy: boolean;
  onContinue: () => void;
}): ReactNode {
  const t = useTranslations('campaign.wizard.visual.current');
  const f = useFormatter();
  if (query.isPending) {
    return (
      <p role="status" className="text-muted">
        {t('loading')}
      </p>
    );
  }
  if (query.isError) {
    const status = query.error instanceof ApiError ? query.error.status : 0;
    if (status === 404 || status === 410) {
      return (
        <Card role="alert" className="flex flex-col gap-2">
          <h2 className="text-title text-lg font-bold">{t('gone_title')}</h2>
          <p className="text-muted">{t('gone_body')}</p>
        </Card>
      );
    }
    return (
      <Card role="alert" className="flex flex-col gap-3">
        <p className="text-error font-semibold">{t('load_failed')}</p>
        <Button
          type="button"
          variant="quiet"
          className="self-start"
          onClick={() => {
            void query.refetch();
          }}
        >
          {t('retry')}
        </Button>
      </Card>
    );
  }
  const v = query.data;
  const url = v.formats['4:5'];
  if (v.status === 'expired') {
    return (
      <Card role="alert" className="flex flex-col gap-2">
        <h2 className="text-title text-lg font-bold">{t('gone_title')}</h2>
        <p className="text-muted">{t('gone_body')}</p>
      </Card>
    );
  }
  const defect = url === undefined ? 'no_render' : v.overflow.length > 0 ? 'overflow' : null;
  const date = f.dateTime(new Date(v.created_at), { dateStyle: 'medium' });
  return (
    <section aria-labelledby="visual-current" className="flex flex-col gap-4">
      <h2 id="visual-current" className="text-title text-lg font-bold">
        {t('title')}
      </h2>
      <div className="flex items-start gap-4">
        {url === undefined ? null : <Thumb url={url} alt={t('alt')} size="w-28 sm:w-36" />}
        <div className="flex min-w-0 flex-col gap-2">
          <p className="text-muted">{t('made', { date })}</p>
          {defect === null ? null : (
            <div role="alert" className="flex flex-col gap-2">
              <p className="text-error font-semibold">{t(`${defect}_title`)}</p>
              <p className="text-muted">{t(`${defect}_body`)}</p>
              {defect === 'overflow' ? (
                <Link
                  href={`/visuels/${v.id}`}
                  className={cn(buttonVariants({ variant: 'quiet', size: 'sm' }), 'w-fit')}
                >
                  {t('fix')}
                </Link>
              ) : null}
            </div>
          )}
        </div>
      </div>
      {defect === null ? (
        <Button
          type="button"
          className="w-full sm:w-fit"
          disabled={!canWrite || busy}
          onClick={onContinue}
        >
          {t('continue')}
        </Button>
      ) : null}
    </section>
  );
}

function Row({
  title,
  body,
  action,
  disabled,
  onClick,
  thumb,
}: {
  title: string;
  body: string;
  action: string;
  disabled: boolean;
  onClick: () => void;
  thumb?: ReactNode;
}): ReactNode {
  return (
    <li className="border-line flex flex-col gap-3 border-t py-4 first:border-t-0 sm:flex-row sm:items-center sm:gap-4">
      <div className="flex min-w-0 flex-1 items-center gap-3">
        {thumb}
        <div className="flex min-w-0 flex-col gap-0.5">
          <h3 className="font-semibold">{title}</h3>
          <p className="text-meta text-muted">{body}</p>
        </div>
      </div>
      <Button
        type="button"
        variant="quiet"
        className="w-full sm:w-auto"
        disabled={disabled}
        onClick={onClick}
      >
        {action}
      </Button>
    </li>
  );
}

export function VisualStep(props: VisualStepProps): ReactNode {
  const { workspaceId, campaignId, canWrite } = props;
  const t = useTranslations('campaign.wizard.visual');
  const [mode, setMode] = useQueryState(
    'visuel',
    parseAsStringLiteral(VISUAL_MODES).withOptions({ history: 'push' }),
  );
  const [generation, setGeneration] = useQueryState(
    'generation',
    parseAsString.withOptions({ history: 'push' }),
  );
  const campaign = useCampaign(workspaceId, campaignId);
  const readiness = useReadiness(workspaceId, campaignId);
  const choose = useChooseCampaignVisual(workspaceId, campaignId);
  const current = useVisual(workspaceId, campaign.data?.visual_id ?? null);

  const toHub = (): void => {
    choose.reset();
    void setMode(null);
    void setGeneration(null);
  };
  const toPicker = (): void => {
    choose.reset();
    void setGeneration(null);
    void setMode('atelier');
  };
  const toCreate = (): void => {
    choose.reset();
    void setGeneration(null);
    void setMode('creer');
  };

  if (campaign.isError) {
    return (
      <Card role="alert" className="flex flex-col gap-3">
        <p className="text-error font-semibold">{t('load_failed')}</p>
        <div className="flex flex-col gap-2 sm:flex-row">
          <Button
            type="button"
            className="w-full sm:w-auto"
            onClick={() => {
              void campaign.refetch();
            }}
          >
            {t('retry')}
          </Button>
          <Button type="button" variant="quiet" className="w-full sm:w-auto" onClick={props.onBack}>
            {t('back')}
          </Button>
        </div>
      </Card>
    );
  }
  if (campaign.data === undefined) {
    return (
      <p role="status" className="text-muted">
        {t('loading')}
      </p>
    );
  }
  const version = campaign.data.version;
  const currentId = campaign.data.visual_id ?? null;

  function pick(visualId: string | null): void {
    choose.mutate(
      { version: campaign.data?.version ?? version, visualId },
      {
        onSuccess: () => {
          void setMode(null);
          void setGeneration(null);
          props.onNext();
        },
      },
    );
  }
  const busy = choose.isPending;
  const savingId = busy ? (choose.variables.visualId ?? '') : null;
  const problem = choose.isError ? choiceProblem(choose.error) : null;
  const failedId = choose.isError ? choose.variables.visualId : null;
  const panel =
    problem === null ? null : (
      <ProblemPanel
        problem={problem}
        onRetry={() => {
          pick(failedId);
        }}
        onPicker={toPicker}
        onCreate={toCreate}
      />
    );
  const back = (label: string, onClick: () => void): ReactNode => (
    <Button type="button" variant="quiet" size="sm" className="w-fit" onClick={onClick}>
      {label}
    </Button>
  );

  // La photo de l'étape Sources, même quand un visuel IA est déjà choisi.
  const photoUrl = readiness.data?.campaign_photo_url ?? null;

  if (mode === 'atelier' && generation === null) {
    return (
      <div className="flex flex-col gap-5">
        {back(t('to_choices'), toHub)}
        {panel}
        <VisualPicker
          workspaceId={workspaceId}
          canWrite={canWrite}
          currentId={currentId}
          savingId={savingId}
          onCreate={toCreate}
          onUse={(id) => {
            pick(id);
          }}
        />
      </div>
    );
  }

  if (generation !== null) {
    return (
      <div className="flex flex-col gap-5">
        {back(t('to_choices'), toHub)}
        {panel}
        <GenerationView
          workspaceId={workspaceId}
          generationId={generation}
          canWrite={canWrite}
          embedded={{
            onUse: (id) => {
              pick(id);
            },
            usingId: savingId,
            onRestart: toCreate,
          }}
        />
      </div>
    );
  }

  if (mode === 'creer') {
    // La photo de la campagne change le formulaire : on l'attend pour que rien ne bouge sous le doigt.
    if (readiness.isPending) {
      return (
        <p role="status" className="text-muted">
          {t('loading')}
        </p>
      );
    }
    return (
      <div className="flex flex-col gap-5">
        {back(t('to_choices'), toHub)}
        <CreateVisualPanel
          workspaceId={workspaceId}
          canWrite={canWrite}
          campaignId={campaignId}
          {...(photoUrl === null ? {} : { campaignPhotoUrl: photoUrl })}
          initialCopy={initialCopyOf(campaign.data.copy.headline, props.analysis)}
          embedded
          onDone={(id) => {
            void setGeneration(id);
          }}
        />
      </div>
    );
  }

  // Les autres choix et « Retour » attendent le visuel déjà choisi : affichés trop tôt, ils descendraient sous le doigt.
  const currentLoading = currentId !== null && current.isPending;
  const photoMissing = readiness.data !== undefined && photoUrl === null;

  return (
    <section aria-labelledby="visual-title" className="flex flex-col gap-6">
      <header className="flex flex-col gap-2">
        <h1 id="visual-title" className="text-2xl font-bold">
          {t('title')}
        </h1>
        <p className="text-muted">{t('body')}</p>
      </header>

      {canWrite ? null : (
        <p role="status" className="text-muted">
          {t('read_only')}
        </p>
      )}
      {panel}

      {currentId === null ? null : (
        <CurrentChoice query={current} canWrite={canWrite} busy={busy} onContinue={props.onNext} />
      )}

      <section
        aria-labelledby="visual-options"
        className={cn(
          'flex-col gap-4',
          currentLoading ? 'hidden' : 'flex',
          currentId === null ? null : 'border-line border-t pt-6',
        )}
      >
        {currentId === null ? (
          <h2 id="visual-options" className="sr-only">
            {t('options')}
          </h2>
        ) : (
          <h2 id="visual-options" className="text-title text-lg font-bold">
            {t('change_title')}
          </h2>
        )}
        <Card className="flex flex-col gap-3">
          <h3 className="text-title text-lg font-bold">{t('create.title')}</h3>
          <p className="text-muted">{t('create.body')}</p>
          <Button
            type="button"
            variant={currentId === null ? 'primary' : 'quiet'}
            className="w-full sm:w-fit"
            disabled={!canWrite || busy}
            onClick={toCreate}
          >
            {t('create.action')}
          </Button>
        </Card>
        <ul className="flex flex-col">
          <Row
            title={t('atelier.title')}
            body={t('atelier.body')}
            action={t('atelier.action')}
            disabled={!canWrite || busy}
            onClick={toPicker}
          />
          <Row
            title={t('photo.title')}
            body={photoMissing ? t('photo.body_none') : t('photo.body')}
            action={busy && savingId === '' ? t('photo.saving') : t('photo.action')}
            disabled={!canWrite || busy || photoMissing}
            thumb={
              readiness.data === undefined ? (
                // Place réservée : la miniature arrive avec la réponse du serveur ; sans elle, le bouton descendrait sous le doigt.
                <div aria-hidden="true" className="aspect-[4/5] w-16 shrink-0" />
              ) : photoUrl === null ? undefined : (
                <Thumb url={photoUrl} alt={t('photo.alt')} />
              )
            }
            onClick={() => {
              if (currentId === null) props.onNext();
              else pick(null);
            }}
          />
        </ul>
      </section>

      <div className={currentLoading ? 'hidden' : 'flex'}>{back(t('back'), props.onBack)}</div>
    </section>
  );
}
