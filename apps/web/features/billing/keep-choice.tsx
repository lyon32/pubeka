'use client';
// Étape « Choisis ce que tu gardes » de la fenêtre « Avant de payer » (EC-CAMP-03, EC-TEAM-07) : seulement quand la formule visée permet
// moins de Pages ou de membres que l'espace n'en a. Rien n'est présélectionné ; la conséquence est écrite AVANT de payer, au moment où
// « la nouvelle formule commence ». Le propriétaire reste toujours : il est montré, non retirable, et n'est jamais envoyé.
import { Button } from '@pubeka/ui';
import { useTranslations } from 'next-intl';
import type { ReactNode } from 'react';
import { memberLabel } from '../settings/members-api';
import { usePlanChoice } from './api';
import { ChoiceList } from './choice-list';
import { toggleId, type KeepNeeds, type KeepSelection } from './keep-model';

function LoadFailed({ label, onRetry }: { label: string; onRetry: () => void }): ReactNode {
  const common = useTranslations('common');
  return (
    <div role="alert" className="flex flex-col items-start gap-2">
      <p className="text-error font-semibold">{label}</p>
      <Button type="button" variant="quiet" onClick={onRetry}>
        {common('retry')}
      </Button>
    </div>
  );
}

function PagesChoice({
  workspaceId,
  needs,
  selected,
  onChange,
}: {
  workspaceId: string;
  needs: KeepNeeds;
  selected: readonly string[];
  onChange: (ids: readonly string[]) => void;
}): ReactNode {
  const t = useTranslations('billing.keep');
  const lostText = useTranslations('shell.page_selector.reason')('lost');
  const pages = usePlanChoice(workspaceId, true);
  if (pages.isPending) return <p className="text-muted">{t('pages_loading')}</p>;
  if (pages.isError) {
    return (
      <LoadFailed
        label={t('pages_load_failed')}
        onRetry={() => {
          void pages.refetch();
        }}
      />
    );
  }
  const active = pages.data.pages;
  return (
    <div className="flex flex-col gap-3">
      <p>{t('pages_need', { active: needs.pagesActive, limit: needs.pagesLimit })}</p>
      <ChoiceList
        legend={t('pages_legend')}
        items={active.map((page) => ({
          id: page.id,
          label: page.name,
          unavailable: page.lost,
          hint: page.lost ? lostText : undefined,
        }))}
        selected={selected}
        max={needs.pagesLimit}
        exclusive={needs.pagesLimit === 1}
        counter={t('pages_counter', { chosen: selected.length, limit: needs.pagesLimit })}
        limitHint={t('pages_limit_hint')}
        onToggle={(id) => {
          onChange(needs.pagesLimit === 1 ? [id] : toggleId(selected, id, needs.pagesLimit));
        }}
      />
      <p className="text-meta text-muted">{t('pages_effect')}</p>
    </div>
  );
}

function MembersChoice({
  workspaceId,
  needs,
  selection,
  onChange,
}: {
  workspaceId: string;
  needs: KeepNeeds;
  selection: KeepSelection;
  onChange: (next: Partial<KeepSelection>) => void;
}): ReactNode {
  const t = useTranslations('billing.keep');
  const members = usePlanChoice(workspaceId, true);
  if (members.isPending) return <p className="text-muted">{t('members_loading')}</p>;
  if (members.isError) {
    return (
      <LoadFailed
        label={t('members_load_failed')}
        onRetry={() => {
          void members.refetch();
        }}
      />
    );
  }
  const others = members.data.members.filter((member) => member.role !== 'owner');
  const none = needs.othersAllowed === 0;
  return (
    <div className="flex flex-col gap-3">
      <p>{t('members_need', { count: needs.membersNow, limit: needs.membersLimit })}</p>
      <p className="border-line bg-panel rounded-md border px-3 py-2">
        <span className="font-semibold">{t('members_owner')}</span>
        <span className="text-meta text-muted block">{t('members_owner_hint')}</span>
      </p>
      {none ? (
        <>
          <p className="font-semibold">{t('members_none')}</p>
          <ul className="text-muted list-disc pl-5">
            {others.map((member) => (
              <li key={member.profile_id}>{memberLabel(member)}</li>
            ))}
          </ul>
        </>
      ) : (
        <ChoiceList
          legend={t('members_legend')}
          items={others.map((member) => ({
            id: member.profile_id,
            label: memberLabel(member),
            hint:
              member.email !== undefined && member.email !== memberLabel(member)
                ? member.email
                : undefined,
          }))}
          selected={selection.memberIds}
          max={needs.othersAllowed}
          counter={t('members_counter', {
            chosen: selection.memberIds.length,
            limit: needs.othersAllowed,
          })}
          limitHint={t('members_limit_hint')}
          onToggle={(id) => {
            onChange({ memberIds: toggleId(selection.memberIds, id, needs.othersAllowed) });
          }}
        />
      )}
      <p className="text-meta text-muted">{t('members_effect')}</p>
      <label className="flex min-h-11 cursor-pointer items-start gap-3 py-1">
        <input
          type="checkbox"
          checked={selection.membersConfirmed}
          onChange={(event) => {
            onChange({ membersConfirmed: event.target.checked });
          }}
          className="accent-focus mt-0.5 size-5 shrink-0"
        />
        <span className="font-semibold">
          {t(none ? 'members_confirm_none' : 'members_confirm')}
        </span>
      </label>
    </div>
  );
}

export function KeepChoice({
  workspaceId,
  planName,
  needs,
  selection,
  onChange,
}: {
  workspaceId: string;
  planName: string;
  needs: KeepNeeds;
  selection: KeepSelection;
  onChange: (next: Partial<KeepSelection>) => void;
}): ReactNode {
  const t = useTranslations('billing.keep');
  return (
    <section
      aria-labelledby="keep-title"
      className="border-line flex flex-col gap-5 rounded-md border p-4"
    >
      <div className="flex flex-col gap-1">
        <h3 id="keep-title" className="text-title font-bold">
          {t('title')}
        </h3>
        <p className="text-muted">{t('intro', { plan: planName })}</p>
      </div>
      {needs.pages ? (
        <PagesChoice
          workspaceId={workspaceId}
          needs={needs}
          selected={selection.pageIds}
          onChange={(ids) => {
            onChange({ pageIds: ids });
          }}
        />
      ) : null}
      {needs.members ? (
        <MembersChoice
          workspaceId={workspaceId}
          needs={needs}
          selection={selection}
          onChange={onChange}
        />
      ) : null}
    </section>
  );
}
